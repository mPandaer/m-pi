import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export type PathErrorCode = "not-absolute" | "not-found" | "not-directory" | "not-readable" | "not-writable";

const MESSAGES: Record<PathErrorCode, string> = {
  "not-absolute": "路径必须是绝对路径",
  "not-found": "路径不存在",
  "not-directory": "路径不是目录",
  "not-readable": "目录不可读",
  "not-writable": "目录不可写",
};

export class PathValidationError extends Error {
  constructor(readonly code: PathErrorCode, readonly path: string) {
    super(MESSAGES[code]);
    this.name = "PathValidationError";
  }
}

async function resolveExistingDirectory(input: string, writeAccess: boolean): Promise<string> {
  if (input.length === 0 || input.includes("\0") || !isAbsolute(input)) {
    throw new PathValidationError("not-absolute", input);
  }

  let resolved: string;
  try {
    resolved = await realpath(input);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new PathValidationError(code === "ENOENT" || code === "ENOTDIR" ? "not-found" : "not-readable", input);
  }

  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new PathValidationError("not-directory", input);
  } catch (error) {
    if (error instanceof PathValidationError) throw error;
    throw new PathValidationError("not-readable", input);
  }

  try {
    await access(resolved, writeAccess ? constants.R_OK | constants.W_OK : constants.R_OK);
  } catch {
    throw new PathValidationError(writeAccess ? "not-writable" : "not-readable", input);
  }

  return resolved;
}

export async function resolveProjectPath(input: string): Promise<string> {
  return resolveExistingDirectory(input, true);
}

export async function resolveDirectory(input: string): Promise<string> {
  return resolveExistingDirectory(input, false);
}

export async function listDirectories(dir: string): Promise<{ name: string; path: string }[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const directories: { name: string; path: string }[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (!(await stat(path)).isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    directories.push({ name: entry.name, path });
  }
  return directories.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
