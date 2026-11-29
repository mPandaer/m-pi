import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  BackupInfo,
  ExternalProvider,
  ProviderConfig,
  ProviderFileInfo,
  ProviderSources,
  ProvidersResponse,
  SaveResult,
  TakeoverPreview,
  TestModelResponse,
  ValidationIssue,
} from "../../shared/providers.js";
import type { SessionSummary } from "../../shared/types.js";
import type { Config } from "../config.js";
import { HttpError } from "../http-errors.js";
import { testProviderModel, type TestProviderModelFn } from "./fetch.js";
import {
  backupModelsFile,
  hashText,
  listBackups as listBackupFiles,
  readModelsFile,
  restoreBackup,
  writeIfUnchanged,
  writeModelsFileAtomic,
  type ModelsFileContents,
} from "./models-file.js";
import { backupsDir, modelsJsonPath, providersStatePath } from "./paths.js";
import {
  CORE_PROVIDER_IDS,
  DEFAULT_MODELS_SCHEMA_URL,
  ModelsFileError,
  normalizeModelsFile,
  serializeModelsFile,
  validateProviderConfig,
} from "./schema.js";
import {
  getFileRecord,
  readStateFile,
  setFileRecord,
  writeStateFileAtomic,
  type FileStateRecord,
} from "./state.js";

/** pi 可用模型探针；Task 7 提供真实实现，Task 5/6 用假实现。 */
export interface ProviderProbe {
  probeAvailableModels(): Promise<Set<string>>;
}

/** 服务只需要查询运行中会话；真实的 `SessionManager` 结构上满足它。 */
export interface ProviderSessionManager {
  listSummaries(): SessionSummary[];
}

export interface ProviderServiceOptions {
  config: Pick<Config, "piAgentDir" | "dbPath">;
  manager: ProviderSessionManager;
  probe: ProviderProbe;
  now?: () => Date;
  /** 测试注入：默认直接请求供应商 API。 */
  testModel?: TestProviderModelFn;
}

export interface TakeoverInput {
  dryRun?: boolean;
  revision?: string | null;
}

export interface ProviderService {
  getOverview(): Promise<ProvidersResponse>;
  getProvider(id: string): Promise<ProviderConfig | null>;
  getProviderNames(): Promise<Map<string, string>>;
  takeover(input?: TakeoverInput): Promise<TakeoverPreview>;
  listBackups(): Promise<BackupInfo[]>;
  restore(name: string): Promise<ProvidersResponse>;
  create(
    provider: ProviderConfig,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult>;
  update(
    id: string,
    provider: ProviderConfig,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult>;
  /** drift 状态下用完整列表覆盖外部修改；先备份为 `overwrite-external`。 */
  overwrite(
    providers: ProviderConfig[],
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult>;
  remove(id: string, revision: string): Promise<SaveResult>;
  /** 读已保存的供应商配置，按协议直连供应商做一次最小请求。 */
  testModel(providerId: string, modelId: string): Promise<TestModelResponse>;
}

interface CurrentFile {
  info: ProviderFileInfo;
  /** 只有可安全归一化的文件才保留内容；`invalid` 时为 null。 */
  contents: ModelsFileContents | null;
}

interface AvailableModels {
  available: Set<string> | null;
  warning?: string;
}

const PROBE_WARNING = "无法读取 pi 的可用模型列表，仅使用内置供应商清单";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isManagedMarker(parsed: Record<string, unknown>): boolean {
  const marker = parsed["$m-pi"];
  return isRecord(marker) && marker.managed === true;
}

/** 读取并判定 models.json 状态；不写盘、不探测。 */
function readCurrentFile(path: string, statePath: string): CurrentFile {
  let contents: ModelsFileContents | null;
  try {
    contents = readModelsFile(path);
  } catch (error) {
    return {
      info: {
        path,
        state: "invalid",
        revision: null,
        error: error instanceof ModelsFileError ? error.message : "无法读取 models.json",
      },
      contents: null,
    };
  }

  if (contents === null) {
    return { info: { path, state: "absent", revision: null }, contents: null };
  }

  const parsed = contents.parsed;
  if (!isRecord(parsed)) {
    return invalidFile(path, contents.hash, "models.json 顶层必须是对象");
  }
  if (!isRecord(parsed.providers)) {
    return invalidFile(path, contents.hash, "models.json 的 providers 必须是对象");
  }

  const revision = contents.hash;
  if (!isManagedMarker(parsed)) {
    return { info: { path, state: "unmanaged", revision }, contents };
  }

  const record = getFileRecord(readStateFile(statePath), path);
  if (record === undefined) {
    // 状态文件丢失：有标记即算已接管，只是指纹未知。
    return { info: { path, state: "managed", revision }, contents };
  }
  const state = record.lastWrittenHash === revision ? "managed" : "drift";
  return { info: { path, state, revision }, contents };
}

function invalidFile(path: string, revision: string, message: string): CurrentFile {
  return {
    info: { path, state: "invalid", revision, error: message },
    contents: null,
  };
}

/**
 * 内置/扩展供应商 id = 核心清单 ∪ 探针里「不在 models.json 中」的 provider id。
 *
 * 探针读的是同一个 agent 目录，models.json 里的自定义供应商也会出现在可用模型里；
 * 若把它们也算作保留 id，接管会把用户自己的供应商整条丢进 `overrides`。
 * 因此只有文件之外、pi 仍然认识的 id 才是内置/扩展供应商；这与 `external` 的定义一致。
 */
function reservedIds(
  available: Set<string> | null,
  definedIds: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>(CORE_PROVIDER_IDS);
  if (available !== null) {
    for (const entry of available) {
      const slash = entry.indexOf("/");
      if (slash <= 0) continue;
      const id = entry.slice(0, slash);
      if (!definedIds.has(id)) ids.add(id);
    }
  }
  return ids;
}

async function loadAvailable(probe: ProviderProbe): Promise<AvailableModels> {
  try {
    const available = await probe.probeAvailableModels();
    if (!(available instanceof Set)) return { available: null, warning: PROBE_WARNING };
    return { available };
  } catch {
    return { available: null, warning: PROBE_WARNING };
  }
}

function externalProviders(
  available: Set<string> | null,
  fileProviderIds: ReadonlySet<string>,
): ExternalProvider[] {
  if (available === null) return [];
  const counts = new Map<string, number>();
  for (const entry of available) {
    const slash = entry.indexOf("/");
    if (slash <= 0) continue;
    const id = entry.slice(0, slash);
    if (fileProviderIds.has(id)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([id, modelCount]) => ({ id, modelCount }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function readSources(
  statePath: string,
  path: string,
  revision: string | null,
): ProviderSources {
  if (revision === null) return {};
  const record = getFileRecord(readStateFile(statePath), path);
  if (record === undefined || record.lastWrittenHash !== revision) return {};
  return record.sources ?? {};
}

function writeFingerprint(statePath: string, path: string, text: string, at: Date): void {
  const state = readStateFile(statePath);
  setFileRecord(state, path, {
    lastWrittenHash: hashText(text),
    lastWrittenAt: at.toISOString(),
  });
  writeStateFileAtomic(statePath, state);
}

/**
 * 计算保存后的 sources：请求里的覆盖对应 provider，其余保留，最后剔除被删除的 provider。
 * 只在 state 里维护，`models.json` 不带 sources。
 */
function mergeSources(
  previous: ProviderSources | undefined,
  incoming: ProviderSources | undefined,
  removedIds: readonly string[],
): ProviderSources | undefined {
  let merged: ProviderSources | undefined;
  if (incoming === undefined) {
    merged = previous === undefined ? undefined : { ...previous };
  } else {
    merged = previous === undefined ? { ...incoming } : { ...previous, ...incoming };
  }
  if (merged !== undefined) {
    for (const id of removedIds) delete merged[id];
  }
  return merged;
}

/** 保存专用指纹更新：只写哈希、时间与最终 sources。 */
function writeSaveFingerprint(
  statePath: string,
  path: string,
  text: string,
  at: Date,
  sources: ProviderSources | undefined,
): void {
  const state = readStateFile(statePath);
  const record: FileStateRecord = {
    lastWrittenHash: hashText(text),
    lastWrittenAt: at.toISOString(),
  };
  if (sources !== undefined) record.sources = sources;
  setFileRecord(state, path, record);
  writeStateFileAtomic(statePath, state);
}

/** 删除某个文件的指纹记录；首次保存回滚删文件时一并清理。 */
function removeFileRecord(statePath: string, path: string): void {
  const state = readStateFile(statePath);
  delete state.files[path];
  writeStateFileAtomic(statePath, state);
}

/** 运行期对象可能夹带 `sources`；它只属于 state 文件，序列化前剥掉。 */
function stripSources(provider: ProviderConfig): ProviderConfig {
  if (!("sources" in provider)) return provider;
  const { sources: _sources, ...rest } = provider as ProviderConfig & { sources?: unknown };
  return rest;
}

interface WrittenProvider {
  id: string;
  apiKey?: string;
  /** 非空模型 id。 */
  models: string[];
}

/** 从写入后的 models.json 文本里收集供应商/模型 id 与实际写入的 apiKey。 */
function collectWrittenProviders(parsed: unknown): WrittenProvider[] {
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return [];
  const result: WrittenProvider[] = [];
  for (const [id, rawProvider] of Object.entries(parsed.providers)) {
    if (!isRecord(rawProvider)) continue;
    const models: string[] = [];
    if (Array.isArray(rawProvider.models)) {
      for (const rawModel of rawProvider.models) {
        if (!isRecord(rawModel)) continue;
        const modelId = rawModel.id;
        if (typeof modelId === "string" && modelId.trim() !== "") models.push(modelId);
      }
    }
    const written: WrittenProvider = { id, models };
    if (typeof rawProvider.apiKey === "string") written.apiKey = rawProvider.apiKey;
    result.push(written);
  }
  return result;
}

/** 字面量 key 表示凭据就在文件里；`$`/`!` 引用取决于运行环境。 */
function isLiteralCredential(apiKey: string | undefined): boolean {
  if (apiKey === undefined || apiKey.length === 0) return false;
  return !apiKey.startsWith("$") && !apiKey.startsWith("!");
}

interface ReadbackOutcome {
  /** 字面量 key 且回读看不到的供应商：必须回滚。 */
  failures: string[];
  /** 无 key 或引用型 key 且回读看不到的供应商：保留文件并警告。 */
  unresolved: string[];
  /** 回读缺失的完整 `provider/modelId` 列表。 */
  missing: string[];
}

/**
 * 回读校验：写入的每个 `provider/modelId` 是否都出现在 pi 的可用模型里。
 *
 * 任一所写模型缺失即视为该供应商未通过回读；探针失败（抛错或返回非 Set）
 * 时无法确认，一律按缺失处理，不能静默报告成功。
 */
async function verifyReadback(
  probe: ProviderProbe,
  written: WrittenProvider[],
): Promise<ReadbackOutcome> {
  if (!written.some((provider) => provider.models.length > 0)) {
    return { failures: [], unresolved: [], missing: [] };
  }

  let available: Set<string> | null;
  try {
    const result = await probe.probeAvailableModels();
    available = result instanceof Set ? result : null;
  } catch {
    available = null;
  }

  const failures: string[] = [];
  const unresolved: string[] = [];
  const missing: string[] = [];
  for (const provider of written) {
    if (provider.models.length === 0) continue;
    const providerMissing = provider.models.filter(
      (modelId) => available === null || !available.has(`${provider.id}/${modelId}`),
    );
    if (providerMissing.length === 0) continue;
    missing.push(...providerMissing.map((modelId) => `${provider.id}/${modelId}`));
    if (isLiteralCredential(provider.apiKey)) failures.push(provider.id);
    else unresolved.push(provider.id);
  }
  return { failures, unresolved, missing };
}

function unresolvedWarnings(
  action: string,
  unresolved: string[],
  missing: string[] = [],
): string[] {
  if (unresolved.length === 0) return [];
  const detail = missing.length === 0 ? "" : `；缺少模型 ${missing.join("、")}`;
  return [
    `${action}，但凭据未在服务环境解析：${unresolved.join("、")}${detail}；`
      + "当前环境看不到这些供应商的模型，请检查服务环境变量",
  ];
}

function isSafeBackupName(name: string): boolean {
  return name.length > 0
    && name === basename(name)
    && name !== "." && name !== ".."
    && !name.includes("\\") && !name.includes("\0");
}

export function createProviderService(options: ProviderServiceOptions): ProviderService {
  const { config, probe } = options;
  const now = options.now ?? (() => new Date());
  const runTestModel = options.testModel ?? testProviderModel;
  const file = modelsJsonPath(config);
  const statePath = providersStatePath(config);
  const backupDir = backupsDir(config);
  /** 同一供应商同一时间只允许一个连通性测试。 */
  const inFlightTests = new Set<string>();

  async function getOverview(): Promise<ProvidersResponse> {
    const current = readCurrentFile(file, statePath);
    const { available, warning } = await loadAvailable(probe);

    let providers: ProviderConfig[] = [];
    let fileProviderIds: ReadonlySet<string> = new Set<string>();
    const parsed = current.contents?.parsed;
    if (parsed !== undefined && isRecord(parsed) && isRecord(parsed.providers)) {
      const managed = current.info.state === "managed" || current.info.state === "drift";
      fileProviderIds = new Set(Object.keys(parsed.providers));
      providers = normalizeModelsFile(parsed, {
        managed,
        reservedIds: reservedIds(available, fileProviderIds),
      }).providers;
    }

    // 文件非法时无法判断「不在文件里」，不臆测外部供应商。
    const external = current.info.state === "invalid"
      ? []
      : externalProviders(available, fileProviderIds);

    const sources = current.info.state === "managed"
      ? readSources(statePath, file, current.info.revision)
      : {};

    const response: ProvidersResponse = {
      file: current.info,
      providers,
      external,
      backups: listBackupFiles(backupDir),
      sources,
    };
    if (warning !== undefined) response.warnings = [warning];
    return response;
  }

  async function getProvider(id: string): Promise<ProviderConfig | null> {
    const current = readCurrentFile(file, statePath);
    const parsed = current.contents?.parsed;
    if (parsed === undefined || !isRecord(parsed) || !isRecord(parsed.providers)) {
      return null;
    }
    const managed = current.info.state === "managed" || current.info.state === "drift";
    const { available } = await loadAvailable(probe);
    const { providers } = normalizeModelsFile(parsed, {
      managed,
      reservedIds: reservedIds(available, new Set(Object.keys(parsed.providers))),
    });
    return providers.find((provider) => provider.id === id) ?? null;
  }

  async function getProviderNames(): Promise<Map<string, string>> {
    const current = readCurrentFile(file, statePath);
    const parsed = current.contents?.parsed;
    // 未接管/外部修改/非法时不把文件里的条目当成 m-pi 管理的供应商。
    if (current.info.state !== "managed"
      || parsed === undefined || !isRecord(parsed) || !isRecord(parsed.providers)) {
      return new Map<string, string>();
    }
    const { providers } = normalizeModelsFile(parsed, {
      managed: true,
      reservedIds: CORE_PROVIDER_IDS,
    });
    const names = new Map<string, string>();
    for (const provider of providers) {
      names.set(provider.id, provider.name ?? provider.id);
    }
    return names;
  }

  async function takeover(input: TakeoverInput = {}): Promise<TakeoverPreview> {
    const dryRun = input.dryRun ?? false;
    const revision = input.revision ?? null;
    // 接管同样走保存写锁：不能插进保存的写入/回读窗口。
    return serialized(async () => {
      const current = readCurrentFile(file, statePath);

      if (current.info.state === "invalid") {
        throw new HttpError(
          422,
          "file-invalid",
          current.info.error ?? "models.json 不是有效的配置对象",
        );
      }
      if (current.info.state === "drift") {
        throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
      }
      if (current.info.state === "managed") {
        return { file: current.info, dropped: [], overrides: [] };
      }

      // 请求带上旧 revision 时，文件必须仍是同一份。
      if (revision !== null && revision !== current.info.revision) {
        throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
      }

      if (current.info.state === "absent") {
        if (dryRun) return { file: current.info, dropped: [], overrides: [] };
        const text = serializeModelsFile([], DEFAULT_MODELS_SCHEMA_URL);
        writeModelsFileAtomic(file, text);
        writeFingerprint(statePath, file, text, now());
        return {
          file: readCurrentFile(file, statePath).info,
          dropped: [],
          overrides: [],
        };
      }

      // 未接管：按「丢弃未知字段与内置/扩展覆盖」的方式归一化。
      const parsed = current.contents?.parsed;
      if (!isRecord(parsed) || !isRecord(parsed.providers)) {
        throw new HttpError(422, "file-invalid", "models.json 不是有效的配置对象");
      }
      const { available } = await loadAvailable(probe);
      const normalized = normalizeModelsFile(parsed, {
        managed: false,
        reservedIds: reservedIds(available, new Set(Object.keys(parsed.providers))),
      });
      // 试运行也要暴露校验问题；真实接管更要在写盘前拒绝。
      validateAll(
        normalized.providers,
        new Set(normalized.providers.map((provider) => provider.id)),
      );
      if (dryRun) {
        return {
          file: current.info,
          dropped: normalized.dropped,
          overrides: normalized.overrides,
        };
      }

      const backupPath = backupModelsFile(file, backupDir, "takeover", now());
      const text = serializeModelsFile(
        normalized.providers,
        normalized.schema ?? DEFAULT_MODELS_SCHEMA_URL,
      );
      writeModelsFileAtomic(file, text);
      writeFingerprint(statePath, file, text, now());

      // 回读确认；字面量 key 看不到模型时把刚做的 takeover 备份还回去。
      const outcome = await verifyReadback(probe, collectWrittenProviders(JSON.parse(text)));
      if (outcome.failures.length > 0) {
        restoreBackup(backupPath, file);
        writeFingerprint(statePath, file, readFileSync(file, "utf8"), now());
        const detail = outcome.missing.length === 0
          ? ""
          : `（缺少模型 ${outcome.missing.join("、")}）`;
        throw new HttpError(
          422,
          "readback-failed",
          `回读失败：供应商 ${outcome.failures.join("、")} 在接管后不可见（apiKey 为字面量）${detail}，`
            + "已还原接管前的文件",
          { providers: outcome.failures, missing: outcome.missing },
        );
      }

      return {
        file: readCurrentFile(file, statePath).info,
        dropped: normalized.dropped,
        overrides: normalized.overrides,
      };
    });
  }

  async function listBackups(): Promise<BackupInfo[]> {
    return listBackupFiles(backupDir);
  }

  // 保存串行化：revision 检查、写入与回读必须在同一临界区里，否则并发保存会互相插队。
  let saveQueue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = saveQueue.then(task, task);
    saveQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  interface ManagedSnapshot {
    hash: string;
    schema: string;
    providers: ProviderConfig[];
    providerIds: Set<string>;
    sources?: ProviderSources;
  }

  interface DriftSnapshot {
    hash: string;
    schema: string;
    providerIds: Set<string>;
    sources?: ProviderSources;
    stateRecord: FileStateRecord | undefined;
  }

  /** 保存前读取并校验当前可写状态；任何非 managed 或 revision 不符都拒绝。 */
  function readManagedSnapshot(revision: string): ManagedSnapshot {
    const current = readCurrentFile(file, statePath);
    if (current.info.state === "invalid") {
      throw new HttpError(
        422,
        "file-invalid",
        current.info.error ?? "models.json 不是有效的配置对象",
      );
    }
    if (current.info.state !== "managed") {
      if (current.info.state === "drift") {
        throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
      }
      throw new HttpError(409, "not-managed", "models.json 尚未接管，请先接管");
    }
    const parsed = current.contents?.parsed;
    if (!isRecord(parsed) || !isRecord(parsed.providers)) {
      throw new HttpError(422, "file-invalid", "models.json 不是有效的配置对象");
    }
    const hash = current.info.revision;
    if (hash === null || revision !== hash) {
      throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
    }
    // 保存要保留文件里的每一条供应商；这里不按内置 id 过滤，避免写回时丢数据。
    const normalized = normalizeModelsFile(parsed, { managed: true, reservedIds: new Set<string>() });
    const record = getFileRecord(readStateFile(statePath), file);
    return {
      hash,
      schema: normalized.schema ?? DEFAULT_MODELS_SCHEMA_URL,
      providers: normalized.providers,
      providerIds: new Set(Object.keys(parsed.providers)),
      sources: record?.sources,
    };
  }

  /** drift 状态快照：覆盖只允许用在外部修改后的文件上，并要求 revision 仍是最新。 */
  function readDriftSnapshot(revision: string): DriftSnapshot {
    const current = readCurrentFile(file, statePath);
    if (current.info.state === "invalid") {
      throw new HttpError(
        422,
        "file-invalid",
        current.info.error ?? "models.json 不是有效的配置对象",
      );
    }
    if (current.info.state !== "drift") {
      throw new HttpError(409, "conflict", "只有外部修改（drift）状态才能覆盖");
    }
    const parsed = current.contents?.parsed;
    if (!isRecord(parsed) || !isRecord(parsed.providers)) {
      throw new HttpError(422, "file-invalid", "models.json 不是有效的配置对象");
    }
    const hash = current.info.revision;
    if (hash === null || revision !== hash) {
      throw new HttpError(409, "conflict", "文件已再次被修改，请重新加载");
    }
    const record = getFileRecord(readStateFile(statePath), file);
    return {
      hash,
      schema: typeof parsed.$schema === "string"
        ? parsed.$schema
        : DEFAULT_MODELS_SCHEMA_URL,
      providerIds: new Set(Object.keys(parsed.providers)),
      sources: record?.sources,
      stateRecord: record,
    };
  }

  /** 改标识时把旧标识的来源整体搬到新标识。 */
  function moveProviderSources(
    sources: ProviderSources | undefined,
    from: string,
    to: string,
  ): ProviderSources | undefined {
    if (sources === undefined || from === to) return sources;
    const next: ProviderSources = { ...sources };
    const entry = next[from];
    delete next[from];
    if (entry !== undefined) next[to] = entry;
    return next;
  }

  /** 回滚到覆盖前的状态记录（保留 drift 指纹，而不是把外部内容标成 managed）。 */
  function restoreStateRecord(record: FileStateRecord | undefined): void {
    const state = readStateFile(statePath);
    if (record === undefined) delete state.files[file];
    else setFileRecord(state, file, record);
    writeStateFileAtomic(statePath, state);
  }

  /** 覆盖请求里的完整列表必须自带唯一 id。 */
  function assertUniqueProviderIds(providers: ProviderConfig[]): void {
    const seen = new Set<string>();
    const issues: ValidationIssue[] = [];
    providers.forEach((provider, index) => {
      if (seen.has(provider.id)) {
        issues.push({
          level: "error",
          path: `providers[${index}].id`,
          message: "供应商标识重复",
        });
      }
      seen.add(provider.id);
    });
    if (issues.length > 0) {
      throw new HttpError(
        400,
        "validation-failed",
        issues.map((issue) => `${issue.path}: ${issue.message}`).join("；"),
        issues,
      );
    }
  }

  function affectedSessions(): string[] {
    return options.manager.listSummaries()
      .filter((session) => session.running)
      .map((session) => session.id);
  }

  function validateAll(nextProviders: ProviderConfig[], providerIds: ReadonlySet<string>): void {
    const issues: ValidationIssue[] = [];
    for (const provider of nextProviders) {
      issues.push(...validateProviderConfig(provider, {
        reservedIds: CORE_PROVIDER_IDS,
        existingIds: providerIds,
        // 每个 provider 以自身 id 为当前编辑对象，避免把未改动的条目判成重名。
        currentId: provider.id,
      }));
    }
    const errors = issues.filter((issue) => issue.level === "error");
    if (errors.length > 0) {
      throw new HttpError(
        400,
        "validation-failed",
        errors.map((issue) => `${issue.path}: ${issue.message}`).join("；"),
        issues,
      );
    }
  }

  /** 回读失败时的回滚：首次创建删文件留 failed-save，否则还原保存前备份。 */
  function rollbackFailedSave(
    snapshot: ManagedSnapshot,
    backupPath: string,
    failures: string[],
    missing: string[],
  ): never {
    const ids = failures.join("、");
    const detail = missing.length === 0 ? "" : `（缺少模型 ${missing.join("、")}）`;
    if (snapshot.providers.length === 0) {
      // 首次创建：原本没有可回滚的供应商内容；把尝试写入的文本留档后删除新文件。
      backupModelsFile(file, backupDir, "failed-save", now());
      rmSync(file, { force: true });
      removeFileRecord(statePath, file);
      throw new HttpError(
        422,
        "readback-failed",
        `回读失败：供应商 ${ids} 在写入后不可见（apiKey 为字面量）${detail}，`
          + "已删除新文件并保留 failed-save 备份",
        { providers: failures, missing },
      );
    }
    restoreBackup(backupPath, file);
    writeSaveFingerprint(
      statePath,
      file,
      readFileSync(file, "utf8"),
      now(),
      snapshot.sources,
    );
    throw new HttpError(
      422,
      "readback-failed",
      `回读失败：供应商 ${ids} 在写入后不可见（apiKey 为字面量）${detail}，已还原保存前的配置`,
      { providers: failures, missing },
    );
  }

  async function saveSnapshot(
    snapshot: ManagedSnapshot,
    nextProviders: ProviderConfig[],
    sources?: ProviderSources,
    removedIds: readonly string[] = [],
  ): Promise<SaveResult> {
    validateAll(nextProviders, snapshot.providerIds);

    const text = serializeModelsFile(nextProviders, snapshot.schema);
    const backupPath = backupModelsFile(file, backupDir, "save", now());
    if (!writeIfUnchanged(file, snapshot.hash, text)) {
      throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
    }
    writeSaveFingerprint(
      statePath,
      file,
      text,
      now(),
      mergeSources(snapshot.sources, sources, removedIds),
    );

    const outcome = await verifyReadback(probe, collectWrittenProviders(JSON.parse(text)));
    if (outcome.failures.length > 0) {
      rollbackFailedSave(snapshot, backupPath, outcome.failures, outcome.missing);
    }
    return {
      file: readCurrentFile(file, statePath).info,
      warnings: unresolvedWarnings("已保存", outcome.unresolved, outcome.missing),
      affectedSessions: affectedSessions(),
    };
  }

  async function create(
    provider: ProviderConfig,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const clean = stripSources(provider);
      if (snapshot.providerIds.has(clean.id)) {
        throw new HttpError(409, "conflict", "供应商已存在");
      }
      return saveSnapshot(snapshot, [...snapshot.providers, clean], sources);
    });
  }

  async function update(
    id: string,
    provider: ProviderConfig,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const index = snapshot.providers.findIndex((existing) => existing.id === id);
      if (index < 0) throw new HttpError(404, "not-found", "供应商不存在");

      const clean = stripSources(provider);
      const newId = clean.id;
      const renaming = newId !== id;
      if (renaming && snapshot.providerIds.has(newId)) {
        throw new HttpError(
          400,
          "validation-failed",
          "id: 已存在同名供应商",
          [{ level: "error", path: "id", message: "已存在同名供应商" }],
        );
      }

      const next = snapshot.providers.map((existing, current) =>
        (current === index ? clean : existing));
      // 改标识时把旧来源搬到新标识；请求里的 sources 继续保持新标识。
      const saveSnapshotBase = renaming
        ? { ...snapshot, sources: moveProviderSources(snapshot.sources, id, newId) }
        : snapshot;
      return saveSnapshot(
        saveSnapshotBase,
        next,
        sources,
        renaming ? [id] : [],
      );
    });
  }

  async function overwrite(
    providers: ProviderConfig[],
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readDriftSnapshot(revision);
      const clean = providers.map(stripSources);
      assertUniqueProviderIds(clean);
      validateAll(clean, new Set(clean.map((provider) => provider.id)));

      const text = serializeModelsFile(clean, snapshot.schema);
      const backupPath = backupModelsFile(file, backupDir, "overwrite-external", now());
      if (!writeIfUnchanged(file, snapshot.hash, text)) {
        throw new HttpError(409, "conflict", "文件已再次被修改，请重新加载");
      }

      const nextIds = new Set(clean.map((provider) => provider.id));
      const removedIds = [...snapshot.providerIds].filter((id) => !nextIds.has(id));
      // 外部修改后旧来源已失效（spec §9.3）：覆盖只保留本次请求带来的来源。
      writeSaveFingerprint(
        statePath,
        file,
        text,
        now(),
        mergeSources(undefined, sources, removedIds),
      );

      const outcome = await verifyReadback(probe, collectWrittenProviders(JSON.parse(text)));
      if (outcome.failures.length > 0) {
        restoreBackup(backupPath, file);
        restoreStateRecord(snapshot.stateRecord);
        const detail = outcome.missing.length === 0
          ? ""
          : `（缺少模型 ${outcome.missing.join("、")}）`;
        throw new HttpError(
          422,
          "readback-failed",
          `回读失败：供应商 ${outcome.failures.join("、")} 在覆盖后不可见（apiKey 为字面量）${detail}，`
            + "已还原覆盖前的文件",
          { providers: outcome.failures, missing: outcome.missing },
        );
      }

      return {
        file: readCurrentFile(file, statePath).info,
        warnings: unresolvedWarnings("已覆盖", outcome.unresolved, outcome.missing),
        affectedSessions: affectedSessions(),
      };
    });
  }

  async function remove(id: string, revision: string): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const index = snapshot.providers.findIndex((existing) => existing.id === id);
      if (index < 0) throw new HttpError(404, "not-found", "供应商不存在");
      const next = snapshot.providers.filter((_, current) => current !== index);
      // 该供应商已删除，来源徽章也必须从 state 里剔除；其余 provider 保留。
      return saveSnapshot(snapshot, next, undefined, [id]);
    });
  }

  async function testModel(
    providerId: string,
    modelId: string,
  ): Promise<TestModelResponse> {
    const provider = await getProvider(providerId);
    if (provider === null) throw new HttpError(404, "not-found", "供应商不存在");
    if (!provider.models.some((model) => model.id === modelId)) {
      throw new HttpError(404, "not-found", "模型不存在或未配置");
    }
    if (inFlightTests.has(providerId)) {
      return { ok: false, model: modelId, error: "该供应商正在测试，请稍候" };
    }

    inFlightTests.add(providerId);
    try {
      return await runTestModel(provider, modelId);
    } finally {
      inFlightTests.delete(providerId);
    }
  }

  async function restore(name: string): Promise<ProvidersResponse> {
    if (!isSafeBackupName(name)) {
      throw new HttpError(400, "invalid-path", "备份名不合法");
    }

    const backupPath = join(backupDir, name);
    // 还原也要排在保存/接管之后，避免插进别人的写入/回读窗口。
    return serialized(async () => {
      let restoredText: string;
      try {
        if (!statSync(backupPath).isFile()) throw new Error("not a file");
        restoredText = readFileSync(backupPath, "utf8");
      } catch {
        throw new HttpError(404, "not-found", "备份不存在");
      }

      const previousRecord = getFileRecord(readStateFile(statePath), file);
      // 有当前文件就先留一份，回读失败时用它回滚。
      const beforeRestore = existsSync(file)
        ? backupModelsFile(file, backupDir, "before-restore", now())
        : null;
      restoreBackup(backupPath, file);
      // 还原内容可能没有标记，重新判定后自然回到 unmanaged。
      writeFingerprint(statePath, file, restoredText, now());

      let written: WrittenProvider[] = [];
      try {
        written = collectWrittenProviders(JSON.parse(restoredText));
      } catch {
        // 备份不是合法 JSON 时无法回读；文件照常还原，getOverview 会报告 invalid。
      }
      const outcome = await verifyReadback(probe, written);
      if (outcome.failures.length > 0) {
        const ids = outcome.failures.join("、");
        if (beforeRestore !== null) {
          restoreBackup(beforeRestore, file);
          writeSaveFingerprint(
            statePath,
            file,
            readFileSync(file, "utf8"),
            now(),
            previousRecord?.sources,
          );
        } else {
          rmSync(file, { force: true });
          removeFileRecord(statePath, file);
        }
        const detail = outcome.missing.length === 0
          ? ""
          : `（缺少模型 ${outcome.missing.join("、")}）`;
        throw new HttpError(
          422,
          "readback-failed",
          `回读失败：还原后的供应商 ${ids} 不可见（apiKey 为字面量）${detail}，已回滚到还原前的配置`,
          { providers: outcome.failures, missing: outcome.missing },
        );
      }

      const overview = await getOverview();
      const warnings = unresolvedWarnings("已还原", outcome.unresolved, outcome.missing);
      if (warnings.length > 0) overview.warnings = [...(overview.warnings ?? []), ...warnings];
      return overview;
    });
  }

  return {
    getOverview,
    getProvider,
    getProviderNames,
    takeover,
    listBackups,
    restore,
    create,
    update,
    overwrite,
    remove,
    testModel,
  };
}
