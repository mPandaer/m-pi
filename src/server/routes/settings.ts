import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import type { ConfigFile, NewSessionDefaults } from "../config.js";
import {
  ConfigError,
  defaultConfigPath,
  loadConfig,
  saveConfig,
  validateNewSessionDefaults,
} from "../config.js";
import { HttpError } from "../http-errors.js";

const URL = "/api/settings/new-session-default";

/**
 * 读取/写入新会话默认模型。GET 返回进程内配置值；PUT 把新值原子写回
 * `deps.configPath`（默认 `defaultConfigPath()`），并同步内存配置，
 * 让下一次 `manager.create` 立即生效。
 */
export function registerSettingsRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get(URL, async () => {
    return deps.config.newSessionDefaults ?? null;
  });

  app.put(URL, async (request) => {
    const raw = request.body;
    let defaults: NewSessionDefaults | null;
    try {
      defaults = validateNewSessionDefaults(raw === undefined ? null : raw, "") ?? null;
    } catch (error) {
      if (error instanceof ConfigError) {
        throw new HttpError(400, "invalid-body", "newSessionDefaults 必须是含 provider/modelId 的对象或 null");
      }
      throw error;
    }

    const configPath = deps.configPath ?? defaultConfigPath();
    let fileConfig: ConfigFile;
    try {
      // 设置接口在服务运行中调用，config 里的 password 已由启动流程校验过。
      fileConfig = loadConfig(configPath, { requirePassword: false });
    } catch (error) {
      if (error instanceof ConfigError && error.code === "missing") {
        fileConfig = deps.config;
      } else {
        throw error;
      }
    }

    const next: ConfigFile = { ...fileConfig, newSessionDefaults: defaults };
    saveConfig(configPath, next);
    deps.config.newSessionDefaults = defaults;
    return defaults;
  });
}
