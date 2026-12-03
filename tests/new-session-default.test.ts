import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import { login, makeTestContext } from "./helpers/app.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;
const NOTICE = "默认模型不可用，已回退 pi 默认";

it("读写/清除 newSessionDefaults", async () => {
  const ctx = makeTestContext();
  try {
    const cookie = await login(ctx.app);

    const initial = await ctx.app.inject({
      method: "GET",
      url: "/api/settings/new-session-default",
      headers: { cookie },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toBeNull();

    const configPath = join(ctx.dir, "config.json");
    const magpie = { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef", publicOrigin: null, futureField: true };
    const current = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(configPath, JSON.stringify({ ...current, magpie }));

    const put = await ctx.app.inject({
      method: "PUT",
      url: "/api/settings/new-session-default",
      headers: { cookie, origin: ORIGIN, host: HOST },
      payload: { provider: "relay", modelId: "m1", thinkingLevel: "high" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ provider: "relay", modelId: "m1", thinkingLevel: "high" });

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/settings/new-session-default",
      headers: { cookie },
    });
    expect(res.json()).toEqual({ provider: "relay", modelId: "m1", thinkingLevel: "high" });
    // 写回配置文件，而不是只改内存。
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(saved.magpie).toEqual(magpie);
    expect(saved.newSessionDefaults).toEqual({
      provider: "relay", modelId: "m1", thinkingLevel: "high",
    });
    // 下一次 create 从内存配置读到的也是新值。
    expect(ctx.config.newSessionDefaults).toEqual({
      provider: "relay", modelId: "m1", thinkingLevel: "high",
    });

    const cleared = await ctx.app.inject({
      method: "PUT",
      url: "/api/settings/new-session-default",
      headers: { cookie, origin: ORIGIN, host: HOST },
      payload: null,
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toBeNull();
    expect((await ctx.app.inject({
      method: "GET", url: "/api/settings/new-session-default", headers: { cookie },
    })).json()).toBeNull();
  } finally {
    await ctx.close();
  }
});

it("PUT 要求 Origin，并校验请求体形状", async () => {
  const ctx = makeTestContext();
  try {
    const cookie = await login(ctx.app);

    const noOrigin = await ctx.app.inject({
      method: "PUT",
      url: "/api/settings/new-session-default",
      headers: { cookie },
      payload: { provider: "relay", modelId: "m1" },
    });
    expect(noOrigin.statusCode).toBe(403);
    expect(noOrigin.json().error.code).toBe("origin-required");

    for (const payload of [{ provider: "relay" }, { provider: "", modelId: "m1" }, []]) {
      const bad = await ctx.app.inject({
        method: "PUT",
        url: "/api/settings/new-session-default",
        headers: { cookie, origin: ORIGIN, host: HOST },
        payload,
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe("invalid-body");
    }
  } finally {
    await ctx.close();
  }
});

interface ManagerContext {
  dir: string;
  projectPath: string;
  manager: ReturnType<typeof createSessionManager>;
  argsLog: string;
}

function managerContext(options: {
  script?: (dir: string) => string;
  newSessionDefaults?: { provider: string; modelId: string; thinkingLevel?: string } | null;
} = {}): ManagerContext {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-default-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const scenarioPath = join(dir, "scenario.json");
  const argsLog = join(dir, "args.jsonl");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [],
    steps: [],
  }));
  const recorderPath = join(dir, "recorder.mjs");
  writeFileSync(recorderPath, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const scriptPath = options.script === undefined ? recorderPath : options.script(dir);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: true, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const config: any = {
    piPath: "pi", logDir: join(dir, "logs"), dbPath: join(dir, "m.db"),
    newSessionDefaults: options.newSessionDefaults ?? null,
  };
  const manager = createSessionManager({
    config, db, now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
  });
  return { dir, projectPath, manager, argsLog };
}

function createArgs(logPath: string): string[][] {
  return readFileSync(logPath, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args.includes("--session-id"));
}

it("create 把默认模型写成 --provider/--model/--thinking 参数", async () => {
  const ctx = managerContext();
  try {
    await ctx.manager.create({
      projectPath: ctx.projectPath,
      defaults: { provider: "relay", modelId: "m1", thinkingLevel: "high" },
    });
    expect(createArgs(ctx.argsLog)[0]).toEqual(expect.arrayContaining([
      "--provider", "relay", "--model", "m1", "--thinking", "high",
    ]));
  } finally {
    await ctx.manager.shutdown();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("create 未传 defaults 时沿用配置里的 newSessionDefaults", async () => {
  const ctx = managerContext({
    newSessionDefaults: { provider: "relay", modelId: "m2", thinkingLevel: "low" },
  });
  try {
    await ctx.manager.create({ projectPath: ctx.projectPath });
    const args = createArgs(ctx.argsLog)[0]!;
    expect(args).toEqual(expect.arrayContaining([
      "--provider", "relay", "--model", "m2", "--thinking", "low",
    ]));
  } finally {
    await ctx.manager.shutdown();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("默认模型不可用时仍创建会话并提示，重试不带默认参数", async () => {
  // 第一次带 --provider 的启动让 get_state 返回失败；重试时恢复为正常场景。
  const ctx = managerContext({
    script: (dir) => {
      const path = join(dir, "flaky.mjs");
      const scenarioPath = join(dir, "scenario.json");
      const sessionArgsLog = join(dir, "args.jsonl");
      writeFileSync(path, `
        import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
        const scenarioPath = ${JSON.stringify(scenarioPath)};
        appendFileSync(${JSON.stringify(sessionArgsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
        const sessionArgs = process.argv.slice(3);
        const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
        scenario.steps = sessionArgs.includes("--provider")
          ? [{ match: "get_state", error: "模型不可用" }]
          : [];
        writeFileSync(scenarioPath, JSON.stringify(scenario));
        await import(${JSON.stringify(pathToFileURL(fakePi).href)});
      `);
      return path;
    },
  });
  try {
    const session = await ctx.manager.create({
      projectPath: ctx.projectPath,
      defaults: { provider: "gone", modelId: "m0" },
    });
    expect(session.id).toBeTruthy();
    expect(session.lastError).toContain("默认模型");
    expect(ctx.manager.getSnapshot(session.id)?.state.error).toContain("默认模型");

    const args = createArgs(ctx.argsLog);
    expect(args).toHaveLength(2);
    expect(args[0]).toEqual(expect.arrayContaining(["--provider", "gone", "--model", "m0"]));
    expect(args[1]).not.toContain("--provider");
    expect(args[1]).not.toContain("--model");
    expect(session.lastError).toBe(NOTICE);
  } finally {
    await ctx.manager.shutdown();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});
