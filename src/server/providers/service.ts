import { readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  BackupInfo,
  BuiltinProviderWrite,
  ExternalProvider,
  ProviderConfig,
  ProviderFileInfo,
  ProviderKind,
  ProviderSources,
  ProviderWrite,
  ProvidersResponse,
  SaveResult,
  TakeoverPreview,
  TestModelResponse,
  ValidationIssue,
} from "../../shared/providers.js";
import type { SessionSummary } from "../../shared/types.js";
import type { Config } from "../config.js";
import { HttpError } from "../http-errors.js";
import { builtinForm, builtinMeta } from "./builtin-meta.js";
import { testProviderModel, type TestProviderModelFn } from "./fetch.js";
import {
  backupModelsFile,
  hashText,
  listBackups as listBackupFiles,
  matchesModelsFileHash,
  readModelsFile,
  writeIfUnchanged,
  type ModelsFileContents,
} from "./models-file.js";
import { backupsDir, modelsJsonPath, providersStatePath } from "./paths.js";
import type { PiCatalogLoad, PiCatalogProvider } from "./pi-catalog.js";
import {
  BUILTIN_OVERRIDE_KEYS,
  CORE_PROVIDER_IDS,
  DEFAULT_MODELS_SCHEMA_URL,
  ModelsFileError,
  normalizeModelsFile,
  resolveProviderKind,
  serializeModelsFile,
  validateProviderConfig,
} from "./schema.js";
import {
  getFileRecord,
  getProviderKinds,
  readStateFile,
  setFileRecord,
  setProviderKind,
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
  config: Pick<Config, "piAgentDir" | "dbPath" | "piInstallDir">;
  manager: ProviderSessionManager;
  probe: ProviderProbe;
  /** 惰性读取的内置目录；缺省视为不可用 */
  builtinCatalog?: () => PiCatalogLoad;
  now?: () => Date;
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
    provider: ProviderWrite,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult>;
  update(
    id: string,
    provider: ProviderWrite,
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

/** 指纹、来源与供应商身份一起落盘，但身份不依赖指纹。 */
function writeSaveFingerprint(
  statePath: string,
  path: string,
  text: string,
  at: Date,
  sources: ProviderSources | undefined,
  kinds: Readonly<Record<string, ProviderKind>>,
): void {
  const state = readStateFile(statePath);
  const record: FileStateRecord = {
    lastWrittenHash: hashText(text),
    lastWrittenAt: at.toISOString(),
  };
  if (sources !== undefined) record.sources = sources;
  setFileRecord(state, path, record);
  state.kinds = Object.create(null);
  for (const [id, kind] of Object.entries(kinds)) setProviderKind(state, id, kind);
  writeStateFileAtomic(statePath, state);
}

/** 运行期对象可能夹带 `sources`；它只属于 state 文件。 */
function stripSources(provider: ProviderWrite): ProviderWrite {
  if (!("sources" in provider)) return provider;
  const { sources: _sources, ...rest } = provider;
  return rest;
}

type RawProviders = Record<string, unknown>;

interface WriteAssembly {
  text: string;
  kinds: Record<string, ProviderKind>;
}

/** 常规保存保留内置原始额外字段；接管不传原文件，所以只写覆盖字段。 */
function assembleProvidersForWrite(
  providers: ProviderWrite[],
  schema: string,
  previousKinds: Readonly<Record<string, ProviderKind>>,
  original?: RawProviders,
  removedIds: readonly string[] = [],
): WriteAssembly {
  const kinds: Record<string, ProviderKind> = Object.assign(Object.create(null), previousKinds);
  for (const id of removedIds) delete kinds[id];
  const passThrough = new Map<string, Record<string, unknown>>();
  for (const provider of providers) {
    kinds[provider.id] = provider.kind === "builtin" ? "builtin" : "custom";
    const raw = original !== undefined && Object.hasOwn(original, provider.id) ? original[provider.id] : undefined;
    if (provider.kind === "builtin" && isRecord(raw)) passThrough.set(provider.id, raw);
  }
  return { text: serializeModelsFile(providers, schema, passThrough), kinds };
}

function builtinOverrides(id: string, raw: unknown): BuiltinProviderWrite {
  const entry: BuiltinProviderWrite = { id, kind: "builtin" };
  if (isRecord(raw)) {
    for (const key of BUILTIN_OVERRIDE_KEYS) {
      const value = raw[key];
      if (typeof value === "string") entry[key] = value;
    }
  }
  return entry;
}

interface WrittenProvider {
  id: string;
  apiKey?: string;
  /** 非空模型 id；内置只要求探针看到同供应商的任一模型。 */
  models: string[];
  builtin: boolean;
}

/** 从写入后的 models.json 文本里收集供应商/模型 id 与实际写入的 apiKey。 */
function collectWrittenProviders(
  parsed: unknown,
  kinds: Readonly<Record<string, ProviderKind>>,
  changedBuiltins?: ReadonlySet<string>,
): WrittenProvider[] {
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return [];
  const result: WrittenProvider[] = [];
  for (const [id, rawProvider] of Object.entries(parsed.providers)) {
    if (!isRecord(rawProvider)) continue;
    const builtin = Object.hasOwn(kinds, id) && kinds[id] === "builtin";
    if (builtin && changedBuiltins !== undefined && !changedBuiltins.has(id)) continue;
    const models: string[] = [];
    if (!builtin && Array.isArray(rawProvider.models)) {
      for (const rawModel of rawProvider.models) {
        if (!isRecord(rawModel)) continue;
        const modelId = rawModel.id;
        if (typeof modelId === "string" && modelId.trim() !== "") models.push(modelId);
      }
    }
    const written: WrittenProvider = { id, models, builtin };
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
 * 自定义回读校验每个写入的 `provider/modelId`；已改动的内置校验任意 `provider/*`。
 *
 * 缺少所需模型即视为该供应商未通过回读；探针失败（抛错或返回非 Set）
 * 时无法确认，一律按缺失处理，不能静默报告成功。
 */
async function verifyReadback(
  probe: ProviderProbe,
  written: WrittenProvider[],
): Promise<ReadbackOutcome> {
  if (!written.some((provider) => provider.builtin || provider.models.length > 0)) {
    return { failures: [], unresolved: [], missing: [] };
  }

  let available: Set<string> | null;
  try {
    const result = await probe.probeAvailableModels();
    available = result instanceof Set ? result : null;
  } catch {
    available = null;
  }

  const visibleProviderIds = new Set<string>();
  for (const model of available ?? []) {
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) visibleProviderIds.add(model.slice(0, slash));
  }
  const failures: string[] = [];
  const unresolved: string[] = [];
  const missing: string[] = [];
  for (const provider of written) {
    const providerMissing = provider.builtin
      ? (visibleProviderIds.has(provider.id) ? [] : ["*"])
      : provider.models.filter(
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

  function loadBuiltinProviders(): ReadonlyMap<string, PiCatalogProvider> | undefined {
    const catalog = options.builtinCatalog?.();
    return catalog?.available ? new Map(catalog.providers.map((provider) => [provider.id, provider])) : undefined;
  }

  function readKinds(): Record<string, ProviderKind> {
    return getProviderKinds(readStateFile(statePath));
  }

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
        kinds: readKinds(),
        builtinProviders: loadBuiltinProviders(),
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
    const { providers } = normalizeModelsFile(parsed, {
      managed,
      kinds: readKinds(),
      builtinProviders: loadBuiltinProviders(),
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
      kinds: readKinds(),
      builtinProviders: loadBuiltinProviders(),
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
        const { text, kinds } = assembleProvidersForWrite([], DEFAULT_MODELS_SCHEMA_URL, readKinds());
        writeChecked(null, text);
        writeSaveFingerprint(statePath, file, text, now(), undefined, kinds);
        return {
          file: readCurrentFile(file, statePath).info,
          dropped: [],
          overrides: [],
        };
      }

      // 新目录确认的内置条目保留覆盖字段；旧保留清单仍按 V1 整条丢弃。
      const parsed = current.contents?.parsed;
      if (!isRecord(parsed) || !isRecord(parsed.providers)) {
        throw new HttpError(422, "file-invalid", "models.json 不是有效的配置对象");
      }
      const { available } = await loadAvailable(probe);
      const previousKinds = readKinds();
      const builtinProviders = loadBuiltinProviders();
      const normalized = normalizeModelsFile(parsed, {
        managed: false,
        reservedIds: reservedIds(available, new Set(Object.keys(parsed.providers))),
        kinds: previousKinds,
        builtinProviders,
      });
      // 试运行也要暴露校验问题；真实接管更要在写盘前拒绝。
      validateAll(normalized.providers.filter((provider) => provider.kind === "custom"),
        new Set(Object.keys(parsed.providers)), builtinProviders);
      if (dryRun) {
        return {
          file: current.info,
          dropped: normalized.dropped,
          overrides: normalized.overrides,
        };
      }

      const backupPath = backupModelsFile(file, backupDir, "takeover", now());
      const original = parsed.providers;
      const { text, kinds } = assembleProvidersForWrite(
        normalized.providers.map((provider) => provider.kind === "builtin"
          ? builtinOverrides(provider.id, original[provider.id]) : provider),
        normalized.schema ?? DEFAULT_MODELS_SCHEMA_URL,
        previousKinds,
      );
      writeChecked(current.info.revision, text);
      writeSaveFingerprint(statePath, file, text, now(), undefined, kinds);

      // 回读确认；字面量 key 看不到模型时把刚做的 takeover 备份还回去。
      const outcome = await verifyReadback(probe, collectWrittenProviders(JSON.parse(text), kinds));
      if (outcome.failures.length > 0) {
        const backupText = readFileSync(backupPath, "utf8");
        writeChecked(hashText(text), backupText);
        writeSaveFingerprint(statePath, file, backupText, now(), undefined, previousKinds);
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

  interface WriteSnapshot {
    hash: string;
    schema: string;
    original: RawProviders;
    providers: ProviderConfig[];
    providerIds: Set<string>;
    builtinProviders: ReadonlyMap<string, PiCatalogProvider> | undefined;
    kinds: Record<string, ProviderKind>;
    stateRecord: FileStateRecord | undefined;
    sources?: ProviderSources;
  }

  function makeWriteSnapshot(hash: string, parsed: Record<string, unknown>, original: RawProviders): WriteSnapshot {
    const state = readStateFile(statePath);
    const kinds = getProviderKinds(state);
    const builtinProviders = loadBuiltinProviders();
    const normalized = normalizeModelsFile(parsed, {
      managed: true, kinds, builtinProviders,
    });
    const stateRecord = getFileRecord(state, file);
    return {
      hash, original, kinds, builtinProviders, stateRecord,
      schema: normalized.schema ?? DEFAULT_MODELS_SCHEMA_URL,
      providers: normalized.providers,
      providerIds: new Set(Object.keys(original)),
      sources: stateRecord?.sources,
    };
  }

  /** 保存前读取并校验当前可写状态；任何非 managed 或 revision 不符都拒绝。 */
  function readManagedSnapshot(revision: string): WriteSnapshot {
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
    return makeWriteSnapshot(hash, parsed, parsed.providers);
  }

  /** drift 状态快照：覆盖只允许用在外部修改后的文件上，并要求 revision 仍是最新。 */
  function readDriftSnapshot(revision: string): WriteSnapshot {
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
    return makeWriteSnapshot(hash, parsed, parsed.providers);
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
  function restoreStateRecord(record: FileStateRecord | undefined, kinds: Record<string, ProviderKind>): void {
    const state = readStateFile(statePath);
    if (record === undefined) delete state.files[file];
    else setFileRecord(state, file, record);
    state.kinds = kinds;
    writeStateFileAtomic(statePath, state);
  }

  /** 覆盖请求里的完整列表必须自带唯一 id。 */
  function assertUniqueProviderIds(providers: ProviderWrite[]): void {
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

  function validateAll(
    nextProviders: ProviderWrite[],
    providerIds: ReadonlySet<string>,
    builtinProviders: WriteSnapshot["builtinProviders"],
    updatingBuiltin = false,
  ): void {
    const issues: ValidationIssue[] = [];
    for (const provider of nextProviders) {
      issues.push(...validateProviderConfig(provider, {
        reservedIds: CORE_PROVIDER_IDS,
        existingIds: providerIds,
        builtinProviders,
        updatingBuiltin,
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

  function driftError(): HttpError {
    return new HttpError(409, "drift", "文件已被外部修改，请先处理");
  }

  function writeChecked(expectedHash: string | null, text: string, overwrite = false): void {
    if (writeIfUnchanged(file, expectedHash, text)) return;
    if (overwrite) throw new HttpError(409, "conflict", "文件已再次被修改，请重新加载");
    throw driftError();
  }

  function removeIfUnchanged(expectedHash: string): void {
    if (!matchesModelsFileHash(file, expectedHash)) throw driftError();
    rmSync(file, { force: true });
  }

  function assertBuiltinWritable(snapshot: WriteSnapshot, id: string): void {
    if (snapshot.builtinProviders === undefined) {
      throw new HttpError(409, "builtin-catalog-unavailable", "pi 内置目录不可用，暂时只读");
    }
    if (!snapshot.builtinProviders.has(id)) {
      throw new HttpError(409, "builtin-unknown-provider", "pi 内置目录中没有该供应商");
    }
  }

  function assertBuiltinKeyWritable(snapshot: WriteSnapshot, id: string): void {
    assertBuiltinWritable(snapshot, id);
    if (builtinForm(builtinMeta(id)) === "read-only") {
      throw new HttpError(422, "builtin-unsupported-auth", `该内置供应商不支持配置 API Key，请在 pi 中使用 pi auth login ${id}`);
    }
  }

  function assertSameKind(id: string, provider: ProviderWrite, kind: ProviderKind): void {
    if ((provider.kind ?? "custom") !== kind || (kind === "builtin" && provider.id !== id)) {
      throw new HttpError(400, "validation-failed", "不能改写供应商类型或内置供应商标识");
    }
  }

  function keepBuiltinOverrides(provider: ProviderConfig): ProviderWrite {
    return provider.kind === "builtin" ? { id: provider.id, kind: "builtin" } : provider;
  }

  /** 从概览 DTO 提取改动；目录补齐的值不能变成磁盘覆盖字段。 */
  function changedBuiltinOverrides(provider: ProviderWrite, current: ProviderConfig): BuiltinProviderWrite {
    const overrides: BuiltinProviderWrite = { id: provider.id, kind: "builtin" };
    for (const key of BUILTIN_OVERRIDE_KEYS) {
      const value = provider[key];
      if (value !== undefined && value !== current[key]) overrides[key] = value;
    }
    return overrides;
  }

  /** 回读失败时的回滚：首次创建删文件留 failed-save，否则还原保存前备份。 */
  function rollbackFailedSave(
    snapshot: WriteSnapshot,
    backupPath: string,
    writtenHash: string,
    failures: string[],
    missing: string[],
  ): never {
    const ids = failures.join("、");
    const detail = missing.length === 0 ? "" : `（缺少模型 ${missing.join("、")}）`;
    if (snapshot.providers.length === 0) {
      // 首次创建：原本没有可回滚的供应商内容；把尝试写入的文本留档后删除新文件。
      if (!matchesModelsFileHash(file, writtenHash)) throw driftError();
      backupModelsFile(file, backupDir, "failed-save", now());
      removeIfUnchanged(writtenHash);
      restoreStateRecord(undefined, snapshot.kinds);
      throw new HttpError(
        422,
        "readback-failed",
        `回读失败：供应商 ${ids} 在写入后不可见（apiKey 为字面量）${detail}，`
          + "已删除新文件并保留 failed-save 备份",
        { providers: failures, missing },
      );
    }
    const backupText = readFileSync(backupPath, "utf8");
    writeChecked(writtenHash, backupText);
    writeSaveFingerprint(statePath, file, backupText, now(), snapshot.stateRecord?.sources, snapshot.kinds);
    throw new HttpError(
      422,
      "readback-failed",
      `回读失败：供应商 ${ids} 在写入后不可见（apiKey 为字面量）${detail}，已还原保存前的配置`,
      { providers: failures, missing },
    );
  }

  async function saveSnapshot(
    snapshot: WriteSnapshot,
    nextProviders: ProviderWrite[],
    sources?: ProviderSources,
    removedIds: readonly string[] = [],
    changedBuiltins: ReadonlySet<string> = new Set(),
    overwrite = false,
  ): Promise<SaveResult> {
    validateAll(nextProviders.filter((provider) => provider.kind !== "builtin"),
      snapshot.providerIds, snapshot.builtinProviders);
    const { text, kinds } = assembleProvidersForWrite(
      nextProviders, snapshot.schema, snapshot.kinds, snapshot.original, removedIds,
    );
    const backupPath = backupModelsFile(file, backupDir, overwrite ? "overwrite-external" : "save", now());
    writeChecked(snapshot.hash, text, overwrite);
    // 外部修改后旧来源已失效（spec §9.3）：覆盖只保留本次请求带来的来源。
    writeSaveFingerprint(statePath, file, text, now(),
      mergeSources(overwrite ? undefined : snapshot.sources, sources, removedIds), kinds);

    const outcome = await verifyReadback(probe, collectWrittenProviders(JSON.parse(text), kinds, changedBuiltins));
    if (outcome.failures.length > 0) {
      if (!overwrite) rollbackFailedSave(snapshot, backupPath, hashText(text), outcome.failures, outcome.missing);
      writeChecked(hashText(text), readFileSync(backupPath, "utf8"), true);
      restoreStateRecord(snapshot.stateRecord, snapshot.kinds);
      const detail = `（缺少模型 ${outcome.missing.join("、")}）`;
      throw new HttpError(
        422, "readback-failed",
        `回读失败：供应商 ${outcome.failures.join("、")} 在覆盖后不可见（apiKey 为字面量）${detail}，已还原覆盖前的文件`,
        { providers: outcome.failures, missing: outcome.missing },
      );
    }
    return {
      file: readCurrentFile(file, statePath).info,
      warnings: unresolvedWarnings(overwrite ? "已覆盖" : "已保存", outcome.unresolved, outcome.missing),
      affectedSessions: affectedSessions(),
    };
  }

  async function create(
    provider: ProviderWrite,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const clean = stripSources(provider);
      if (snapshot.providerIds.has(clean.id)) {
        throw new HttpError(409, "conflict", "供应商已存在");
      }
      const knownKind = snapshot.kinds[clean.id];
      if (knownKind !== undefined) assertSameKind(clean.id, clean, knownKind);
      const changed = new Set<string>();
      if (clean.kind === "builtin") {
        assertBuiltinKeyWritable(snapshot, clean.id);
        validateAll([clean], snapshot.providerIds, snapshot.builtinProviders);
        changed.add(clean.id);
      }
      return saveSnapshot(snapshot, [...snapshot.providers.map(keepBuiltinOverrides), clean], sources, [], changed);
    });
  }

  async function update(
    id: string,
    provider: ProviderWrite,
    revision: string,
    sources?: ProviderSources,
  ): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const index = snapshot.providers.findIndex((existing) => existing.id === id);
      if (index < 0) throw new HttpError(404, "not-found", "供应商不存在");

      const clean = stripSources(provider);
      const old = snapshot.providers[index]!;
      if (old.kind === "builtin") assertBuiltinKeyWritable(snapshot, id);
      assertSameKind(id, clean, old.kind);
      const newId = clean.id;
      const renaming = newId !== id;
      if (renaming && Object.hasOwn(snapshot.kinds, newId) && snapshot.kinds[newId] === "builtin") {
        assertSameKind(newId, clean, "builtin");
      }
      if (renaming && snapshot.providerIds.has(newId)) {
        throw new HttpError(
          400,
          "validation-failed",
          "id: 已存在同名供应商",
          [{ level: "error", path: "id", message: "已存在同名供应商" }],
        );
      }

      const changed = new Set<string>();
      let replacement = clean;
      if (clean.kind === "builtin") {
        // 内置 PUT：省略 name/baseUrl 则保留原覆盖，显式传空字符串则清除。
        // 请求里的 models/api/advanced 不参与更新；兼容已有表单提交的完整 DTO。
        if ("models" in clean) {
          replacement = { ...changedBuiltinOverrides(clean, old), apiKey: clean.apiKey };
        }
        validateAll([replacement], snapshot.providerIds, snapshot.builtinProviders, true);
        changed.add(id);
      }
      const next = snapshot.providers.map((existing, current) =>
        (current === index ? replacement : keepBuiltinOverrides(existing)));
      // 改标识时把旧来源搬到新标识；请求里的 sources 继续保持新标识。
      const saveSnapshotBase = renaming
        ? { ...snapshot, sources: moveProviderSources(snapshot.sources, id, newId) }
        : snapshot;
      return saveSnapshot(
        saveSnapshotBase,
        next,
        sources,
        renaming ? [id] : [],
        changed,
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
      const nextIds = new Set(clean.map((provider) => provider.id));
      const removedIds = [...snapshot.providerIds].filter((id) => !nextIds.has(id));
      for (const id of removedIds) {
        if (resolveProviderKind(id, snapshot.kinds, snapshot.builtinProviders) === "builtin") {
          assertBuiltinWritable(snapshot, id);
        }
      }
      const existing = new Map(snapshot.providers.map((provider) => [provider.id, provider]));
      const changed = new Set<string>();
      const next = clean.map((provider) => {
        const old = existing.get(provider.id);
        if (old !== undefined || Object.hasOwn(snapshot.kinds, provider.id)) {
          assertSameKind(provider.id, provider,
            resolveProviderKind(provider.id, snapshot.kinds, snapshot.builtinProviders));
        }
        if (provider.kind !== "builtin") return provider;
        if (old === undefined) {
          assertBuiltinKeyWritable(snapshot, provider.id);
          validateAll([provider], snapshot.providerIds, snapshot.builtinProviders);
          changed.add(provider.id);
          return provider;
        }
        const overrides = changedBuiltinOverrides(provider, old);
        if (BUILTIN_OVERRIDE_KEYS.some((key) => overrides[key] !== undefined)) {
          assertBuiltinKeyWritable(snapshot, provider.id);
          const apiKey = overrides.apiKey ?? old.apiKey;
          validateAll([{ ...overrides, apiKey }], snapshot.providerIds, snapshot.builtinProviders, true);
          changed.add(provider.id);
        }
        return overrides;
      });
      return saveSnapshot(snapshot, next, sources, removedIds, changed, true);
    });
  }

  async function remove(id: string, revision: string): Promise<SaveResult> {
    return serialized(async () => {
      const snapshot = readManagedSnapshot(revision);
      const index = snapshot.providers.findIndex((existing) => existing.id === id);
      if (index < 0) throw new HttpError(404, "not-found", "供应商不存在");
      if (snapshot.providers[index]?.kind === "builtin") assertBuiltinWritable(snapshot, id);
      const next = snapshot.providers.filter((_, current) => current !== index).map(keepBuiltinOverrides);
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

  function readModelsText(): string | null {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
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

      const state = readStateFile(statePath);
      const previousRecord = getFileRecord(state, file);
      const previousKinds = getProviderKinds(state);
      let written: WrittenProvider[] = [];
      const kinds = Object.assign(Object.create(null) as Record<string, ProviderKind>, previousKinds);
      try {
        const parsed: unknown = JSON.parse(restoredText);
        if (isRecord(parsed) && isRecord(parsed.providers)) {
          const builtinProviders = loadBuiltinProviders();
          for (const id of Object.keys(parsed.providers)) {
            kinds[id] = resolveProviderKind(id, previousKinds, builtinProviders);
          }
        }
        written = collectWrittenProviders(parsed, kinds);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // 非法备份仍按原文还原，getOverview 会报告 invalid。
      }
      const previousText = readModelsText();
      // 备份原文不能重新序列化；有当前文件则先备份，以便回读失败时回滚。
      const beforeRestore = previousText === null
        ? null : backupModelsFile(file, backupDir, "before-restore", now());
      writeChecked(previousText === null ? null : hashText(previousText), restoredText);
      writeSaveFingerprint(statePath, file, restoredText, now(), undefined, kinds);
      const outcome = await verifyReadback(probe, written);
      if (outcome.failures.length > 0) {
        const ids = outcome.failures.join("、");
        if (beforeRestore !== null) {
          const backupText = readFileSync(beforeRestore, "utf8");
          writeChecked(hashText(restoredText), backupText);
          writeSaveFingerprint(statePath, file, backupText, now(), previousRecord?.sources, previousKinds);
        } else {
          removeIfUnchanged(hashText(restoredText));
          restoreStateRecord(undefined, previousKinds);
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
