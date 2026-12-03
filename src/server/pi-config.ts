import { closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

export const MAX_MODELS_FILE_BYTES = 1_048_576;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function piModelsPath(agentDir: string): string {
  return join(agentDir, "models.json");
}

function readPiModelsFile(agentDir: string): string | undefined {
  const path = piModelsPath(agentDir);
  const stats = statSync(path);
  if (!stats.isFile() || stats.size > MAX_MODELS_FILE_BYTES) return;

  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    // 多读至多一个字节以检测 stat 后增长的文件，不解析截断内容。
    const buffer = Buffer.allocUnsafe(MAX_MODELS_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const size = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (size === 0) return buffer.toString("utf8", 0, offset);
      offset += size;
    }
  } finally {
    closeSync(fd);
  }
}

export function readPiProviderNames(agentDir: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const contents = readPiModelsFile(agentDir);
    if (contents === undefined) return names;
    const models: unknown = JSON.parse(contents);
    if (isRecord(models) && isRecord(models.providers)) {
      for (const [id, provider] of Object.entries(models.providers)) {
        const name = isRecord(provider) ? provider.name : undefined;
        names.set(id, typeof name === "string" && name.trim() !== "" ? name : id);
      }
    }
  } catch {
    // 文件不存在、不可读或不是合法 JSON 时，不影响会话和状态接口。
  }
  return names;
}

export function countForeignProviders(agentDir: string): number {
  const names = readPiProviderNames(agentDir);
  names.delete("magpie");
  return names.size;
}
