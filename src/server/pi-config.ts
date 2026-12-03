import { readFileSync } from "node:fs";
import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function piModelsPath(agentDir: string): string {
  return join(agentDir, "models.json");
}

export function readPiProviderNames(agentDir: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const models: unknown = JSON.parse(readFileSync(piModelsPath(agentDir), "utf8"));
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
