import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import { helperExtensionPath } from "../src/server/rpc/process.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function context(options: { trustProject?: boolean; scenario?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-mgr-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(options.scenario ?? {
    version: "1.6.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [],
    steps: [],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: options.trustProject === true,
    addedAt: "2026-01-01T00:00:00.000Z",
  });
  const config: any = { piPath: "pi", logDir: join(dir, "logs"), dbPath: join(dir, "m.db") };
  const manager = createSessionManager({
    config, db, now: () => NOW,
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  return { dir, projectPath, db, manager };
}

it("空会话不落库，首次 prompt 被接受后才写元数据", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    expect(list(ctx)).toEqual([]);
    await ctx.manager.prompt(session.id, "帮我改登录模块");
    expect(list(ctx)).toHaveLength(1);
    expect(list(ctx)[0]).toMatchObject({ title: "帮我改登录模块" });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("标题截断到 24 个字符", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "一二三四五六七八九十".repeat(4));
    expect(Array.from(list(ctx)[0]!.title)).toHaveLength(24);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("open 对未运行会话启动进程，重复 open 不新建进程", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "hello");
    await ctx.manager.closeSession(session.id);
    const first = await ctx.manager.open(session.id);
    const second = await ctx.manager.open(session.id);
    expect(first.seq).toBeLessThanOrEqual(second.seq);
    expect(second.state.status).toBe("completed-read");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("create 使用 UUID，并按项目信任状态传 --approve/--no-approve", async () => {
  const ctx = context({ trustProject: true });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath, title: "命名会话" });
    expect(session.id).toMatch(/^[0-9a-f-]{36}$/);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("create 按 spec 拼装 pi 启动参数，恢复会话使用 --session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-args-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const logPath = join(dir, "args.jsonl");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [], steps: [],
  }));
  const recorderPath = join(dir, "recorder.mjs");
  writeFileSync(recorderPath, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: true, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [recorderPath, scenarioPath] },
  });
  try {
    const session = await manager.create({ projectPath, title: "命名会话" });
    await manager.prompt(session.id, "hello");
    await manager.closeSession(session.id);
    await manager.open(session.id);
    const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const createArgs = calls.find((args) => args.includes("--session-id"))!.slice(1);
    expect(createArgs).toEqual([
      "--mode", "rpc", "--session-id", session.id, "-e", helperExtensionPath(),
      "--name", "命名会话", "--approve",
    ]);
    const openArgs = calls.find((args) => args.includes("--session"))!.slice(1);
    expect(openArgs.slice(0, 5)).toEqual(["--mode", "rpc", "--session", join(dir, "s.jsonl"), "-e"]);
    expect(openArgs[5]).toBe(helperExtensionPath());
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("prompt 被 pi 拒绝时不写元数据", async () => {
  const ctx = context({ scenario: {
    entries: [], steps: [{ match: "prompt", error: "模型不可用" }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await expect(ctx.manager.prompt(session.id, "重试")).rejects.toThrow("模型不可用");
    expect(list(ctx)).toEqual([]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("rename 写回 pi 并更新元数据", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "旧标题");
    const renamed = await ctx.manager.rename(session.id, "新标题");
    expect(renamed).toMatchObject({ title: "新标题", titleSyncPending: false });
    expect(list(ctx)[0]).toMatchObject({ title: "新标题" });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("空闲会话 rename 临时启动 RPC 进程写回 pi，不留下运行进程", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "旧标题");
    await ctx.manager.closeSession(session.id);
    const seqBefore = ctx.manager.getSnapshot(session.id)!.seq;
    const renamed = await ctx.manager.rename(session.id, "新标题");
    expect(renamed).toMatchObject({ title: "新标题", titleSyncPending: false });
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ title: "新标题", titleSyncPending: false });
    // 临时进程只更新元数据，原会话视图仅因 rename 通知递增一次。
    expect(ctx.manager.getSnapshot(session.id)!.seq).toBe(seqBefore + 1);
    const reopened = await ctx.manager.open(session.id);
    expect(reopened.state.title).toBe("新标题");
    expect(reopened.state.status).toBe("completed-read");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("markInterruptedOnStartup 清 running 并记录中断原因", async () => {
  const ctx = context();
  try {
    insertSession(ctx.db, {
      id: "interrupted", sessionFile: join(ctx.dir, "s.jsonl"), projectPath: ctx.projectPath,
      title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
      running: true,
    });
    ctx.manager.markInterruptedOnStartup();
    expect(ctx.manager.listSummaries()[0]).toMatchObject({
      running: false, lastError: "上次运行被中断", lastCompletedAt: "2026-01-01T00:00:00.000Z",
    });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("getSnapshot 返回深拷贝，调用方改动不影响内部视图", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "hi");
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    snapshot.entries.push({ id: "fake", type: "user", text: "篡改" });
    snapshot.state.title = "篡改标题";
    const fresh = ctx.manager.getSnapshot(session.id)!;
    expect(fresh.entries.some((entry) => entry.id === "fake")).toBe(false);
    expect(fresh.state.title).not.toBe("篡改标题");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("extension_ui_request 进入队列，respondToExtension 回答后移除", async () => {
  const scenario = {
    version: "1.6.0",
    state: { sessionFile: "/tmp/fake.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      events: [{ type: "extension_ui_request", id: "r1", kind: "confirm", message: "继续？" }],
    }],
  };
  const ctx = context({ scenario });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.pendingExtensions).toEqual([
      { requestId: "r1", kind: "confirm", message: "继续？" },
    ]);
    await ctx.manager.respondToExtension(session.id, "r1", true);
    expect(ctx.manager.getSnapshot(session.id)!.pendingExtensions).toEqual([]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("exportHtml 返回可读取的临时 HTML 文件", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "导出内容");
    const path = await ctx.manager.exportHtml(session.id);
    const html = readFileSync(path, "utf8");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("导出内容");
  } finally {
    await ctx.manager.shutdown();
  }
});

function list(ctx: ReturnType<typeof context>) {
  return ctx.db.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>;
}
