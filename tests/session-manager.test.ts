import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import type { PatchOp, SessionState } from "../src/shared/session.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { getSession, insertSession, updateSession } from "../src/server/repositories/sessions.js";
import { createSessionManager, type SessionManager } from "../src/server/sessions/manager.js";
import { helperExtensionPath } from "../src/server/rpc/process.js";
import { RpcClient } from "../src/server/rpc/client.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function context(options: {
  trustProject?: boolean; scenario?: unknown; scriptPath?: string; helperPath?: () => string;
  managerOptions?: Record<string, unknown>; configOptions?: Record<string, unknown>;
} = {}) {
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
  const config: any = { piPath: "pi", logDir: join(dir, "logs"), dbPath: join(dir, "m.db"), ...options.configOptions };
  const manager = createSessionManager({
    config, db, now: () => NOW,
    launcher: { path: process.execPath, args: [options.scriptPath ?? fakePi, scenarioPath] },
    ...(options.helperPath === undefined ? {} : { helperPath: options.helperPath }),
    ...(options.managerOptions ?? {}),
  });
  return { dir, projectPath, db, manager };
}

// 场景文件会被每个 pi 子进程重新读取；用磁盘标记实现跨进程「只失败一次」。
function statefulFakeScript(options: {
  flagPath: string; method: string; message: string; commandLog?: string;
}): string {
  return `
    import { appendFileSync, existsSync, writeFileSync } from "node:fs";
    const flagPath = ${JSON.stringify(options.flagPath)};
    process.stdin.on("data", (chunk) => {
      ${options.commandLog === undefined ? "" : `appendFileSync(${JSON.stringify(options.commandLog)}, String(chunk));`}
      let command;
      try { command = JSON.parse(String(chunk).trim()); } catch { return; }
      if (command.type === ${JSON.stringify(options.method)} && !existsSync(flagPath)) {
        writeFileSync(flagPath, "1");
        process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: false, error: ${JSON.stringify(options.message)} }) + "\\n");
      }
    });
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `;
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
    expect(first.revision).toBeLessThanOrEqual(second.revision);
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
    expect(openArgs.slice(0, 7)).toEqual([
      "--mode", "rpc", "--session", join(dir, "s.jsonl"), "-e", helperExtensionPath(), "--approve",
    ]);
    // 空闲会话改名临时启动的进程同样要带项目信任参数。
    await manager.closeSession(session.id);
    await manager.rename(session.id, "改名");
    const afterRename = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const renameArgs = afterRename.filter((args) => args.includes("--session")).at(-1)!.slice(1);
    expect(renameArgs.slice(0, 7)).toEqual([
      "--mode", "rpc", "--session", join(dir, "s.jsonl"), "-e", helperExtensionPath(), "--approve",
    ]);
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("helper 文件缺失时省略 -e，未信任项目的会话仍可对话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-nohelper-"));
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
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [recorderPath, scenarioPath] },
    helperPath: () => join(dir, "missing-helper.js"),
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "hello");
    expect(manager.canReload(session.id)).toBe(false);
    await manager.closeSession(session.id);
    const reopened = await manager.open(session.id);
    expect(reopened.sessionId).toBe(session.id);
    expect(manager.canReload(session.id)).toBe(false);
    await manager.prompt(session.id, "again");
    const calls = readFileSync(logPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const sessionCalls = calls.filter((args) => args.includes("--mode"));
    expect(sessionCalls).toHaveLength(2);
    for (const args of sessionCalls) {
      expect(args).not.toContain("-e");
      expect(args).toContain("--no-approve");
    }
  } finally {
    await manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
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
    const revisionBefore = ctx.manager.getSnapshot(session.id)!.revision;
    const renamed = await ctx.manager.rename(session.id, "新标题");
    expect(renamed).toMatchObject({ title: "新标题", titleSyncPending: false });
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ title: "新标题", titleSyncPending: false });
    // 临时进程只更新元数据，原会话视图仅因 rename 通知递增一次。
    expect(ctx.manager.getSnapshot(session.id)!.revision).toBe(revisionBefore + 1);
    const reopened = await ctx.manager.open(session.id);
    expect(reopened.state.title).toBe("新标题");
    expect(reopened.state.status).toBe("completed-read");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("shutdown 保留运行中标记，供下次启动标记上次运行被中断", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0",
    state: { sessionFile: join(tmpdir(), "m-pi-shutdown.jsonl"), leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [{ type: "agent_start" }],
      delayMs: 5000,
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "长任务");
    const started = Date.now();
    while (ctx.manager.getSnapshot(session.id)?.state.status !== "running") {
      if (Date.now() - started > 5000) throw new Error("会话未进入运行中");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await ctx.manager.shutdown();
    // 优雅退出不能把运行态抹成已完成，否则下次启动无法标记中断。
    expect(getSession(ctx.db, session.id)).toMatchObject({ running: true });
    ctx.manager.markInterruptedOnStartup();
    expect(getSession(ctx.db, session.id)).toMatchObject({
      running: false, lastError: "上次运行被中断",
    });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("markInterruptedOnStartup 清 running 并记录中断原因", async () => {  const ctx = context();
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
      events: [{ type: "extension_ui_request", id: "r1", method: "confirm", message: "继续？" }],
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

it("关闭尚未完成时 open 等待进程退出，不出现双写入者", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-race-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const logPath = join(dir, "starts.log");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [], steps: [],
  }));
  const scriptPath = join(dir, "slow-close.mjs");
  writeFileSync(scriptPath, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(logPath)}, "start " + process.argv.slice(2).join(" ") + "\\n");
    process.stdin.on("end", () => {
      appendFileSync(${JSON.stringify(logPath)}, "closing\\n");
      setTimeout(() => process.exit(0), 250);
    });
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "hello");
    const closing = manager.closeSession(session.id);
    const reopening = manager.open(session.id);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(readFileSync(logPath, "utf8")).not.toMatch(/--mode rpc --session /);
    await Promise.all([closing, reopening]);
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("closing");
    expect(log.match(/--mode rpc --session /g)).toHaveLength(1);
    expect(log.indexOf("closing")).toBeLessThan(log.indexOf("--mode rpc --session "));
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("新一轮 agent_start 清除上轮的 settled，状态重新变为运行中", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", events: [{ type: "agent_start" }, { type: "agent_settled" }] },
      { match: "prompt", events: [{ type: "agent_start" }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "第一轮");
    expect(ctx.manager.getSnapshot(session.id)!.state.status).toBe("completed-read");
    await ctx.manager.prompt(session.id, "第二轮");
    expect(ctx.manager.getSnapshot(session.id)!.state.status).toBe("running");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("并发首次 prompt 只写一条元数据", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await expect(Promise.all([
      ctx.manager.prompt(session.id, "第一条"),
      ctx.manager.prompt(session.id, "第二条"),
    ])).resolves.toEqual([undefined, undefined]);
    expect(list(ctx)).toHaveLength(1);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("open 读取历史失败后关闭进程，下次 open 可恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-openfail-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null },
    entries: [{ id: "a", type: "message", role: "user", message: { content: "历史" } }], steps: [],
  }));
  const scriptPath = join(dir, "fail-once.mjs");
  writeFileSync(scriptPath, statefulFakeScript({
    flagPath: join(dir, "flag"), method: "get_entries", message: "读取失败",
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(db, {
    id: "restore", sessionFile: "/tmp/fake.jsonl", projectPath,
    title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
  });
  try {
    await expect(manager.open("restore")).rejects.toThrow("读取失败");
    const snapshot = await manager.open("restore");
    expect(snapshot.state.error).toBeNull();
    expect(snapshot.entries.map((entry) => entry.text)).toContain("历史");
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("首条消息标题写回 pi，失败标记 pending，下次 open 补写", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-title-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const logPath = join(dir, "commands.log");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [], steps: [],
  }));
  const scriptPath = join(dir, "recorder.mjs");
  writeFileSync(scriptPath, statefulFakeScript({
    flagPath: join(dir, "flag"), method: "set_session_name", message: "写回失败", commandLog: logPath,
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "帮我改登录模块");
    expect(manager.listSummaries()[0]).toMatchObject({ title: "帮我改登录模块", titleSyncPending: true });
    const sent = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(sent.filter((call) => call.type === "set_session_name")).toHaveLength(1);
    expect(sent.find((call) => call.type === "set_session_name")).toMatchObject({ name: "帮我改登录模块" });

    await manager.closeSession(session.id);
    const reopened = await manager.open(session.id);
    expect(reopened.state.title).toBe("帮我改登录模块");
    expect(manager.listSummaries()[0]).toMatchObject({ titleSyncPending: false });
    expect(readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((call) => call.type === "set_session_name")).toHaveLength(2);
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("create 时 sessionFile 为空，首条 prompt 后重新读取并持久化真实路径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-file-"));
  const file = join(dir, "s.jsonl");
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: null, leafId: null }, entries: [],
    steps: [
      { match: "get_state", response: { sessionFile: null, leafId: null } },
      { match: "get_state", response: { sessionFile: file, leafId: null } },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    expect(session.sessionFile).toBeNull();
    await ctx.manager.prompt(session.id, "写测试");
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ sessionFile: file, title: "写测试" });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("sessionFile 始终为空时 prompt 明确报错且不落库", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: null, leafId: null }, entries: [], steps: [],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await expect(ctx.manager.prompt(session.id, "写测试")).rejects.toThrow(/会话文件/);
    expect(list(ctx)).toEqual([]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("非 prompt 命令返回的 handled 不生成系统行", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{ match: "get_commands", response: { commands: [], disposition: "handled" } }],
  } });
  try {
    insertSession(ctx.db, {
      id: "s1", sessionFile: "/tmp/fake.jsonl", projectPath: ctx.projectPath,
      title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
    });
    await ctx.manager.open("s1");
    expect(ctx.manager.getSnapshot("s1")!.entries.filter((entry) => entry.type === "system")).toHaveLength(0);
    await ctx.manager.prompt("s1", "hi");
    expect(ctx.manager.getSnapshot("s1")!.entries.filter((entry) => entry.type === "system")).toHaveLength(1);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("运行状态变化时在 ops 里发合并后的命令表", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "get_commands", repeat: true, response: { commands: [{ name: "m-pi:reload", source: "extension" }] } },
      { match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    const seen: any[] = [];
    ctx.manager.subscribe((event) => {
      if (event.type === "ops" && event.sessionId === session.id) seen.push(...event.ops);
    });
    await ctx.manager.prompt(session.id, "开始");
    const reloads = seen
      .filter((op) => op.op === "commands.replace")
      .flatMap((op) => op.commands)
      .filter((command: any) => command.name === "/reload");
    expect(reloads.some((command: any) => command.disabledReason?.includes("运行中"))).toBe(true);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("超过进程上限时关闭最久未用的非运行会话", async () => {
  const ctx = context({ managerOptions: { maxOpenProcesses: 2, sweepIntervalMs: 600_000 } });
  try {
    const a = await ctx.manager.create({ projectPath: ctx.projectPath });
    const b = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.create({ projectPath: ctx.projectPath });
    const closed: string[] = [];
    ctx.manager.subscribe((event) => {
      if (event.type === "process-closed") closed.push(event.sessionId);
    });

    await ctx.manager.sweepIdleSessions();

    expect(closed).toEqual([a.id]);
    expect(ctx.manager.getSnapshot(b.id)).not.toBeNull();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("空闲超时的会话即使未超过上限也会关闭，运行中的不关", async () => {
  const ctx = context({
    scenario: {
      version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
      steps: [{ match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] }],
    },
    managerOptions: {
      maxOpenProcesses: 10, idleCloseMs: -1, sweepIntervalMs: 600_000,
    },
  });
  try {
    const running = await ctx.manager.create({ projectPath: ctx.projectPath });
    const idle = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(running.id, "运行");
    expect(ctx.manager.getSnapshot(running.id)!.state.status).toBe("running");
    const closed: string[] = [];
    ctx.manager.subscribe((event) => {
      if (event.type === "process-closed") closed.push(event.sessionId);
    });

    await ctx.manager.sweepIdleSessions();

    expect(closed).toContain(idle.id);
    expect(closed).not.toContain(running.id);
  } finally {
    await ctx.manager.shutdown();
  }
});

function backgroundContext(
  managerOptions: Record<string, unknown> = {},
  livenessIntervalMs = 0,
  configOptions: Record<string, unknown> = {},
) {
  const fixtureDir = mkdtempSync(join(tmpdir(), "m-pi-liveness-"));
  const livenessFile = join(fixtureDir, "state.json");
  const livenessCallsFile = join(fixtureDir, "calls.log");
  const ctx = context({
    scenario: { livenessFile, livenessCallsFile, livenessIntervalMs, state: { sessionFile: join(fixtureDir, "s.jsonl") } },
    managerOptions: { sweepIntervalMs: 0, ...managerOptions },
    configOptions,
  });
  return {
    ...ctx,
    setWork: (state: Record<string, unknown>) => writeFileSync(livenessFile, JSON.stringify(state)),
    probed: () => readFileSync(livenessCallsFile, "utf8"),
    async cleanup() {
      await ctx.manager.shutdown();
      ctx.db.close();
      rmSync(ctx.dir, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
    },
  };
}

it("名单随 state.patch 推送，进程退出后清空", async () => {
  const ctx = backgroundContext({}, 50);
  const patches: Partial<SessionState>[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => {
    if (event.type !== "ops") return;
    for (const op of event.ops) {
      if (op.op === "state.patch") patches.push(op.state);
    }
  });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    const agents = [{ id: "a1", agent: "explorer" }, { id: "a2", agent: "reviewer" }];
    ctx.setWork({ [id]: { status: "idle", agents } });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual(agents));
    expect(patches.at(-1)?.subagents).toEqual(agents);

    ctx.setWork({ [id]: { status: "idle", agents: [] } });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual([]));
    expect(patches.at(-1)?.subagents).toEqual([]);

    // 持久化会话，并让进程在名单非空时退出，验证关闭本身可以清空名单。
    await ctx.manager.prompt(id, "保留会话");
    ctx.setWork({ [id]: { status: "idle", agents } });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual(agents));
    await ctx.manager.closeSession(id);
    expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual([]);
    expect(patches.at(-1)?.subagents).toEqual([]);

    ctx.setWork({});
    expect((await ctx.manager.open(id)).state.subagents).toEqual([]);
  } finally {
    unsubscribe();
    await ctx.cleanup();
  }
});

it("protectBackgroundWork 开启时仍看到子代理名单", async () => {
  const ctx = backgroundContext({}, 50, { protectBackgroundWork: true });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    ctx.setWork({ [id]: { status: "idle", agents: [{ id: "a1", agent: "explorer" }] } });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toHaveLength(1));
  } finally {
    await ctx.cleanup();
  }
});

it("延迟保活探针回复不回退定时帧已更新的子代理名单", async () => {
  const ctx = backgroundContext({ maxOpenProcesses: 0 }, 50);
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    const before = [{ id: "a1", agent: "explorer" }];
    const after = [{ id: "a2", agent: "reviewer" }];
    ctx.setWork({ [id]: { status: "busy", agents: before, delay: 350 } });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual(before));

    let probeFinished = false;
    const sweep = ctx.manager.sweepIdleSessions().finally(() => { probeFinished = true; });
    try {
      await vi.waitFor(() => expect(ctx.probed()).toBe("probe\n"), { interval: 10 });
      ctx.setWork({ [id]: { status: "busy", agents: after } });
      await vi.waitFor(() => expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual(after), { interval: 10 });
      // 名单必须先由定时帧更新，而不是由延迟回复更新。
      expect(probeFinished).toBe(false);
    } finally {
      await sweep;
    }
    expect(ctx.manager.getSnapshot(id)!.state.subagents).toEqual(after);
  } finally {
    await ctx.cleanup();
  }
});

it("后台工作结束后重新累计空闲时间", async () => {
  let now = NOW;
  const ctx = backgroundContext({ now: () => now, idleCloseMs: 100 });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(id, "启动后台工作");
    ctx.setWork({ [id]: { status: "busy" } });
    now += 101;
    await ctx.manager.sweepIdleSessions();
    expect(ctx.manager.getSnapshot(id)).not.toBeNull();
    ctx.setWork({});
    now += 1_000;
    await ctx.manager.sweepIdleSessions();
    expect(ctx.manager.getSnapshot(id)).not.toBeNull();
    now += 101;
    await ctx.manager.sweepIdleSessions();
    expect(ctx.manager.getSnapshot(id)).toBeNull();
  } finally {
    await ctx.cleanup();
  }
});

it("进程超限时跳过忙碌会话，继续回收后面的空闲会话", async () => {
  const ctx = backgroundContext({ maxOpenProcesses: 1 });
  try {
    const busy = await ctx.manager.create({ projectPath: ctx.projectPath });
    ctx.setWork({ [busy.id]: { status: "busy" } });
    const idle = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.sweepIdleSessions();
    expect(ctx.manager.getSnapshot(busy.id)).not.toBeNull();
    expect(ctx.manager.getSnapshot(idle.id)).toBeNull();
  } finally {
    await ctx.cleanup();
  }
});

it.each(["missing", "invalid", "unknown"])("关闭前复核 %s 时保留进程", async (reply) => {
  const ctx = backgroundContext({ maxOpenProcesses: 0 });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    ctx.setWork({ [id]: { reply } });
    await ctx.manager.sweepIdleSessions();
    expect(ctx.manager.getSnapshot(id)).not.toBeNull();
    expect(ctx.probed()).toBe("probe\n");
  } finally {
    await ctx.cleanup();
  }
});

it("helper 无法上报回收状态时保留进程，显式关闭仍可用", async () => {
  const ctx = context({ scenario: { liveness: false }, managerOptions: { maxOpenProcesses: 0, sweepIntervalMs: 0 } });
  const log = captureLifecycleLogs();
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.sweepIdleSessions();
    expect(log.read()).toEqual([]);
    await ctx.manager.closeSession(id);
    expect(log.read()).toEqual([
      expect.objectContaining({ event: "pi.close_requested", reason: "session_close" }),
      expect.objectContaining({ event: "pi.exited", reason: "session_close" }),
    ]);
  } finally {
    log.restore();
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("关闭前复核期间收到新消息时取消回收", async () => {
  const ctx = backgroundContext({ maxOpenProcesses: 0 });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    ctx.setWork({ [id]: { delay: 200 } });
    const sweep = ctx.manager.sweepIdleSessions();
    try {
      await vi.waitFor(() => expect(ctx.probed()).toBe("probe\n"));
      await ctx.manager.prompt(id, "复核期间的新消息");
    } finally {
      await sweep;
    }
    expect(ctx.manager.getSnapshot(id)?.entries.some((entry) => entry.text === "复核期间的新消息")).toBe(true);
  } finally {
    await ctx.cleanup();
  }
});

function delayedExitContext(managerOptions: Record<string, unknown> = {}, configOptions: Record<string, unknown> = {}) {
  const scriptDir = mkdtempSync(join(tmpdir(), "m-pi-exit-fixture-"));
  const log = join(scriptDir, "lifecycle");
  const release = join(scriptDir, "release");
  const scriptPath = join(scriptDir, "pi.mjs");
  writeFileSync(scriptPath, `
    import { appendFileSync, existsSync } from "node:fs";
    const log = ${JSON.stringify(log)};
    const release = ${JSON.stringify(release)};
    if (!process.argv.includes("--version")) {
      appendFileSync(log, "start\\n");
      if (process.argv.includes("--provider")) {
        process.stdin.on("data", (chunk) => {
          let command;
          try { command = JSON.parse(String(chunk)); } catch { return; }
          if (command.type === "get_state") process.stdout.write(JSON.stringify({
            id: command.id, type: "response", command: command.type, success: false, error: "model unavailable",
          }) + "\\n");
        });
      }
      process.stdin.on("end", () => {
        appendFileSync(log, "eof\\n");
        const timer = setInterval(() => {
          if (existsSync(release)) { clearInterval(timer); process.exit(0); }
        }, 15);
      });
    }
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const ctx = context({ scriptPath, configOptions, managerOptions: { sweepIntervalMs: 0, ...managerOptions } });
  return {
    ...ctx,
    log: () => readFileSync(log, "utf8"),
    release: () => writeFileSync(release, ""),
    async cleanup() {
      writeFileSync(release, "");
      await ctx.manager.shutdown();
      ctx.db.close();
      rmSync(ctx.dir, { recursive: true, force: true });
      rmSync(scriptDir, { recursive: true, force: true });
    },
  };
}

it("回收后并发重开共享管理器登记的新进程", async () => {
  const ctx = delayedExitContext({ idleCloseMs: -1 });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(id, "保留会话");
    const closed: string[] = [];
    ctx.manager.subscribe((event) => { if (event.type === "process-closed") closed.push(event.sessionId); });
    const sweep = ctx.manager.sweepIdleSessions();
    await vi.waitFor(() => expect(ctx.log()).toBe("start\neof\n"));
    const first = ctx.manager.open(id);
    const second = ctx.manager.open(id);
    expect(closed).toEqual([]);
    ctx.release();
    await Promise.all([sweep, first, second]);
    await ctx.manager.open(id);
    expect(ctx.log().match(/start/g)).toHaveLength(2);
    expect(closed).toEqual([id]);
  } finally {
    await ctx.cleanup();
  }
});

it("冷会话改名关闭期间重开等待同一写入者退出", async () => {
  const ctx = delayedExitContext();
  try {
    const at = new Date(NOW).toISOString();
    insertSession(ctx.db, { id: "cold", sessionFile: join(ctx.dir, "cold.jsonl"), projectPath: ctx.projectPath,
      title: "原名", createdAt: at, lastActivityAt: at, running: false });
    const renaming = ctx.manager.rename("cold", "新标题");
    await vi.waitFor(() => expect(ctx.log()).toBe("start\neof\n"));
    let reopened = false;
    const opening = ctx.manager.open("cold").then((value) => { reopened = true; return value; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(reopened).toBe(false);
      expect(ctx.log()).toBe("start\neof\n");
    } finally {
      ctx.release();
      await Promise.all([renaming, opening]);
    }
    expect(ctx.log().match(/start/g)).toHaveLength(2);
    expect(ctx.manager.getSnapshot("cold")?.state.title).toBe("新标题");
  } finally {
    await ctx.cleanup();
  }
});

it("关闭等待超时后保留进程所有权直到收到真实退出事件", async () => {
  const ctx = delayedExitContext({ idleCloseMs: -1 });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(id, "保留会话");
    const closed: string[] = [];
    ctx.manager.subscribe((event) => { if (event.type === "process-closed") closed.push(event.sessionId); });
    vi.useFakeTimers();
    const sweep = ctx.manager.sweepIdleSessions();
    const outcome = sweep.catch((error: unknown) => error);
    // 先等真实 fd 3 的空闲回复和 EOF，再推进虚拟退出时钟。
    await vi.waitFor(() => expect(ctx.log()).toBe("start\neof\n"), { interval: 10, timeout: 400 });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await outcome).toMatchObject({ name: "PiExitTimeoutError" });
    const opening = ctx.manager.open(id);
    const reopenOutcome = opening.catch((error: unknown) => error);
    expect(await reopenOutcome).toMatchObject({ name: "PiExitTimeoutError" });
    expect(ctx.log().match(/start/g)).toHaveLength(1);
    expect(closed).toEqual([]);
    vi.useRealTimers();
    ctx.release();
    await vi.waitFor(() => expect(closed).toEqual([id]));
    await ctx.manager.open(id);
    expect(ctx.log().match(/start/g)).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    kill.mockRestore();
    await ctx.cleanup();
  }
});

it("默认模型失败且旧进程未退出时不启动回退进程", async () => {
  const ctx = delayedExitContext({}, { newSessionDefaults: { provider: "missing", modelId: "missing" } });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    const outcome = ctx.manager.create({ projectPath: ctx.projectPath }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(ctx.log()).toBe("start\neof\n"));
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(expect.any(Number), "SIGTERM"), { timeout: 6500 });
    // 第二个等待已经开始，最后一轮切至假时钟。
    vi.useFakeTimers();
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(expect.any(Number), "SIGKILL"), { timeout: 6500 });
    await vi.advanceTimersByTimeAsync(6000);
    expect(await outcome).toMatchObject({ name: "PiExitTimeoutError" });
    expect(ctx.log()).toBe("start\neof\n");
  } finally {
    vi.useRealTimers();
    kill.mockRestore();
    await ctx.cleanup();
  }
}, 16_000);

it.each(["session", "project"] as const)("删除 %s 期间阻止重开，直到清除元数据", async (kind) => {
  const ctx = delayedExitContext();
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(id, "持久会话");
    const removing = kind === "session" ? ctx.manager.removeSession(id) : ctx.manager.removeProject(ctx.projectPath);
    try {
      await vi.waitFor(() => expect(ctx.log()).toBe("start\neof\n"));
      expect(getSession(ctx.db, id)).not.toBeNull();
      await expect(ctx.manager.open(id)).rejects.toThrow("正在关闭");
    } finally {
      ctx.release();
      await expect(removing).resolves.toBe(true);
    }
    expect(getSession(ctx.db, id)).toBeNull();
    await expect(ctx.manager.open(id)).rejects.toThrow("会话不存在");
    expect(ctx.log().match(/start/g)).toHaveLength(1);
  } finally {
    await ctx.cleanup();
  }
});

it.each(["idle", "capacity", "both"] as const)("后台保活跳过 %s 回收，显式关闭仍可用", async (trigger) => {
  let now = NOW;
  const ctx = delayedExitContext({ now: () => now, maxOpenProcesses: 1 }, { protectBackgroundWork: true });
  const lifecycle = captureLifecycleLogs();
  try {
    const first = await ctx.manager.create({ projectPath: ctx.projectPath });
    if (trigger !== "capacity") now += 30 * 60_000 + 1;
    const second = trigger !== "idle" ? await ctx.manager.create({ projectPath: ctx.projectPath }) : undefined;
    const closed: string[] = [];
    ctx.manager.subscribe((event) => { if (event.type === "process-closed") closed.push(event.sessionId); });
    ctx.release();
    await ctx.manager.sweepIdleSessions();
    expect(ctx.log()).not.toContain("eof");
    expect(closed).toEqual([]);
    expect(lifecycle.read()).toEqual([]);
    await ctx.manager.closeSession(first.id);
    if (second) await ctx.manager.shutdown();
    expect(lifecycle.read().map(({ reason }) => reason)).toEqual(second
      ? ["session_close", "session_close", "service_shutdown", "service_shutdown"]
      : ["session_close", "session_close"]);
  } finally {
    await ctx.cleanup();
    lifecycle.restore();
  }
});

function seedColdSession(ctx: ReturnType<typeof context>, id = "cold") {
  const at = new Date(NOW).toISOString();
  insertSession(ctx.db, { id, sessionFile: join(ctx.dir, `${id}.jsonl`), projectPath: ctx.projectPath,
    title: "原名", createdAt: at, lastActivityAt: at, running: false });
}

it.each(["shutdown-open", "delete-rename", "stop-open"] as const)("关闭动作 %s 阻止等待版本检查的操作启动 Pi", async (mode) => {
  const scratch = mkdtempSync(join(tmpdir(), "m-pi-version-gate-"));
  const scriptPath = join(scratch, "pi.mjs");
  const events = join(scratch, "events");
  const release = join(scratch, "release");
  writeFileSync(scriptPath, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    const events = ${JSON.stringify(events)};
    if (process.argv.includes('--version')) {
      appendFileSync(events, 'version\\n');
      while (!existsSync(${JSON.stringify(release)})) await setTimeout(10);
    } else appendFileSync(events, 'spawn\\n');
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const ctx = context({ scriptPath, managerOptions: { sweepIntervalMs: 0 } });
  try {
    seedColdSession(ctx);
    const opening = (mode === "delete-rename" ? ctx.manager.rename("cold", "新名") : ctx.manager.open("cold"))
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(readFileSync(events, "utf8")).toBe("version\n"));
    const closing = mode === "shutdown-open" ? ctx.manager.shutdown()
      : mode === "delete-rename" ? ctx.manager.removeSession("cold") : ctx.manager.abort("cold");
    writeFileSync(release, "");
    await closing;
    expect(readFileSync(events, "utf8")).toBe("version\n");
    expect(await opening).toBeInstanceOf(Error);
  } finally {
    writeFileSync(release, "");
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("启动中的首个 RPC 被停止后不启动默认模型回退", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "m-pi-stop-startup-"));
  const scriptPath = join(scratch, "pi.mjs");
  const launches = join(scratch, "launches.jsonl");
  writeFileSync(scriptPath, `
    import { appendFileSync } from 'node:fs';
    const idAt = process.argv.indexOf('--session-id');
    if (idAt !== -1) appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv[idAt + 1]) + '\\n');
    if (process.argv.includes('--provider')) {
      let pending = '';
      process.stdin.setEncoding('utf8').on('data', bytes => {
        pending += bytes;
        const lines = pending.split('\\n');
        pending = lines.pop();
        for (const line of lines) {
          const command = JSON.parse(line);
          if (command.type === 'abort') process.stdout.write(JSON.stringify({ id:command.id, type:'response', command:'abort', success:true }) + '\\n');
        }
      });
    } else await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const ctx = context({ scriptPath, managerOptions: { sweepIntervalMs: 0 } });
  try {
    const outcome = ctx.manager.create({ projectPath: ctx.projectPath, defaults: { provider: "probe", modelId: "test" } })
      .catch((error: unknown) => error);
    const ids = () => readFileSync(launches, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    await vi.waitFor(() => expect(ids()).toHaveLength(1));
    await ctx.manager.abort(ids()[0]!);
    expect(await outcome).toBeInstanceOf(Error);
    expect(ids()).toHaveLength(1);
  } finally {
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("容量回收重叠时只关闭一个超额进程", async () => {
  const ctx = delayedExitContext({ maxOpenProcesses: 1 });
  const closed: string[] = [];
  ctx.manager.subscribe((event) => { if (event.type === "process-closed") closed.push(event.sessionId); });
  try {
    const first = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.create({ projectPath: ctx.projectPath });
    const sweep = ctx.manager.sweepIdleSessions();
    await vi.waitFor(() => expect(ctx.log()).toBe("start\nstart\neof\n"));
    const overlapping = ctx.manager.sweepIdleSessions();
    ctx.release();
    await Promise.all([sweep, overlapping]);
    expect(closed).toEqual([first.id]);
  } finally {
    await ctx.cleanup();
  }
});

it("关停部分失败时已退出的会话在重启后仍标记中断", async () => {
  const ctx = delayedExitContext();
  const lifecycle = captureLifecycleLogs();
  const realKill = process.kill.bind(process);
  let blockedPid = 0;
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
    pid === -blockedPid ? true : realKill(pid, signal),
  );
  try {
    const running = await ctx.manager.create({ projectPath: ctx.projectPath });
    const blocked = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(running.id, "运行中");
    updateSession(ctx.db, running.id, { running: true });
    vi.useFakeTimers();
    const closing = ctx.manager.shutdown().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const logs = lifecycle.read();
    blockedPid = logs.find((entry) => entry.sessionId === blocked.id).pid;
    const runningPid = logs.find((entry) => entry.sessionId === running.id).pid;
    realKill(runningPid, "SIGKILL");
    await vi.waitFor(() => expect(lifecycle.read().some((entry) => entry.event === "pi.exited" && entry.pid === runningPid)).toBe(true));
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await closing).toMatchObject({ name: "PiExitTimeoutError" });
    const restartedDb = openDatabase(join(ctx.dir, "m.db"));
    try {
      createSessionManager({ config: {} as never, db: restartedDb, now: () => NOW, sweepIntervalMs: 0 }).markInterruptedOnStartup();
      expect(getSession(restartedDb, running.id)).toMatchObject({ running: false, lastError: "上次运行被中断" });
    } finally {
      restartedDb.close();
    }
  } finally {
    vi.useRealTimers();
    kill.mockRestore();
    await ctx.cleanup();
    lifecycle.restore();
  }
});

function captureLifecycleLogs() {
  const logger = vi.spyOn(console, "info").mockImplementation(() => {});
  return {
    read: () => logger.mock.calls.flatMap(([message]) =>
      typeof message === "string" && message.startsWith('{"event":"pi.') ? [JSON.parse(message)] : [],
    ),
    restore: () => logger.mockRestore(),
  };
}

it("空闲回收超过阈值后记录请求和同一 Pi 进程的退出", async () => {
  let now = NOW;
  const timeout = 30 * 60_000;
  const ctx = context({ managerOptions: { now: () => now, sweepIntervalMs: 0, maxOpenProcesses: 1 } });
  const log = captureLifecycleLogs();
  try {
    const expired = await ctx.manager.create({ projectPath: ctx.projectPath });
    now += timeout;
    await ctx.manager.sweepIdleSessions();
    expect(log.read()).toEqual([]);
    now++;
    const active = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.sweepIdleSessions();
    const pid = log.read()[0]?.pid;
    expect(pid).toEqual(expect.any(Number));
    expect(log.read()).toEqual([
      {
        event: "pi.close_requested", sessionId: expired.id, pid, reason: "idle_timeout",
        idleMs: timeout + 1, idleCloseMs: timeout, openProcessCount: 2, maxOpenProcesses: 1,
        idleExpired: true, processLimitExceeded: true,
      },
      { event: "pi.exited", sessionId: expired.id, pid, reason: "idle_timeout", code: 0, signal: null },
    ]);
    expect(ctx.manager.getSnapshot(active.id)).not.toBeNull();
  } finally {
    await ctx.manager.shutdown();
    log.restore();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("进程超限、主动关闭和无关闭请求的退出各自记录原因", async () => {
  const ctx = context({
    managerOptions: { sweepIntervalMs: 0, maxOpenProcesses: 1 },
    scenario: {
      state: { sessionFile: "/tmp/fake.jsonl", leafId: null },
      steps: [{ match: "prompt", matchMessage: "exit now", events: [{ type: "agent_start" }] }],
      exitAfterEvents: true, exitCodeAfterEvents: 7,
    },
  });
  const log = captureLifecycleLogs();
  try {
    const lru = await ctx.manager.create({ projectPath: ctx.projectPath });
    const manual = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.sweepIdleSessions();
    await ctx.manager.closeSession(manual.id);
    const spontaneous = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(spontaneous.id, "exit now").catch(() => {});
    await vi.waitFor(() => {
      expect(log.read().map(({ event, sessionId, reason, code }) => [event, sessionId, reason, code])).toEqual([
        ["pi.close_requested", lru.id, "process_limit", undefined],
        ["pi.exited", lru.id, "process_limit", 0],
        ["pi.close_requested", manual.id, "session_close", undefined],
        ["pi.exited", manual.id, "session_close", 0],
        ["pi.exited", spontaneous.id, null, 7],
      ]);
    });
  } finally {
    await ctx.manager.shutdown();
    log.restore();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("markRead 通过 manager 更新视图并发 state.patch", async () => {
  const ctx = context();
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "hi");
    const seen: any[] = [];
    ctx.manager.subscribe((event) => {
      if (event.type === "ops" && event.sessionId === session.id) seen.push(...event.ops);
    });
    ctx.manager.markRead(session.id);
    expect(seen).toContainEqual({
      op: "state.patch",
      state: expect.objectContaining({ lastReadAt: expect.any(String) }),
    });
    expect(ctx.manager.getSnapshot(session.id)?.state.lastReadAt).toBeTruthy();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("abort 时保留正在生成的半截正文", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写到一半" } },
      ],
    }, { match: "abort", events: [{ type: "agent_settled", aborted: true }] }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    await ctx.manager.abort(session.id);
    const entry = ctx.manager.getSnapshot(session.id)!.entries.find((item) => item.type === "assistant");
    expect(entry).toMatchObject({ text: "写到一半", interrupted: true });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("流式事件进入快照的 pending 条目并标记运行中", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "运行中" } },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.state.status).toBe("running");
    expect(snapshot.entries.find((entry) => entry.type === "assistant")?.text).toBe("运行中");
    expect(snapshot.entries.find((entry) => entry.type === "assistant")?.pending).toBe(true);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("message_end 立即用权威内容替换 pending 条目并结束运行态", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "临时" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "最终" }] } },
        { type: "agent_settled" },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.type === "assistant")?.text).toBe("最终");
    expect(snapshot.entries.find((entry) => entry.type === "assistant")?.pending).not.toBe(true);
    expect(snapshot.state.status).toBe("completed-read");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("provider 错误在 agent_settled 后保留，并持久化到 reopen", async () => {
  const ctx = context({ scenario: {
    version: "1.7.0",
    state: {
      sessionFile: "/tmp/fake.jsonl", leafId: null, sessionId: "s1",
      thinkingLevel: "low", isStreaming: false, isCompacting: false,
    },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_end", message: {
          role: "assistant", content: [], stopReason: "error",
          errorMessage: "auth_unavailable: Invalid API key",
        } },
        { type: "agent_settled", aborted: false },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.state.error).toBe("auth_unavailable: Invalid API key");
    expect(snapshot.entries.some(
      (entry) => entry.type === "system" && entry.text.includes("auth_unavailable"),
    )).toBe(true);
    expect(ctx.manager.listSummaries()[0]).toMatchObject({
      lastError: "auth_unavailable: Invalid API key",
    });

    await ctx.manager.closeSession(session.id);
    const reopened = await ctx.manager.open(session.id);
    expect(reopened.state.error).toBe("auth_unavailable: Invalid API key");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("真实 message_update/message_end 渲染 assistant 文本与思考，reopen 从历史恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-stream-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "s.jsonl");
  const history = [{
    id: "a1", parentId: null, type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "先想完整" },
        { type: "text", text: "最终回复" },
      ],
    },
  }];
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.7.0",
    state: {
      sessionFile, leafId: "a1", sessionId: "s1",
      thinkingLevel: "low", isStreaming: false, isCompacting: false,
    },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先想" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "最终" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "回复" } },
        { type: "message_end", message: { role: "assistant", content: history[0]!.message.content } },
        { type: "agent_settled" },
      ],
    }],
  }));
  // 第一次进程的 get_entries 返回空（新会话）；reopen 的第二次进程返回历史。
  const flag = join(dir, "history.flag");
  const scriptPath = join(dir, "history.mjs");
  writeFileSync(scriptPath, `
    import { existsSync, writeFileSync } from "node:fs";
    const flag = ${JSON.stringify(flag)};
    const history = ${JSON.stringify(history)};
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type !== "get_entries") continue;
        const entries = existsSync(flag) ? history : [];
        writeFileSync(flag, "1");
        process.stdout.write(JSON.stringify({
          id: command.id, type: "response", command: "get_entries", success: true,
          data: { entries, leafId: entries.length > 0 ? "a1" : null },
        }) + "\\n");
      }
    });
    await import(${JSON.stringify(pathToFileURL(fakePi).href)});
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "开始");
    const live = manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "assistant");
    expect(live?.text).toBe("最终回复");
    expect(live?.thinking).toBe("先想完整");

    // create 不读取历史；reopen 前让假 pi 的 get_entries 返回已落盘的 assistant 消息。
    writeFileSync(flag, "1");
    await manager.closeSession(session.id);
    const reopened = await manager.open(session.id);
    const restored = reopened.entries.find((entry) => entry.type === "assistant");
    expect(restored?.text).toBe("最终回复");
    expect(restored?.thinking).toBe("先想完整");
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("未结束的流式草稿在 16ms 批处理窗口后进入 entries", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "草稿" } },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "assistant")?.text).toBe("草稿");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.text === "草稿")).toBeDefined();
    expect(snapshot.entries.find((entry) => entry.text === "草稿")?.pending).toBe(true);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("草稿期间出现即时事件后仍会在批处理窗口内 flush", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "草稿" } },
        { type: "agent_start" },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "assistant")?.text).toBe("草稿");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.text === "草稿")).toBeDefined();
    expect(snapshot.entries.find((entry) => entry.text === "草稿")?.pending).toBe(true);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("多个扩展弹窗按到达顺序排队并可逐个回答", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{
      match: "prompt", response: { disposition: "accepted" },
      events: [
        { type: "extension_ui_request", id: "r1", method: "confirm", message: "A?" },
        { type: "extension_ui_request", id: "r2", method: "input", placeholder: "B?" },
      ],
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.pendingExtensions.map((r) => r.requestId)).toEqual(["r1", "r2"]);
    await ctx.manager.respondToExtension(session.id, "r1", true);
    expect(ctx.manager.getSnapshot(session.id)!.pendingExtensions.map((r) => r.requestId)).toEqual(["r2"]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("prompt 的 handled 响应按 RPC id 关联，忽略其他响应", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-id-"));
  const scriptPath = join(dir, "interleaved.mjs");
  writeFileSync(scriptPath, `
    import { readFileSync } from "node:fs";
    const scenario = JSON.parse(readFileSync(process.argv[2], "utf8"));
    if (process.argv.includes("--version")) {
      process.stdout.write("1.6.0\\n");
      process.exit(0);
    }
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    let pending = Buffer.alloc(0);
    process.stdin.on("data", (chunk) => {
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      for (;;) {
        const lf = pending.indexOf(0x0a);
        if (lf < 0) return;
        const line = pending.subarray(0, lf).toString("utf8");
        pending = pending.subarray(lf + 1);
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          write({ id: command.id + 100, type: "response", command: "get_commands", success: true, data: { commands: [] } });
          setTimeout(() => write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } }), 40);
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: scenario.state });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: scenario.entries, leafId: null } });
        } else if (command.type === "get_commands") {
          write({ id: command.id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
  `);
  const ctx = context({ scriptPath });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.entries
      .filter((entry) => entry.type === "system").map((entry) => entry.text))
      .toEqual(["命令已处理"]);
  } finally {
    await ctx.manager.shutdown();
  }
}, 15_000);

it("abort 结束 agent_start 的运行态并写入完成时间，不留下错误", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", events: [{ type: "agent_start" }] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.state.status).toBe("running");
    await ctx.manager.abort(session.id);
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.state.status).toMatch(/^completed-/);
    expect(snapshot.state.error).toBeNull();
    expect(snapshot.entries.some((entry) => entry.text.includes("RPC 客户端已关闭"))).toBe(false);
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ running: false, lastError: null });
    expect(typeof ctx.manager.listSummaries()[0]!.lastCompletedAt).toBe("string");
  } finally {
    await ctx.manager.shutdown();
  }
});

// 收集轮次条目发布过的 turnState，用来断言 stopping → stopped 的顺序。
function turnStatesOf(manager: ReturnType<typeof context>["manager"], sessionId: string): string[] {
  const states: string[] = [];
  manager.subscribe((event) => {
    if (event.type !== "ops" || event.sessionId !== sessionId) return;
    for (const op of event.ops) {
      if (!("entry" in op) || op.entry.type !== "turn") continue;
      states.push(op.entry.turnState ?? "");
    }
  });
  return states;
}

it("首字之前停止：轮次只经 pi 确认后从 stopping 变为 stopped", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    const states = turnStatesOf(ctx.manager, session.id);
    await ctx.manager.prompt(session.id, "开始");
    expect(states).toEqual(["running"]);
    await ctx.manager.abort(session.id);
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(states).toEqual(["running", "stopping", "stopped"]);
    expect(snapshot.entries.filter((entry) => entry.type === "turn").map((entry) => entry.turnState))
      .toEqual(["stopped"]);
    expect(snapshot.entries.some((entry) => entry.type === "assistant")).toBe(false);
    expect(snapshot.state.status).toMatch(/^completed-/);
    expect(snapshot.state.error).toBeNull();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("工具执行中停止：轮次 stopped、工具 unknown、半截正文保留", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "先检查目录" } },
        { type: "message_update", assistantMessageEvent: {
          type: "toolcall_end", contentIndex: 1,
          toolCall: { id: "call-1", name: "bash", arguments: { command: "ls" } },
        } },
        { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } },
      ] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "tool"))
      .toMatchObject({ toolPhase: "running" });
    await ctx.manager.abort(session.id);
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("stopped");
    expect(snapshot.entries.find((entry) => entry.type === "tool")?.toolPhase).toBe("unknown");
    expect(snapshot.entries.find((entry) => entry.type === "assistant"))
      .toMatchObject({ text: "先检查目录", interrupted: true });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("停止窗口内自然完成保持 completed，不覆盖成 stopped", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "检查完成" }] } },
        { type: "agent_settled", aborted: false },
      ] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    const states = turnStatesOf(ctx.manager, session.id);
    await ctx.manager.prompt(session.id, "开始");
    await ctx.manager.abort(session.id);
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(states).toEqual(["running", "stopping", "completed"]);
    const assistant = snapshot.entries.find((entry) => entry.type === "assistant");
    expect(assistant).toMatchObject({ text: "检查完成" });
    expect(assistant?.interrupted).toBeUndefined();
    expect(snapshot.state.error).toBeNull();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("进程异常退出把运行中的轮次记为 interrupted", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    exitAfterEvents: true,
    steps: [{ match: "prompt", response: { disposition: "started" }, events: [
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写一半" } },
      { type: "tool_execution_start", toolCallId: "call-9", toolName: "bash", args: { command: "sleep 1" } },
    ] }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    for (let i = 0; i < 100; i += 1) {
      if (ctx.manager.getSnapshot(session.id)?.state.error !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.state.error).toBe("pi 进程异常退出");
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("interrupted");
    expect(snapshot.entries.find((entry) => entry.type === "tool")?.toolPhase).toBe("unknown");
    expect(snapshot.entries.find((entry) => entry.type === "assistant"))
      .toMatchObject({ text: "写一半", interrupted: true });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("同一运行的重复停止请求合并为一次 abort 命令", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    await Promise.all([ctx.manager.abort(session.id), ctx.manager.abort(session.id)]);
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { method: string });
    expect(calls.filter((call) => call.method === "abort")).toHaveLength(1);
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState)
      .toBe("stopped");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("停止确认后 pi 独立启动新一轮：目标记 stopped，新轮次记 interrupted", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [
        // 停止已确认，pi 又为扩展独立启动了一轮，两个事件都发生在进程退出之前。
        { type: "agent_settled", aborted: true },
        { type: "agent_start" },
      ] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    await ctx.manager.abort(session.id);
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.filter((entry) => entry.type === "turn").map((entry) => entry.turnState))
      .toEqual(["stopped", "interrupted"]);
    expect(snapshot.state.status).toMatch(/^completed-/);
    expect(snapshot.state.error).toBeNull();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("停止确认后轮次保持 stopping，直到进程真正退出", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-stop-gate-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const gatePath = join(dir, "exit-gate");
  const sessionFile = join(dir, "s.jsonl");
  const scriptPath = join(dir, "gate.mjs");
  writeFileSync(scriptPath, `
    import { existsSync } from "node:fs";
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const gatePath = process.argv[2];
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          write({ type: "agent_start" });
          write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        } else if (command.type === "abort") {
          // 先确认中止，再等外部放行才退出。
          write({ type: "agent_settled", aborted: true });
          write({ id: command.id, type: "response", command: "abort", success: true, data: {} });
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: {
            sessionFile: ${JSON.stringify(sessionFile)}, leafId: null,
          } });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    // 进程在确认中止后仍然存活，直到测试写入 gate 文件。
    const timer = setInterval(() => {
      if (!existsSync(gatePath)) return;
      clearInterval(timer);
      process.exit(0);
    }, 5);
    process.stdin.on("end", () => {});
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, gatePath] },
  });
  try {
    const session = await manager.create({ projectPath });
    const states = turnStatesOf(manager, session.id);
    await manager.prompt(session.id, "开始");
    const aborting = manager.abort(session.id);
    // 先等 pi 确认中止：运行态结束，但进程还在等放行。
    for (let i = 0; i < 200; i += 1) {
      if (manager.getSnapshot(session.id)?.state.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(manager.getSnapshot(session.id)!.state.status).not.toBe("running");
    expect(states).toEqual(["running", "stopping"]);
    expect(manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState)
      .toBe("stopping");

    writeFileSync(gatePath, "exit");
    await aborting;
    expect(manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState)
      .toBe("stopped");
    expect(states).toEqual(["running", "stopping", "stopped"]);
  } finally {
    await manager.shutdown();
  }
}, 20_000);

it("pi 拒绝 abort 时仍完成清理，并在清理后上报错误", async () => {
  const ctx = context({
    scenario: {
      version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
      steps: [
        { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
        { match: "abort", error: "abort 不受支持" },
      ],
    },
    managerOptions: { stopSettleMs: 50 },
  });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    await expect(ctx.manager.abort(session.id)).rejects.toThrow("abort 不受支持");
    // 清理与轮次结果不依赖 abort 的回复：没有确认仍然记 interrupted。
    const snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.state.status).toMatch(/^completed-/);
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("interrupted");
    // 进程引用已释放：可以重新打开同一会话。
    await expect(ctx.manager.open(session.id)).resolves.toMatchObject({ sessionId: session.id });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("pi 用客户端关闭的文案拒绝 abort 时仍然上报错误", async () => {
  const ctx = context({
    scenario: {
      version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
      steps: [
        { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
        // pi 的 error 文案可以恰好和本地取消一样，不能因此被当成预期结果吞掉。
        { match: "abort", error: "RPC 客户端已关闭" },
      ],
    },
    managerOptions: { stopSettleMs: 50 },
  });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    await expect(ctx.manager.abort(session.id)).rejects.toThrow("RPC 客户端已关闭");
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState)
      .toBe("interrupted");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("停止确认后 pi 在后续数据块拒绝 abort 时仍然上报错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-late-reply-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "s.jsonl");
  const scriptPath = join(dir, "late-reply.mjs");
  writeFileSync(scriptPath, `
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          write({ type: "agent_start" });
          write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        } else if (command.type === "abort") {
          // 先确认中止，失败回执写在后面的数据块里。
          write({ type: "agent_settled", aborted: true });
          setTimeout(() => {
            write({ id: command.id, type: "response", command: "abort", success: false, error: "abort 不受支持" });
          }, 40);
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: {
            sessionFile: ${JSON.stringify(sessionFile)}, leafId: null,
          } });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "开始");
    await expect(manager.abort(session.id)).rejects.toThrow("abort 不受支持");
    const snapshot = manager.getSnapshot(session.id)!;
    // 回复只用于上报，轮次仍按 pi 的中止确认收束。
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("stopped");
    expect(snapshot.state.status).toMatch(/^completed-/);
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("首个 prompt 已被接受时，关闭中的会话文件回查仍会落库", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-first-prompt-accepted-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "accepted.jsonl");
  const markerPath = join(dir, "state-pending.flag");
  const scriptPath = join(dir, "accepted.mjs");
  writeFileSync(scriptPath, `
    import { writeFileSync } from "node:fs";
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const markerPath = process.argv[2];
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    let stateCalls = 0;
    let pendingStateId;
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          // prompt 在 Stop 之前就已被接受。
          write({ type: "agent_start" });
          write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        } else if (command.type === "abort") {
          write({ type: "agent_settled", aborted: true });
          write({ id: command.id, type: "response", command: "abort", success: true, data: {} });
        } else if (command.type === "get_state") {
          stateCalls += 1;
          if (stateCalls === 1) {
            // create 时还拿不到会话文件。
            write({ id: command.id, type: "response", command: "get_state", success: true, data: {
              sessionFile: null, leafId: null,
            } });
          } else {
            // 首条 prompt 已接受后的回查：回执留到 EOF 之后才写。
            pendingStateId = command.id;
            writeFileSync(markerPath, "1");
          }
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    process.stdin.on("end", () => {
      if (pendingStateId === undefined) return;
      write({ id: pendingStateId, type: "response", command: "get_state", success: true, data: {
        sessionFile: ${JSON.stringify(sessionFile)}, leafId: null,
      } });
    });
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, markerPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    expect(session.sessionFile).toBeNull();
    const prompt = manager.prompt(session.id, "长任务");
    // 等 pi 接受 prompt 之后发起的那次 get_state 真正发出去（回执还没回）。
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(markerPath)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(markerPath)).toBe(true);
    expect(manager.getSnapshot(session.id)!.state.status).toBe("running");
    await manager.abort(session.id);
    // 已接受的 prompt 要落库：会话文件回查的结果不能被关闭取消。
    await expect(prompt).resolves.toBeUndefined();
    const listed = manager.listSummaries();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: session.id, sessionFile });
    const snapshot = manager.getSnapshot(session.id)!;
    expect(snapshot.state.error).toBeNull();
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("stopped");
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("关闭中首个 prompt 的成功回执不再变成内部错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-first-prompt-close-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const scriptPath = join(dir, "first-prompt.mjs");
  writeFileSync(scriptPath, `
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    let promptId;
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          promptId = command.id;
          write({ type: "agent_start" });
        } else if (command.type === "abort") {
          write({ type: "agent_settled", aborted: true });
          write({ id: command.id, type: "response", command: "abort", success: true, data: {} });
        } else if (command.type === "get_state") {
          // 首条 prompt 之前还没有会话文件。
          write({ id: command.id, type: "response", command: "get_state", success: true, data: {
            sessionFile: null, leafId: null,
          } });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    process.stdin.on("end", () => {
      // prompt 的成功回执在 EOF 之后才写。
      if (promptId === undefined) return;
      write({ id: promptId, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    });
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    expect(session.sessionFile).toBeNull();
    const prompt = manager.prompt(session.id, "长任务");
    for (let i = 0; i < 100; i += 1) {
      if (manager.getSnapshot(session.id)?.state.status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(manager.getSnapshot(session.id)!.state.status).toBe("running");
    await manager.abort(session.id);
    // 关闭取消这次 prompt：它的成功回执不能把「客户端已关闭」变成对话错误。
    await expect(prompt).resolves.toBeUndefined();
    const snapshot = manager.getSnapshot(session.id)!;
    expect(snapshot.state.error).toBeNull();
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("stopped");
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("abort 在 stdin EOF 之后才被 pi 拒绝时仍然上报错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-eof-reply-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "s.jsonl");
  const scriptPath = join(dir, "eof-reply.mjs");
  writeFileSync(scriptPath, `
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    let abortId;
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          write({ type: "agent_start" });
          write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        } else if (command.type === "abort") {
          // 先确认中止，失败回执等 stdin EOF 之后才写。
          abortId = command.id;
          write({ type: "agent_settled", aborted: true });
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: {
            sessionFile: ${JSON.stringify(sessionFile)}, leafId: null,
          } });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    process.stdin.on("end", () => {
      if (abortId === undefined) return;
      write({ id: abortId, type: "response", command: "abort", success: false, error: "abort 不受支持" });
    });
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath] },
  });
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "开始");
    await expect(manager.abort(session.id)).rejects.toThrow("abort 不受支持");
    const snapshot = manager.getSnapshot(session.id)!;
    // 回执只用于上报：轮次仍按 pi 的中止确认收束。
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("stopped");
    expect(snapshot.state.status).toMatch(/^completed-/);
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("关闭尝试放弃后进程自行正常退出，已确认的停止仍然收束", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-stop-late-exit-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const gatePath = join(dir, "exit-gate");
  const sessionFile = join(dir, "s.jsonl");
  const scriptPath = join(dir, "gate.mjs");
  writeFileSync(scriptPath, `
    import { existsSync } from "node:fs";
    if (process.argv.includes("--version")) {
      process.stdout.write("1.7.0\\n");
      process.exit(0);
    }
    const gatePath = process.argv[2];
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    process.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\\n")) {
        if (line === "") continue;
        let command;
        try { command = JSON.parse(line); } catch { continue; }
        if (command.type === "prompt") {
          write({ type: "agent_start" });
          write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        } else if (command.type === "abort") {
          write({ type: "agent_settled", aborted: true });
          write({ id: command.id, type: "response", command: "abort", success: true, data: {} });
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: {
            sessionFile: ${JSON.stringify(sessionFile)}, leafId: null,
          } });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    // 关闭尝试期间进程仍然存活，之后由测试写入 gate 文件让它正常退出。
    const timer = setInterval(() => {
      if (!existsSync(gatePath)) return;
      clearInterval(timer);
      process.exit(0);
    }, 5);
    process.stdin.on("end", () => {});
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  let nowMs = NOW;
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => nowMs,
    launcher: { path: process.execPath, args: [scriptPath, gatePath] },
    // 关闭尝试在进程仍存活时放弃（真实环境是信号送不到）：用短宽限期覆盖。
    exitGraceMs: 20,
  });
  // 让关闭流程的 SIGTERM/SIGKILL 送不到子进程，从而真的走到「进程仍在」的分支。
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "开始");
    const abortError = await manager.abort(session.id).then(() => null, (error: unknown) => error);
    expect(abortError).toMatchObject({ message: expect.stringContaining("未能退出") });
    const turnState = (): string | undefined =>
      manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState;
    expect(turnState()).toBe("stopping");

    // 用户在进程真正退出之前已经读过这一轮。
    nowMs += 1000;
    manager.markRead(session.id);
    const readSummary = manager.listSummaries()[0]!;
    expect(readSummary.lastReadAt).not.toBeNull();

    kill.mockRestore();
    nowMs += 1000;
    writeFileSync(gatePath, "exit");
    // 进程随后正常退出（code 0）：确认过的停止仍要有终态。
    for (let i = 0; i < 200; i += 1) {
      if (turnState() === "stopped") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(turnState()).toBe("stopped");
    const snapshot = manager.getSnapshot(session.id)!;
    // 迟到的退出不能把这轮重新标成未读：完成时间仍是确认停止的时刻。
    expect(manager.listSummaries()[0]!.lastCompletedAt).toBe(readSummary.lastCompletedAt);
    expect(snapshot.state.status).toBe("completed-read");
    expect(snapshot.state.error).toBeNull();
  } finally {
    kill.mockRestore();
    await manager.shutdown();
  }
}, 40_000);

it("prompt 尚未返回时 abort 不把客户端关闭写成对话错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-abort-"));
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [], steps: [],
  }));
  const scriptPath = join(dir, "delayed-prompt.mjs");
  writeFileSync(scriptPath, `
    import { readFileSync } from "node:fs";
    const scenario = JSON.parse(readFileSync(process.argv[2], "utf8"));
    if (process.argv.includes("--version")) {
      process.stdout.write("1.6.0\\n");
      process.exit(0);
    }
    const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    let pending = Buffer.alloc(0);
    let timer;
    process.stdin.on("data", (chunk) => {
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      for (;;) {
        const lf = pending.indexOf(0x0a);
        if (lf < 0) return;
        const line = pending.subarray(0, lf).toString("utf8");
        pending = pending.subarray(lf + 1);
        const command = JSON.parse(line);
        if (command.type === "prompt") {
          write({ type: "agent_start" });
          timer = setTimeout(() => write({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "accepted" } }), 300);
        } else if (command.type === "get_state") {
          write({ id: command.id, type: "response", command: "get_state", success: true, data: scenario.state });
        } else if (command.type === "get_entries") {
          write({ id: command.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
        } else {
          write({ id: command.id, type: "response", command: command.type, success: true, data: {} });
        }
      }
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      process.exit(0);
    });
  `);
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: dir, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => NOW,
    launcher: { path: process.execPath, args: [scriptPath, scenarioPath] },
    // 这个脚本不会确认停止：用短窗口覆盖「没有确认就强制关闭」的路径。
    stopSettleMs: 50,
  });
  try {
    const session = await manager.create({ projectPath: dir });
    const prompt = manager.prompt(session.id, "长任务");
    for (let i = 0; i < 30; i += 1) {
      if (manager.getSnapshot(session.id)?.state.status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(manager.getSnapshot(session.id)!.state.status).toBe("running");
    await manager.abort(session.id);
    await expect(prompt).resolves.toBeUndefined();
    const snapshot = manager.getSnapshot(session.id)!;
    expect(snapshot.state.status).toMatch(/^completed-/);
    expect(snapshot.state.error).toBeNull();
    // 没等到 pi 的确认：只能按强制结束记「已中断」，不能显示「已停止」。
    expect(snapshot.entries.find((entry) => entry.type === "turn")?.turnState).toBe("interrupted");
  } finally {
    await manager.shutdown();
  }
}, 15_000);

it("首条 prompt 的 agent_start 立即落库为 running，重启时标记为中断", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{ match: "prompt", events: [{ type: "agent_start" }] }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ running: true, lastError: null });
    ctx.manager.markInterruptedOnStartup();
    expect(ctx.manager.listSummaries()[0]).toMatchObject({ running: false, lastError: "上次运行被中断" });
    expect(typeof ctx.manager.listSummaries()[0]!.lastCompletedAt).toBe("string");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("协议解析失败进入会话错误并写入原始行到会话日志", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [{ match: "prompt", rawLines: ["{not json"] }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "开始");
    expect(ctx.manager.getSnapshot(session.id)!.state.error).toMatch(/解析.*\{not json/);
    const log = readFileSync(join(ctx.dir, "logs", `${session.id}.log`), "utf8");
    expect(log).toContain("{not json");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("refreshCommands 复用统一命令清洗：过滤未知来源并转义描述", async () => {
  // create 会在 readState 后自动刷新一次命令表；显式 refreshCommands 再消费一次。
  const commandTable = { commands: [
    { name: "/compact", source: "builtin", description: "内置命令" },
    { name: "no-source", description: "缺少来源" },
    { name: "ship", source: "skill", description: " 第一行\r\n<b>危险</b> ", sourceInfo: {
      path: "/home/me/.pi/skills/ship/SKILL.md", tag: "skill",
    }, argumentHint: "[环境]" },
  ] };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "get_commands", response: commandTable },
      { match: "get_commands", response: commandTable },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    const commands = await ctx.manager.refreshCommands(session.id);
    expect(commands).toEqual([{
      name: "/ship", source: "skill", description: "第一行 &lt;b&gt;危险&lt;/b&gt;",
      sourceTag: "skill", argumentHint: "[环境]",
    }]);
    expect(JSON.stringify(ctx.manager.getSnapshot(session.id)!.commands)).not.toContain("/home/me");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("open 用 get_state 的 leafId 恢复 get_entries 省略 leafId 的会话", async () => {
  const entries = [
    { id: "a", parentId: null, type: "message", role: "user", message: { content: "保留" } },
    { id: "b", parentId: "a", type: "message", role: "assistant", message: { content: "当前" } },
    { id: "c", parentId: "a", type: "message", role: "assistant", message: { content: "丢弃" } },
  ];
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake-leaf.jsonl", leafId: "b" }, entries,
    steps: [{ match: "get_entries", response: { entries, leafId: null } }],
  } });
  try {
    insertSession(ctx.db, {
      id: "leaf", sessionFile: "/tmp/fake-leaf.jsonl", projectPath: ctx.projectPath,
      title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
    });
    const snapshot = await ctx.manager.open("leaf");
    expect(snapshot.entries.map((entry) => entry.text)).toEqual(["保留", "当前"]);
  } finally {
    await ctx.manager.shutdown();
  }
});

function list(ctx: ReturnType<typeof context>) {
  return ctx.db.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>;
}

it("重建先取数据再装视图：命令表延迟期间视图没换、并发 open 等它完成", async () => {
  const sessionFile = "/tmp/fake.jsonl";
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile, leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      // create 起的进程立即拿到命令表；重建时的那次要写明延迟。
      { match: "get_commands" },
      { match: "get_commands", responseDelayMs: 400 },
      {
        match: "prompt",
        response: { disposition: "started" },
        events: [
          { type: "agent_start" },
          { type: "message_start", message: { role: "assistant", content: [] } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "先读" } },
        ],
      },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(session.id, "第一问");
    await ctx.manager.abort(session.id);
    // 进程退出后的收尾补丁也要先落定，再看重建前的视图。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = ctx.manager.getSnapshot(session.id)!;
    expect(before.entries.some((entry) => entry.type === "user")).toBe(true);
    expect(before.entries.some((entry) => entry.id.startsWith("p1"))).toBe(false);

    // pi 把这一轮写进会话文件：下一次 open 会整体换条目，命令表回执延迟 400ms。
    writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify({
      version: "1.6.0", state: { sessionFile, leafId: null },
      callsFile: "calls.jsonl",
      entries: [
        { id: "p1", type: "message", message: { role: "user", content: "第一问" } },
        { id: "p2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "先读" }], stopReason: "stop" } },
      ],
      steps: [{ match: "get_commands", responseDelayMs: 400 }, { match: "abort", events: [{ type: "agent_settled", aborted: true }] }],
    }));

    const reopened = ctx.manager.open(session.id);
    // 等到重建进程发出 get_commands：此时重建还在等回执，视图必须仍是旧的。
    const callsPath = join(ctx.dir, "calls.jsonl");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const calls = readFileSync(callsPath, "utf8").trim().split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { method: string });
      const getCommands = calls.filter((call) => call.method === "get_commands").length;
      if (getCommands >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const during = ctx.manager.getSnapshot(session.id)!;
    expect(during.revision).toBe(before.revision);
    expect(during.entries).toEqual(before.entries);

    // 并发 open（重连路径）必须等重建完成，而不是直接拿半成品视图。
    const concurrent = ctx.manager.open(session.id);
    const [reopenedSnapshot, concurrentSnapshot] = await Promise.all([reopened, concurrent]);
    for (const snapshot of [reopenedSnapshot, concurrentSnapshot]) {
      expect(snapshot.revision).toBe(during.revision + 1);
      expect(snapshot.entries.map((entry) => entry.id)).toEqual(["p1", "turn-p1", "p2"]);
    }
    // 重建的提交不发布普通补丁：只有 view-rebuilt 通知。
    expect(ctx.manager.getSnapshot(session.id)!.entries.map((entry) => entry.id))
      .toEqual(["p1", "turn-p1", "p2"]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("显式重连等待 get_commands 时，发送只在重建后落地一次且仍可停止", async () => {
  const sessionFile = "/tmp/fake-reconnect-prompt.jsonl";
  const assistant = { role: "assistant", content: [{ type: "text", text: "新回复" }], stopReason: "stop" };
  const ctx = context({ scenario: {
    state: { sessionFile },
    entries: [{ id: "saved", type: "message", message: { role: "user", content: "旧历史" } }],
    steps: [
      { match: "prompt", response: { disposition: "started" }, events: [
        { type: "agent_start" }, { type: "message_end", message: assistant },
      ] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const reachedCommands = new Promise<void>((resolve) => { reached = resolve; });
  const original = RpcClient.prototype.send;
  const sent: string[] = [];
  let blockCommands = false;
  const rpc = vi.spyOn(RpcClient.prototype, "send").mockImplementation(async function (this: RpcClient, method, params) {
    sent.push(method);
    const result = await original.call(this, method, params);
    if (blockCommands && method === "get_commands") {
      reached();
      await blocked;
    }
    return result;
  });
  try {
    const initial = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.prompt(initial.id, "上一条");
    await ctx.manager.abort(initial.id);
    sent.length = 0;
    blockCommands = true;
    const opening = ctx.manager.open(initial.id);
    await reachedCommands;
    const prompting = ctx.manager.prompt(initial.id, "新问题", "reconnect");
    // prompt 锁与 ensureRunning 的快路径都只用微任务，无需等子进程或睡眠。
    await new Promise<void>((resolve) => setImmediate(resolve));
    const whileBlocked = [...sent];
    release();
    const [opened] = await Promise.all([opening, prompting]);
    expect(whileBlocked).toEqual(["get_state", "get_entries", "get_commands"]);
    expect(opened.entries.map((entry) => entry.id)).toEqual(["saved"]);
    const running = ctx.manager.getSnapshot(initial.id)!;
    const users = running.entries.filter((entry) => entry.id === "user-reconnect");
    expect(users).toHaveLength(1);
    const turnId = users[0]!.turnId;
    expect(turnId).toBeDefined();
    expect(running.entries.filter((entry) => entry.text === "新回复")).toEqual([
      expect.objectContaining({ turnId, type: "assistant" }),
    ]);
    expect(running.entries.filter((entry) => entry.id === turnId)).toEqual([
      expect.objectContaining({ turnState: "running" }),
    ]);
    await ctx.manager.abort(initial.id);
    expect(ctx.manager.getSnapshot(initial.id)!.entries.find((entry) => entry.id === turnId)?.turnState).toBe("stopped");
  } finally {
    release();
    rpc.mockRestore();
    await ctx.manager.shutdown();
  }
});

it.each([true, false])("重建合并自主运行与扩展请求，历史已含回复=%s", async (saved) => {
  const sessionFile = "/tmp/fake-reconnect-startup.jsonl";
  const message = { role: "assistant", content: [{ type: "text", text: "启动回复" }], stopReason: "stop", timestamp: 1767225601000 };
  const ctx = context({ scenario: {
    state: { sessionFile },
    callsFile: "calls.jsonl",
    entries: saved ? [{ id: "persisted", type: "message", message }] : [],
    steps: [
      { match: "get_entries", oneChunk: true, events: [
        { type: "agent_start" }, { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "启动" } },
        { type: "message_end", message }, { type: "agent_settled" },
      ] },
      { match: "get_commands", oneChunk: true, events: [
        { type: "agent_start" },
        { type: "tool_execution_start", toolCallId: "startup-tool", toolName: "bash" },
        { type: "extension_ui_request", id: "startup-confirm", method: "confirm", title: "继续？" },
      ] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  insertSession(ctx.db, {
    id: "startup", sessionFile, projectPath: ctx.projectPath,
    title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
  });
  const events: string[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => events.push(event.type));
  try {
    const opened = await ctx.manager.open("startup");
    const replies = opened.entries.filter((entry) => entry.text === "启动回复");
    expect(replies).toHaveLength(1);
    if (saved) expect(replies[0]!.id).toBe("persisted");
    const historyTurn = replies[0]!.turnId;
    const runningTurn = opened.entries.find((entry) => entry.turnState === "running");
    expect(opened.entries.find((entry) => entry.id === historyTurn)?.turnState).toBe("completed");
    expect(runningTurn).toBeDefined();
    expect(opened.entries.filter((entry) => entry.type === "turn")).toHaveLength(2);
    expect(opened.entries.find((entry) => entry.toolCallId === "startup-tool")).toMatchObject({
      turnId: runningTurn!.id, toolPhase: "running",
    });
    expect(opened.state).toMatchObject({ status: "running", needsAction: true });
    expect(opened.pendingExtensions).toEqual([expect.objectContaining({ requestId: "startup-confirm" })]);
    expect(events.filter((event) => event === "ops" || event === "view-rebuilt")).toEqual(["view-rebuilt"]);
    await ctx.manager.respondToExtension("startup", "startup-confirm", { confirmed: true });
    await ctx.manager.abort("startup");
    expect(ctx.manager.getSnapshot("startup")!.pendingExtensions).toEqual([]);
    expect(ctx.manager.getSnapshot("startup")!.entries.find((entry) => entry.id === runningTurn!.id)?.turnState).toBe("stopped");
    expect(readFileSync(join(ctx.dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))).toContainEqual({
      method: "extension_ui_response", params: { id: "startup-confirm", confirmed: true },
    });
  } finally {
    unsubscribe();
    await ctx.manager.shutdown();
  }
});

function startupReplayContext(
  history: Array<Record<string, unknown>>,
  events: Array<Record<string, unknown>>,
  subsequentSteps: Array<Record<string, unknown>> = [],
) {
  const sessionFile = "/tmp/fake-startup-replay.jsonl";
  const ctx = context({ scenario: {
    state: { sessionFile },
    steps: [{ match: "get_entries", response: { entries: history }, events, oneChunk: true }, ...subsequentSteps],
  } });
  insertSession(ctx.db, {
    id: "startup", sessionFile, projectPath: ctx.projectPath,
    title: "t", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
  });
  return ctx;
}

it.each([1767225601001, undefined, 1767225601000])("启动回放保留已完成轮次之后的同文自主回复（时间戳 %s）", async (timestamp) => {
  const old = { role: "assistant", content: "同文回复", stopReason: "stop", timestamp: 1767225601000 };
  const history = [{ id: "old", type: "message", message: old }];
  // 相同时间戳的两个历史候选使证据产生歧义。
  if (timestamp === old.timestamp) history.unshift({ id: "other", type: "message", message: old });
  const ctx = startupReplayContext(history, [
    { type: "agent_start" },
    { type: "message_end", message: { ...old, timestamp } },
    { type: "agent_settled" },
  ]);
  try {
    const opened = await ctx.manager.open("startup");
    const replies = opened.entries.filter((entry) => entry.type === "assistant");
    expect(replies.map(({ text }) => text)).toEqual(history.map(() => "同文回复").concat("同文回复"));
    expect(replies.filter(({ id }) => id === "old")).toHaveLength(1);
    expect(replies.at(-1)!.turnId).toBeDefined();
    expect(replies.at(-1)!.turnId).not.toBe("turn-old");
    expect(opened.entries.find(({ id }) => id === "turn-old")?.turnState).toBe("completed");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("启动回放保留无可归属的用户消息并记诊断", async () => {
  const ctx = startupReplayContext([], [
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "自主输入" }] } },
  ]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.entries).toEqual([expect.objectContaining({ type: "user", text: "自主输入" })]);
    expect(opened.entries[0]!.turnId).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/启动.*user.*startup/));
  } finally {
    warn.mockRestore();
    await ctx.manager.shutdown();
  }
});

it.each([
  ["error", "error"], ["aborted", "stopped"], ["stop", "completed"],
])("启动回放保留已持久化的 %s 轮次终态", async (stopReason, turnState) => {
  const message = { role: "assistant", content: "已落盘", stopReason, timestamp: 1767225601000 };
  const ctx = startupReplayContext([{ id: "saved", type: "message", message }], [
    { type: "agent_start" }, { type: "message_end", message }, { type: "agent_settled" },
  ]);
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.entries.filter(({ type }) => type === "turn")).toEqual([
      expect.objectContaining({ id: "turn-saved", turnState }),
    ]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it.each([
  ["tool_execution_start", true], ["tool_execution_update", true],
  ["tool_execution_start", false], ["agent_settled", true],
] as const)(
  "历史未知工具按启动窗口中的实际证据恢复（%s，消息回放=%s）", async (type, hasMessage) => {
    const message = {
      role: "assistant", stopReason: "toolUse", timestamp: 1767225601000,
      content: [{ type: "toolCall", id: "startup-call", name: "read", arguments: {} }],
    };
    const ctx = startupReplayContext([{ id: "saved", type: "message", message }], [
      { type: "agent_start" }, ...(hasMessage ? [{ type: "message_end", message }] : []),
      { type, toolCallId: "startup-call", toolName: "read" },
    ]);
    try {
      const opened = await ctx.manager.open("startup");
      expect(opened.entries.filter(({ toolCallId }) => toolCallId === "startup-call")).toEqual([
        expect.objectContaining({ turnId: "turn-saved", toolPhase: type === "agent_settled" ? "unknown" : "running" }),
      ]);
    } finally {
      await ctx.manager.shutdown();
    }
  },
);

it("启动消重先比完整内容，同毫秒的不同回复各保留一次", async () => {
  const history = ["第一条", "第二条"].map((content, index) => ({
    id: `saved-${index}`, type: "message", message: {
      role: "assistant", content, timestamp: 1767225601000, stopReason: index === 0 ? "toolUse" : "stop",
    },
  }));
  const ctx = startupReplayContext(history, [
    { type: "agent_start" }, ...history.map(({ message }) => ({ type: "message_end", message })),
    { type: "agent_settled" },
  ]);
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.entries.filter(({ type }) => type === "assistant").map(({ id, text }) => [id, text]))
      .toEqual(history.map(({ id, message }) => [id, message.content]));
  } finally {
    await ctx.manager.shutdown();
  }
});

it("启动消重不会用 stopReason 否决唯一落盘消息", async () => {
  const message = { role: "assistant", content: "已保存", timestamp: 1767225601000, stopReason: "error" };
  const ctx = startupReplayContext([{ id: "saved", type: "message", message }], [
    { type: "agent_start" }, { type: "message_end", message: { ...message, stopReason: "stop" } },
    { type: "agent_settled" },
  ]);
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.entries.filter(({ type }) => type === "assistant").map(({ id }) => id)).toEqual(["saved"]);
    expect(opened.entries.find(({ id }) => id === "turn-saved")?.turnState).toBe("error");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("两个启动边界认领同一轮时，已唯一匹配的消息仍各自消重", async () => {
  const history = ["继续", "结束"].map((content, index) => ({
    id: `saved-${index}`, type: "message", message: {
      role: "assistant", content, timestamp: 1767225601000 + index, stopReason: index === 0 ? "toolUse" : "stop",
    },
  }));
  const ctx = startupReplayContext(history, history.flatMap(({ message }) => [
    { type: "agent_start" }, { type: "message_end", message }, { type: "agent_settled" },
  ]));
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.entries.filter(({ type }) => type === "assistant").map(({ id }) => id)).toEqual(["saved-0", "saved-1"]);
    expect(opened.entries.filter(({ type }) => type === "assistant").map(({ turnId }) => turnId))
      .toEqual(["turn-saved-0", "turn-saved-0"]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("历史只到 toolUse 的运行跨过重建提交后可正常停止", async () => {
  const message = {
    role: "assistant", stopReason: "toolUse", timestamp: 1767225601000,
    content: [{ type: "toolCall", id: "startup-call", name: "read", arguments: {} }],
  };
  const ctx = startupReplayContext([{ id: "saved", type: "message", message }], [
    { type: "agent_start" }, { type: "message_end", message },
  ], [
    { match: "get_commands", events: [{ type: "tool_execution_start", toolCallId: "startup-call" }] },
    { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
  ]);
  try {
    const opened = await ctx.manager.open("startup");
    expect(opened.state.status).toBe("running");
    expect(opened.entries.find(({ toolCallId }) => toolCallId === "startup-call"))
      .toMatchObject({ turnId: "turn-saved", toolPhase: "running" });
    await ctx.manager.abort("startup");
    const stopped = ctx.manager.getSnapshot("startup")!;
    expect(stopped.entries.find(({ id }) => id === "turn-saved")?.turnState).toBe("stopped");
    expect(stopped.entries.find(({ toolCallId }) => toolCallId === "startup-call"))
      .toMatchObject({ turnId: "turn-saved", toolPhase: "unknown" });
    expect(opened.entries.find(({ id }) => id === "turn-saved")?.turnState).toBe("running");
  } finally {
    await ctx.manager.shutdown();
  }
});

it("没有消息证据的启动工具不能凭同 ID 认领已结束的历史轮次", async () => {
  const id = "reused";
  const ctx = startupReplayContext([
    { id: "call", type: "message", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read" }] } },
    { id: "result", type: "message", message: { role: "toolResult", toolCallId: id, details: { output: "历史" } } },
    { id: "final", type: "message", message: { role: "assistant", stopReason: "stop", content: "旧回复" } },
  ], [
    { type: "agent_start" }, { type: "tool_execution_start", toolCallId: id },
  ], [{ match: "abort", events: [
    { type: "tool_execution_end", toolCallId: id, result: { output: "本轮" } },
    { type: "agent_settled", aborted: true },
  ] }]);
  try {
    const opened = await ctx.manager.open("startup");
    const turn = opened.entries.find(({ turnState }) => turnState === "running");
    expect(turn?.id).toBeDefined();
    const active = opened.entries.find(({ toolCallId, toolPhase }) => toolCallId === id && toolPhase === "running");
    expect(active).toMatchObject({ turnId: turn!.id });
    await ctx.manager.abort("startup");
    const snapshot = ctx.manager.getSnapshot("startup")!;
    expect(snapshot.entries.filter(({ toolCallId }) => toolCallId === id)).toEqual([
      expect.objectContaining({ turnId: "turn-call", toolPhase: "finished", details: expect.objectContaining({ output: "历史" }) }),
      expect.objectContaining({ id: active!.id, turnId: turn!.id, toolPhase: "finished", details: { output: "本轮" } }),
    ]);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("打开会话后缓存 contextUsage，并随 state.patch 推送", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [{
      match: "get_session_stats", repeat: true,
      response: { contextUsage: { tokens: 1000, contextWindow: 8000, percent: 12.5 } },
    }],
  } });
  const ops: PatchOp[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => {
    if (event.type === "ops") ops.push(...event.ops);
  });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.open(session.id);
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage)
        .toEqual({ tokens: 1000, contextWindow: 8000, percent: 12.5 });
      expect(ops).toContainEqual({
        op: "state.patch",
        state: expect.objectContaining({
          contextUsage: { tokens: 1000, contextWindow: 8000, percent: 12.5 },
        }),
      });
    });
  } finally {
    unsubscribe();
    await ctx.manager.shutdown();
  }
});

it("agent_settled 后刷新 contextUsage，回包缺失时保留旧值", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", response: { contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 } } },
      { match: "get_session_stats", repeat: true, response: {} },
      { match: "prompt", response: { disposition: "started" }, events: [
        { type: "agent_start" }, { type: "agent_settled" },
      ] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  const patches: Partial<SessionState>[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => {
    if (event.type !== "ops") return;
    for (const op of event.ops) {
      if (op.op === "state.patch") patches.push(op.state);
    }
  });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.open(session.id);
    await expect.poll(() => patches.at(-1)?.contextUsage?.contextWindow).toBe(1000);
    await ctx.manager.prompt(session.id, "hi");
    await expect.poll(() => readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string })
      .filter((call) => call.method === "get_session_stats").length).toBeGreaterThanOrEqual(2);
    // 若刷新仍在飞，共享它的回包；若已结束，额外读取的空回包不会更新缓存。
    expect(await ctx.manager.getSessionStats(session.id)).toEqual({});
    const patchCount = patches.length;
    await ctx.manager.setThinkingLevel(session.id, "low");
    expect(patches[patchCount]).toMatchObject({ contextUsage: { contextWindow: 1000 }, error: null });
  } finally {
    unsubscribe();
    await ctx.manager.shutdown();
  }
});

it("compaction_end 进入上下文等待态，下一轮结束后恢复数值", async () => {
  const initialUsage = { tokens: 300, contextWindow: 1000, percent: 30 };
  const waitingUsage = { tokens: null, contextWindow: 1000, percent: null };
  const refreshedUsage = { tokens: 200, contextWindow: 1000, percent: 20 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    steps: [
      { match: "get_session_stats", response: { contextUsage: initialUsage } },
      { match: "get_session_stats", response: { contextUsage: waitingUsage } },
      { match: "get_session_stats", response: { contextUsage: refreshedUsage } },
      { match: "compact", events: [{ type: "compaction_end" }] },
      { match: "prompt", response: { disposition: "started" }, events: [
        { type: "agent_start" }, { type: "agent_settled" },
      ] },
    ],
  } });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    const usage = () => ctx.manager.getSnapshot(id)!.state.contextUsage;
    await ctx.manager.open(id);
    await vi.waitFor(() => expect(usage()).toEqual(initialUsage));

    await ctx.manager.compact(id);
    await vi.waitFor(() => expect(usage()).toEqual(waitingUsage));

    await ctx.manager.prompt(id, "hi");
    await vi.waitFor(() => expect(usage()).toEqual(refreshedUsage));
  } finally {
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it.each([
  {
    trigger: "set_model",
    steps: [{ match: "set_model", response: { model: { provider: "openai", id: "gpt-5" } } }],
    run: (manager: SessionManager, id: string) => manager.setModel(id, "openai", "gpt-5"),
  },
  {
    trigger: "reload",
    steps: [
      { match: "get_commands", repeat: true, response: { commands: [{ name: "m-pi:reload", source: "extension" }] } },
      { match: "prompt", matchMessage: "/m-pi:reload", response: { disposition: "handled" } },
    ],
    run: (manager: SessionManager, id: string) => manager.reload(id),
  },
])("$trigger 后重新请求统计并更新 contextUsage", async ({ steps, run }) => {
  const initialUsage = { tokens: 300, contextWindow: 1000, percent: 30 };
  const refreshedUsage = { tokens: 200, contextWindow: 1000, percent: 20 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", response: { contextUsage: initialUsage } },
      { match: "get_session_stats", response: { contextUsage: refreshedUsage } },
      ...steps,
    ],
  } });
  const statsCalls = () => readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
    .trim().split("\n")
    .map((line) => JSON.parse(line) as { method: string })
    .filter((call) => call.method === "get_session_stats");
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.open(id);
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(id)!.state.contextUsage).toEqual(initialUsage);
    });
    expect(statsCalls()).toHaveLength(1);

    // 不再 open 或主动拉取统计，第二次调用必须由本用例的触发点发起。
    await run(ctx.manager, id);
    await vi.waitFor(() => {
      expect(statsCalls()).toHaveLength(2);
      expect(ctx.manager.getSnapshot(id)!.state.contextUsage).toEqual(refreshedUsage);
    });
  } finally {
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("open 与 getSessionStats 共享在飞请求，保留原始回包和后台补发", async () => {
  const stats = { contextUsage: { tokens: 100, contextWindow: 1000 }, totalTokens: 250 };
  const refreshedUsage = { tokens: 200, contextWindow: 1000, percent: 20 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", responseDelayMs: 80, response: stats },
      { match: "get_session_stats", repeat: true, responseDelayMs: 80,
        response: { contextUsage: refreshedUsage } },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    const [, rawStats] = await Promise.all([
      ctx.manager.open(session.id),
      ctx.manager.getSessionStats(session.id),
      // 首次统计在飞时再次打开，触发一次后台补发。
      ctx.manager.open(session.id),
    ]);
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage).toEqual(refreshedUsage);
    });
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string });
    expect(calls.filter((call) => call.method === "get_session_stats").length).toBeLessThanOrEqual(2);
    expect(rawStats).toEqual(stats);
  } finally {
    await ctx.manager.shutdown();
  }
});

it("切换模型时补发早于切换的 /session 统计请求", async () => {
  const before = { tokens: 100, contextWindow: 1000, percent: 10 };
  const after = { tokens: 100, contextWindow: 2000, percent: 5 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", response: { contextUsage: before } },
      { match: "get_session_stats", responseDelayMs: 200, response: { contextUsage: before } },
      { match: "get_session_stats", response: { contextUsage: after } },
      { match: "set_model", response: { model: { provider: "openai", id: "gpt-5" } } },
    ],
  } });
  const pushed: NonNullable<SessionState["contextUsage"]>[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => {
    if (event.type !== "ops") return;
    for (const op of event.ops) {
      if (op.op === "state.patch" && op.state.contextUsage != null) pushed.push(op.state.contextUsage);
    }
  });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.open(id);
    await vi.waitFor(() => expect(pushed.at(-1)).toEqual(before));

    // /session 先发出独立请求，set_model 的后台刷新随后加入。
    const rawStats = ctx.manager.getSessionStats(id);
    await ctx.manager.setModel(id, "openai", "gpt-5");
    expect(await rawStats).toEqual({ contextUsage: before });
    await vi.waitFor(() => expect(pushed.at(-1)).toEqual(after));
    expect(ctx.manager.getSnapshot(id)!.state.contextUsage).toEqual(after);
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { method: string });
    expect(calls.filter(({ method }) => method === "get_session_stats")).toHaveLength(3);
    expect(calls.findLastIndex(({ method }) => method === "get_session_stats"))
      .toBeGreaterThan(calls.findIndex(({ method }) => method === "set_model"));
  } finally {
    unsubscribe();
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it.each([false, true])("共享统计请求失败时 /session 自己重试一次（重试失败：%s）", async (retryFails) => {
  const initialUsage = { tokens: 100, contextWindow: 1000, percent: 10 };
  const retryUsage = { tokens: 10, contextWindow: 100, percent: 10 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", response: { contextUsage: initialUsage } },
      { match: "get_session_stats", error: "统计暂不可用", responseDelayMs: 200 },
      { match: "set_model", response: {} },
      retryFails
        ? { match: "get_session_stats", error: "重试统计仍不可用" }
        : { match: "get_session_stats", response: { contextUsage: retryUsage } },
    ],
  } });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    const usage = () => ctx.manager.getSnapshot(id)!.state.contextUsage;
    await ctx.manager.open(id);
    await vi.waitFor(() => expect(usage()).toEqual(initialUsage));

    // setModel 返回前已发起后台刷新；延迟错误回包让 /session 加入同一请求。
    await ctx.manager.setModel(id, "relay", "m1");
    const stats = ctx.manager.getSessionStats(id);
    if (retryFails) {
      await expect(stats).rejects.toThrow("重试统计仍不可用");
    } else {
      await expect(stats).resolves.toEqual({ contextUsage: retryUsage });
    }
    expect(usage()).toEqual(initialUsage);
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { method: string });
    expect(calls.filter(({ method }) => ["get_session_stats", "set_model"].includes(method))
      .map(({ method }) => method)).toEqual([
      "get_session_stats", "set_model", "get_session_stats", "get_session_stats",
    ]);
  } finally {
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("共享统计失败时多个 /session 与后台补发只发一次重试", async () => {
  const retryStats = { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 }, totalTokens: 25 };
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", error: "统计暂不可用", responseDelayMs: 200 },
      { match: "get_session_stats", repeat: true, response: retryStats },
    ],
  } });
  try {
    const { id } = await ctx.manager.create({ projectPath: ctx.projectPath });
    await ctx.manager.open(id);
    const first = ctx.manager.getSessionStats(id);
    const second = ctx.manager.getSessionStats(id);
    // 再次打开会话，在首个后台请求完成前置脏。
    const [, firstStats, secondStats] = await Promise.all([ctx.manager.open(id), first, second]);

    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { method: string });
    const statsCalls = calls.filter(({ method }) => method === "get_session_stats");
    expect(statsCalls.length).toBeLessThanOrEqual(2);
    expect(statsCalls).toHaveLength(2);
    expect([firstStats, secondStats]).toEqual([retryStats, retryStats]);
    expect(ctx.manager.getSnapshot(id)!.state.contextUsage).toEqual(retryStats.contextUsage);
  } finally {
    await ctx.manager.shutdown();
    ctx.db.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

it("同一会话同时只允许一个统计请求在飞，重复触发只补一次", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", responseDelayMs: 60,
        response: { contextUsage: { tokens: 10, contextWindow: 1000, percent: 1 } } },
      { match: "get_session_stats", repeat: true, responseDelayMs: 60,
        response: { contextUsage: { tokens: 20, contextWindow: 2000, percent: 1 } } },
    ],
  } });
  const patches: Partial<SessionState>[] = [];
  const unsubscribe = ctx.manager.subscribe((event) => {
    if (event.type !== "ops") return;
    for (const op of event.ops) {
      if (op.op === "state.patch") patches.push(op.state);
    }
  });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    // 创建完成后，并发打开同一会话三次。
    await Promise.all([ctx.manager.open(session.id), ctx.manager.open(session.id), ctx.manager.open(session.id)]);
    await expect.poll(() => patches.at(-1)?.contextUsage?.contextWindow).toBe(2000);
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string });
    // 只验证请求数上界，避免依赖回包与补发的精确时序。
    expect(calls.filter((call) => call.method === "get_session_stats").length).toBeLessThanOrEqual(2);
    expect(ctx.manager.getSnapshot(session.id)!.state.error).toBeNull();
  } finally {
    unsubscribe();
    await ctx.manager.shutdown();
  }
});
