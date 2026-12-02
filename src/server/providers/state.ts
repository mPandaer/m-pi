import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderKind, ProviderSources } from "../../shared/providers.js";

/** state 文件里的逐字段来源；与 shared `ProviderSources` 同形，不在本模块重复定义。 */
export type SourceMap = ProviderSources;

export interface FileStateRecord {
  lastWrittenHash: string;
  lastWrittenAt: string;
  sources?: SourceMap;
}

export interface ProviderStateFile {
  version: 1;
  files: Record<string, FileStateRecord>;
  kinds: Record<string, ProviderKind>;
}

function emptyState(): ProviderStateFile {
  // 空原型：文件路径和供应商标识来自 JSON。
  return { version: 1, files: Object.create(null), kinds: Object.create(null) };
}

function isReservedKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/** 读取状态文件；文件不存在或内容非法时返回空状态。 */
export function readStateFile(path: string): ProviderStateFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return emptyState();
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyState();
  }

  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.files)) {
    return emptyState();
  }

  const state = emptyState();
  if (isRecord(parsed.kinds)) {
    for (const [id, kind] of Object.entries(parsed.kinds)) {
      if (kind === "builtin" || kind === "custom") setProviderKind(state, id, kind);
    }
  }
  for (const [filePath, rawRecord] of Object.entries(parsed.files)) {
    if (isReservedKey(filePath)) continue;
    if (!isRecord(rawRecord)) continue;
    if (typeof rawRecord.lastWrittenHash !== "string"
      || typeof rawRecord.lastWrittenAt !== "string") {
      continue;
    }
    const record: FileStateRecord = {
      lastWrittenHash: rawRecord.lastWrittenHash,
      lastWrittenAt: rawRecord.lastWrittenAt,
    };
    if (isRecord(rawRecord.sources)) {
      record.sources = normalizeLegacySources(rawRecord.sources);
    }
    setFileRecord(state, filePath, record);
  }

  return state;
}

function normalizeLegacySources(sources: Record<string, unknown>): ProviderSources {
  // 旧版目录徽章在读取时迁移，兼容旧状态文件，不为此触发写盘。
  for (const provider of Object.values(sources)) {
    if (!isRecord(provider)) continue;
    for (const model of Object.values(provider)) {
      if (!isRecord(model)) continue;
      for (const [field, source] of Object.entries(model)) {
        if (source === 'catalog') model[field] = "models-dev";
      }
    }
  }
  return sources as ProviderSources;
}

/** 原子写状态文件（同目录临时文件 → fsync → rename）。 */
export function writeStateFileAtomic(path: string, state: ProviderStateFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const temp = join(dirname(path), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);

  let fd: number | null = null;
  try {
    fd = openSync(temp, "w", existingMode(path));
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭失败，保留原始错误。
      }
    }
    try {
      rmSync(temp, { force: true });
    } catch {
      // 忽略清理失败，保留原始错误。
    }
    throw error;
  }
}

/** 按绝对路径取该文件的记录。 */
export function getFileRecord(
  state: ProviderStateFile,
  path: string,
): FileStateRecord | undefined {
  return Object.hasOwn(state.files, path) ? state.files[path] : undefined;
}

/** 按绝对路径写入该文件的记录（就地修改）。 */
export function setFileRecord(
  state: ProviderStateFile,
  path: string,
  record: FileStateRecord,
): void {
  if (!isReservedKey(path)) state.files[path] = record;
}

export function getProviderKinds(state: ProviderStateFile): Record<string, ProviderKind> {
  return state.kinds;
}

export function setProviderKind(state: ProviderStateFile, id: string, kind: ProviderKind): void {
  if (!isReservedKey(id)) state.kinds[id] = kind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function existingMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch (error) {
    if (isMissing(error)) return 0o600;
    throw error;
  }
}
