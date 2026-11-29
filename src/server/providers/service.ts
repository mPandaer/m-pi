import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  BackupInfo,
  ExternalProvider,
  ProviderConfig,
  ProviderFileInfo,
  ProviderSources,
  ProvidersResponse,
  TakeoverPreview,
} from "../../shared/providers.js";
import type { SessionSummary } from "../../shared/types.js";
import type { Config } from "../config.js";
import { HttpError } from "../http-errors.js";
import {
  backupModelsFile,
  hashText,
  listBackups as listBackupFiles,
  readModelsFile,
  restoreBackup,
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
} from "./schema.js";
import {
  getFileRecord,
  readStateFile,
  setFileRecord,
  writeStateFileAtomic,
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

function isSafeBackupName(name: string): boolean {
  return name.length > 0
    && name === basename(name)
    && name !== "." && name !== ".."
    && !name.includes("\\") && !name.includes("\0");
}

export function createProviderService(options: ProviderServiceOptions): ProviderService {
  const { config, probe } = options;
  const now = options.now ?? (() => new Date());
  const file = modelsJsonPath(config);
  const statePath = providersStatePath(config);
  const backupDir = backupsDir(config);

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
    if (dryRun) {
      return {
        file: current.info,
        dropped: normalized.dropped,
        overrides: normalized.overrides,
      };
    }

    backupModelsFile(file, backupDir, "takeover", now());
    const text = serializeModelsFile(
      normalized.providers,
      normalized.schema ?? DEFAULT_MODELS_SCHEMA_URL,
    );
    writeModelsFileAtomic(file, text);
    writeFingerprint(statePath, file, text, now());
    return {
      file: readCurrentFile(file, statePath).info,
      dropped: normalized.dropped,
      overrides: normalized.overrides,
    };
  }

  async function listBackups(): Promise<BackupInfo[]> {
    return listBackupFiles(backupDir);
  }

  async function restore(name: string): Promise<ProvidersResponse> {
    if (!isSafeBackupName(name)) {
      throw new HttpError(400, "invalid-path", "备份名不合法");
    }

    const backupPath = join(backupDir, name);
    let restoredText: string;
    try {
      if (!statSync(backupPath).isFile()) throw new Error("not a file");
      restoredText = readFileSync(backupPath, "utf8");
    } catch {
      throw new HttpError(404, "not-found", "备份不存在");
    }

    // 有当前文件就先留一份，供回读失败时回滚（Task 6 接入回读）。
    if (existsSync(file)) {
      backupModelsFile(file, backupDir, "before-restore", now());
    }
    restoreBackup(backupPath, file);
    // 还原内容可能没有标记，重新判定后自然回到 unmanaged。
    writeFingerprint(statePath, file, restoredText, now());
    return getOverview();
  }

  return {
    getOverview,
    getProvider,
    getProviderNames,
    takeover,
    listBackups,
    restore,
  };
}
