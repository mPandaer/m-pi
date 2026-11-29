import { dirname, join } from "node:path";
import type { Config } from "../config.js";

/** pi 读取的 `models.json` 路径。 */
export function modelsJsonPath(config: Pick<Config, "piAgentDir">): string {
  return join(config.piAgentDir, "models.json");
}

/** 状态根目录：与数据库放在一起，测试使用临时 dbPath 时自然隔离。 */
export function stateRoot(config: Pick<Config, "dbPath">): string {
  return dirname(config.dbPath);
}

/** provider 状态文件（指纹与来源徽章）。 */
export function providersStatePath(config: Pick<Config, "dbPath">): string {
  return join(stateRoot(config), "models-state.json");
}

/** models.json 备份目录。 */
export function backupsDir(config: Pick<Config, "dbPath">): string {
  return join(stateRoot(config), "backups", "models");
}

/** models.dev 目录缓存。 */
export function modelsDevCachePath(config: Pick<Config, "dbPath">): string {
  return join(stateRoot(config), "cache", "models-dev.json");
}
