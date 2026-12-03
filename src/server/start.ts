import { existsSync, mkdirSync } from "node:fs";
import { isIPv6 } from "node:net";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { ConfigError, defaultConfigPath, loadConfig, magpieProxyPort, type Config } from "./config.js";
import { openDatabase } from "./db.js";
import { checkPi, startupWarnings } from "./diagnostics.js";
import { startMagpieProxy, type MagpieProxy } from "./magpie/proxy.js";
import type { MagpieRuntime } from "./magpie/status.js";
import { createSessionManager } from "./sessions/manager.js";
import { assertNodeVersion } from "./version.js";

export interface StartOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  host?: string;
  port?: number;
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  warnings: string[];
  close(): Promise<void>;
}

function displayUrl(address: { address: string; port: number }): string {
  const raw = address.address;
  const host = raw === "0.0.0.0" || raw === "::" ? "127.0.0.1" : isIPv6(raw) ? `[${raw}]` : raw;
  return `http://${host}:${address.port}`;
}

/** 有前端构建产物时直接托管 dist/client，否则回落到临时静态目录 public。 */
export function resolveStaticRoot(distClient: string, fallback: string): string {
  return existsSync(distClient) ? distClient : fallback;
}

export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  assertNodeVersion();

  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultConfigPath(env);
  const loaded = loadConfig(configPath, { env });
  if (!loaded.password) throw new ConfigError("invalid", configPath, "缺少口令，请运行 m-pi set-password");
  const config: Config = { ...loaded, password: loaded.password };

  // 启动诊断只提示，不影响启动流程；pi 缺失或版本过低不阻塞服务。
  const pi = await checkPi({ path: config.piPath, args: [] });
  const distClient = fileURLToPath(new URL("../../dist/client", import.meta.url));
  const staticRoot = resolveStaticRoot(distClient, fileURLToPath(new URL("../../public", import.meta.url)));
  const warnings = startupWarnings({ host: options.host ?? config.host, staticRoot, distClient, pi });
  for (const warning of warnings) console.warn(`[m-pi] ${warning}`);

  mkdirSync(config.logDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  const now = () => Date.now();
  const manager = createSessionManager({ config, db, now });
  const magpieRuntime: MagpieRuntime = { proxyPort: null };
  let app: FastifyInstance | undefined;
  let magpieProxy: MagpieProxy | undefined;
  try {
    // 服务重启不恢复会话：先落库中断标记，再接受请求。
    manager.markInterruptedOnStartup();
    app = buildApp({
      config,
      configPath,
      db,
      now,
      staticRoot,
      manager,
      magpieRuntime,
    });
    // 首个主站文档就需要知道反代的监听结果，才能发出正确的 CSP。
    const proxyPort = magpieProxyPort(config);
    if (config.magpie && proxyPort !== null) {
      try {
        magpieProxy = await startMagpieProxy({
          pageUrl: config.magpie.pageUrl,
          pageKey: config.magpie.pageKey,
          port: proxyPort,
          cookieSecret: config.cookieSecret,
          now,
        });
        magpieRuntime.proxyPort = magpieProxy.port;
      } catch {
        console.warn(`[m-pi] magpie 反代无法监听端口 ${proxyPort}；m-pi 仍可正常使用`);
      }
    }

    await app.listen({ host: options.host ?? config.host, port: options.port ?? config.port });
    console.info(JSON.stringify({ event: "pi.background_protection", enabled: config.protectBackgroundWork === true }));

    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("无法确定服务监听地址");

    const startedApp = app;
    let closing: Promise<void> | undefined;
    return {
      app: startedApp,
      url: displayUrl(address),
      warnings,
      close(): Promise<void> {
        closing ??= (async () => {
          try {
            // 先结束 pi 进程组，再关闭 HTTP 与数据库；即使结束失败也继续清理。
            await manager.shutdown();
          } finally {
            try {
              await magpieProxy?.close();
            } finally {
              magpieRuntime.proxyPort = null;
              try {
                await startedApp.close();
              } finally {
                db.close();
              }
            }
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    try {
      await magpieProxy?.close();
    } catch {
      // 保留原始启动错误。
    }
    try {
      await manager.shutdown();
    } catch {
      // 保留原始启动错误。
    }
    try {
      await app?.close();
    } catch {
      // 保留原始启动错误。
    }
    try {
      db.close();
    } catch {
      // 保留原始启动错误。
    }
    throw error;
  }
}
