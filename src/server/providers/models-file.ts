import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { BackupInfo, BackupReason } from "../../shared/providers.js";
import { ModelsFileError } from "./schema.js";

export interface ModelsFileContents {
  text: string;
  parsed: unknown;
  hash: string;
}

/** 文件内容指纹：`sha256:<hex>`。 */
export function hashText(contents: string | Buffer): string {
  return `sha256:${createHash("sha256").update(contents).digest("hex")}`;
}

/** 读取 models.json；文件不存在返回 null，非法 JSON 抛 `ModelsFileError("invalid")`。 */
export function readModelsFile(path: string): ModelsFileContents | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  const text = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ModelsFileError("invalid", "models.json 不是有效的 JSON", { cause: error });
  }

  return { text, parsed, hash: hashText(bytes) };
}

/**
 * 原子写入：同目录临时文件 → fsync → rename。
 * 目标存在时跟随符号链接写真实目标；不存在时按原路径写。
 */
export function writeModelsFileAtomic(path: string, contents: string | Buffer): void {
  const target = resolveWriteTarget(path);
  // agent 目录必须由 pi 预先创建；这里不替用户创建，避免写进错误的路径。
  const targetDir = dirname(target);
  if (!existsSync(targetDir)) {
    throw new Error(`pi agent 目录不存在，无法写入 ${target}`);
  }

  const temp = join(dirname(target), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    // 保留原文件权限，避免含 apiKey 的 models.json 被临时文件的默认权限放宽。
    fd = openSync(temp, "w", existingMode(target));
    writeFileSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, target);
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

/** 仅当当前文件哈希与期望值一致时才原子写入；返回是否写入。 */
export function writeIfUnchanged(path: string, expectedHash: string | null, contents: string | Buffer): boolean {
  if (!matchesModelsFileHash(path, expectedHash)) return false;
  writeModelsFileAtomic(path, contents);
  return true;
}

/** null 表示期望文件尚不存在。 */
export function matchesModelsFileHash(path: string, expectedHash: string | null): boolean {
  try {
    return hashText(readFileSync(path)) === expectedHash;
  } catch (error) {
    if (isMissing(error)) return expectedHash === null;
    throw error;
  }
}

/** 备份 models.json，返回备份文件绝对路径。 */
export function backupModelsFile(
  path: string,
  dir: string,
  reason: BackupReason,
  now: Date = new Date(),
): string {
  mkdirSync(dir, { recursive: true });
  const stamp = backupStamp(now);
  const target = join(dir, `models-${stamp}-${reason}.json`);
  copyFileSync(path, target);
  return target;
}

/** 列出备份，最新在前；解析失败的文件仍返回，`modelCount` 为 null。 */
export function listBackups(dir: string): BackupInfo[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }

  const backups: BackupInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parsedName = parseBackupName(entry.name);
    if (parsedName === null) continue;
    const path = join(dir, entry.name);
    let size: number;
    try {
      size = statSync(path).size;
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    backups.push({
      name: entry.name,
      createdAt: parsedName.createdAt,
      reason: parsedName.reason,
      size,
      modelCount: countModels(path),
    });
  }

  return backups.sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

/** 用备份内容覆盖目标文件（原子写）。 */
export function restoreBackup(backupPath: string, targetPath: string): void {
  writeModelsFileAtomic(targetPath, readFileSync(backupPath, "utf8"));
}

function resolveWriteTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isMissing(error)) return path;
    throw error;
  }
}

function existingMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch (error) {
    if (isMissing(error)) return 0o600;
    throw error;
  }
}

const BACKUP_NAME_PATTERN =
  /^models-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})-(takeover|save|overwrite-external|before-restore|failed-save)\.json$/;

function parseBackupName(name: string): { createdAt: string; reason: BackupReason } | null {
  const match = BACKUP_NAME_PATTERN.exec(name);
  if (match === null) return null;
  const [, year, month, day, hour, minute, second, millis, reason] = match;
  return {
    createdAt: `${year}-${month}-${day}T${hour}:${minute}:${second}.${millis}Z`,
    reason: reason as BackupReason,
  };
}

function countModels(path: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return null;

  let count = 0;
  for (const provider of Object.values(parsed.providers)) {
    if (isRecord(provider) && Array.isArray(provider.models)) {
      count += provider.models.length;
    }
  }
  return count;
}

function backupStamp(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return [
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`,
    pad(date.getUTCMilliseconds(), 3),
  ].join("-");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
