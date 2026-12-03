import { createServer, type AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { runSetPassword } from "../src/server/cli/index.js";
import { loadConfig, saveConfig } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { getSession, insertSession } from "../src/server/repositories/sessions.js";
import type { ManagerOptions, SessionManager } from "../src/server/sessions/manager.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import { startServer } from "../src/server/start.js";

const calls = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock("../src/server/sessions/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/sessions/manager.js")>();
  return {
    ...actual,
    createSessionManager: (options: ManagerOptions): SessionManager => {
      const manager = actual.createSessionManager(options);
      return {
        ...manager,
        markInterruptedOnStartup(): void {
          calls.events.push("mark");
          manager.markInterruptedOnStartup();
        },
        async shutdown(): Promise<void> {
          calls.events.push("shutdown");
          await manager.shutdown();
        },
      };
    },
  };
});

async function makeConfig(): Promise<{ configPath: string; dbPath: string; env: NodeJS.ProcessEnv }> {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-startup-"));
  const configPath = join(dir, "config.json");
  const env = { HOME: dir };
  await runSetPassword({
    configPath, password: "correct horse", env, stdout: { write() {} } as never,
  });
  const dbPath = join(dir, "m.db");
  const config = loadConfig(configPath, { env });
  saveConfig(configPath, { ...config, dbPath, logDir: join(dir, "logs") });
  return { configPath, dbPath, env };
}

it("重启时运行中的会话变为已完成未读，并记录中断", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-int-"));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: "/srv/p", name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(db, {
    id: "s1", sessionFile: join(dir, "s.jsonl"), projectPath: "/srv/p", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", running: true,
  });
  const manager = createSessionManager({ config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => Date.now() });
  manager.markInterruptedOnStartup();
  const list = manager.listSummaries();
  expect(list[0]).toMatchObject({ running: false, lastError: "上次运行被中断" });
  expect(list[0]!.lastCompletedAt).not.toBeNull();
});

it("startServer 在监听前标记中断，关闭时先结束 manager 再关 app", async () => {
  calls.events.length = 0;
  const { configPath, dbPath, env } = await makeConfig();
  const seed = openDatabase(dbPath);
  insertProject(seed, { path: "/srv/p", name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(seed, {
    id: "s1", sessionFile: join(dirname(dbPath), "s.jsonl"), projectPath: "/srv/p", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", running: true,
  });
  seed.close();

  const server = await startServer({ configPath, env, host: "127.0.0.1", port: 0 });
  const originalClose = server.app.close.bind(server.app);
  server.app.close = ((...args: Parameters<typeof server.app.close>) => {
    calls.events.push("app-close");
    return originalClose(...args);
  }) as typeof server.app.close;
  try {
    expect(calls.events).toEqual(["mark"]);
    const check = openDatabase(dbPath);
    try {
      expect(getSession(check, "s1")).toMatchObject({ running: false, lastError: "上次运行被中断" });
    } finally {
      check.close();
    }
    expect((await fetch(`${server.url}/`)).status).toBe(200);
  } finally {
    await server.close();
  }
  expect(calls.events).toEqual(["mark", "shutdown", "app-close"]);
});

it("主站绑定失败时仍关闭 manager 并释放反代端口", async () => {
  calls.events.length = 0;
  const { configPath, env } = await makeConfig();
  const available = createServer();
  await new Promise<void>((resolve) => available.listen(0, "127.0.0.1", resolve));
  const proxyPort = (available.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => available.close((error) => error ? reject(error) : resolve()));
  saveConfig(configPath, { magpie: { pageUrl: "http://127.0.0.1:3430", pageKey: "fake-magpie-page-key", proxyPort } });
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = (blocker.address() as AddressInfo).port;
  try {
    await expect(startServer({ configPath, env, host: "127.0.0.1", port })).rejects.toThrow();
    expect(calls.events).toEqual(["mark", "shutdown"]);
    await new Promise<void>((resolve, reject) => {
      available.once("error", reject);
      available.listen(proxyPort, "0.0.0.0", resolve);
    });
    await new Promise<void>((resolve, reject) => available.close((error) => error ? reject(error) : resolve()));
  } finally {
    await new Promise<void>((resolve, reject) => blocker.close((error) => error ? reject(error) : resolve()));
  }
});
