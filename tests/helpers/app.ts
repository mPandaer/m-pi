import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/server/app.js";
import { SESSION_COOKIE } from "../../src/server/auth.js";
import type { Config } from "../../src/server/config.js";
import { openDatabase, type Db } from "../../src/server/db.js";
import { hashPassword } from "../../src/server/password.js";
import type { ProviderService } from "../../src/server/providers/service.js";
import { createSessionManager, type SessionManager } from "../../src/server/sessions/manager.js";

const fakePiScript = fileURLToPath(new URL("../fixtures/fake-pi.mjs", import.meta.url));

export function makeTestContext(options: {
  scenario?: unknown;
  outboundOptions?: Record<string, unknown>;
  providerService?: ProviderService;
} = {}): {
  dir: string; config: Config; db: Db; app: FastifyInstance; manager: SessionManager;
  setNow(ms: number): void; close(): Promise<void>;
} {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-app-"));
  const staticRoot = join(dir, "public");
  const dbDir = join(dir, "db");
  mkdirSync(staticRoot, { recursive: true });
  mkdirSync(dbDir, { recursive: true });
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>m-pi</title><h1>m-pi</h1>\n");

  const dbPath = join(dbDir, "m-pi.db");
  const logDir = join(dir, "logs");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, `${JSON.stringify({ dbPath, logDir }, null, 2)}\n`);

  const config: Config = {
    host: "127.0.0.1",
    port: 8787,
    password: hashPassword("correct horse battery"),
    cookieSecret: "test-secret",
    piPath: "pi",
    dbPath,
    logDir,
    secureCookie: false,
    piAgentDir: join(dir, "agent"),
    newSessionDefaults: null,
  };
  const db = openDatabase(dbPath);
  let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  const scenarioPath = join(dir, "scenario.json");
  const scenario = options.scenario ?? {
    version: "1.6.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [],
    steps: [],
  };
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  // 注入场景的测试常用虚拟项目路径（如 /srv/a），假 pi 无法 chdir 到那里；
  // 没有场景的测试保持按项目目录启动，以覆盖真实的 cwd 语义。
  const launcherCwd = options.scenario === undefined ? undefined : dir;
  const manager = createSessionManager({
    config, db, now: () => nowMs,
    launcher: { path: process.execPath, args: [fakePiScript, scenarioPath], cwd: launcherCwd },
  });
  const app = buildApp({
    config, configPath, db, now: () => nowMs, staticRoot, manager,
    ...(options.outboundOptions === undefined ? {} : { outboundOptions: options.outboundOptions }),
    ...(options.providerService === undefined ? {} : { providerService: options.providerService }),
  });

  return {
    dir,
    config,
    db,
    app,
    manager,
    setNow(ms: number): void { nowMs = ms; },
    async close(): Promise<void> {
      await manager.shutdown();
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function login(app: FastifyInstance, password = "correct horse battery"): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin: "http://localhost:8787", host: "localhost:8787" },
    payload: { password },
  });
  const cookie = res.cookies.find((item) => item.name === SESSION_COOKIE);
  if (!cookie) throw new Error("登录响应缺少会话 Cookie");
  return `${SESSION_COOKIE}=${cookie.value}`;
}
