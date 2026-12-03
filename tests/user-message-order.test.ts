import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { ChatEntry } from "../src/shared/session.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager, type SessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

function context(scenario: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-user-order-"));
  const project = join(dir, "project");
  mkdirSync(project);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db,
    now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  return { project, manager };
}

function entriesOf(manager: SessionManager, sessionId: string): ChatEntry[] {
  return manager.getSnapshot(sessionId)!.entries;
}

function userEntries(entries: ChatEntry[]): ChatEntry[] {
  return entries.filter((entry) => entry.type === "user");
}

function turnEntries(entries: ChatEntry[]): ChatEntry[] {
  return entries.filter((entry) => entry.type === "turn");
}

/** 一次普通运行的完整事件：用户消息写入对话、工具调用、最终正文。 */
function loginRunEvents() {
  return [
    { type: "agent_start" },
    { type: "message_start", message: { role: "user", content: [{ type: "text", text: "修复登录" }] } },
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "修复登录" }] } },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 2,
      toolCall: { id: "call-login", name: "bash", arguments: { command: "npm test" } },
    } },
    { type: "message_end", message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "先查。" },
        { type: "text", text: "先跑测试。" },
        { type: "toolCall", id: "call-login", name: "bash", arguments: { command: "npm test" } },
      ],
      stopReason: "toolUse",
    } },
    { type: "tool_execution_start", toolCallId: "call-login", toolName: "bash",
      args: { command: "npm test" } },
    { type: "tool_execution_end", toolCallId: "call-login", toolName: "bash", durationMs: 10,
      isError: false,
      result: { content: [{ type: "text", text: "ok" }], details: { command: "npm test", exitCode: 0 } } },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: {
      type: "text_delta", contentIndex: 0, delta: "登录已修复。",
    } },
    { type: "message_end", message: {
      role: "assistant",
      content: [{ type: "text", text: "登录已修复。" }],
      stopReason: "stop",
    } },
    { type: "agent_settled", aborted: false },
  ];
}

/**
 * 扩展命令返回 handled 后独立启动的运行：没有用户气泡，工具失败。
 * `userText` 让这次运行写出与乐观气泡相同的用户消息（扩展命令自己发的 prompt）。
 */
function checkRunEvents(userText?: string) {
  return [
    { type: "agent_start" },
    ...(userText === undefined ? [] : [
      { type: "message_start", message: { role: "user", content: [{ type: "text", text: userText }] } },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: userText }] } },
    ]),
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 0,
      toolCall: { id: "call-check", name: "bash", arguments: { command: "npm run check" } },
    } },
    { type: "message_end", message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-check", name: "bash",
        arguments: { command: "npm run check" } }],
      stopReason: "toolUse",
    } },
    { type: "tool_execution_start", toolCallId: "call-check", toolName: "bash",
      args: { command: "npm run check" } },
    { type: "tool_execution_end", toolCallId: "call-check", toolName: "bash", durationMs: 20,
      isError: true,
      result: { content: [{ type: "text", text: "failed" }],
        details: { command: "npm run check", exitCode: 1 } } },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: {
      type: "text_delta", contentIndex: 0, delta: "全项目检查失败。",
    } },
    { type: "message_end", message: {
      role: "assistant",
      content: [{ type: "text", text: "全项目检查失败。" }],
      stopReason: "stop",
    } },
    { type: "agent_settled", aborted: false },
  ];
}

it("用户消息在 assistant 事件之前进入 ops 流", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-user-order.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "handled" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "答" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答" }] } },
      ],
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    const seen: any[] = [];
    manager.subscribe((event) => {
      if (event.type === "ops" && event.sessionId === session.id) seen.push(...event.ops);
    });
    await manager.prompt(session.id, "问", "c1");

    const userAt = seen.findIndex((op) => op.op === "entry.upsert" && op.entry.id === "user-c1");
    const beginAt = seen.findIndex((op) => op.op === "entry.begin");
    expect(userAt).toBeGreaterThanOrEqual(0);
    expect(beginAt).toBeGreaterThanOrEqual(0);
    expect(userAt).toBeLessThan(beginAt);
    expect(seen.filter((op) => op.op === "entry.upsert" && op.entry.type === "user")).toHaveLength(1);
  } finally {
    await manager.shutdown();
  }
});

it("普通运行、handled 扩展独立运行与下一次发送各自绑定轮次", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-turns.jsonl", leafId: null },
    entries: [],
    steps: [
      {
        match: "prompt", matchMessage: "修复登录",
        response: { disposition: "started" },
        events: loginRunEvents(),
      },
      {
        match: "prompt", matchMessage: "/check",
        response: { disposition: "handled" },
        events: checkRunEvents(),
      },
      {
        match: "prompt", matchMessage: "下一个问题",
        response: { disposition: "started" },
        events: [
          { type: "agent_start" },
          { type: "message_start", message: { role: "assistant", content: [] } },
          { type: "message_update", assistantMessageEvent: {
            type: "text_delta", contentIndex: 0, delta: "按计划继续。",
          } },
          { type: "message_end", message: {
            role: "assistant",
            content: [{ type: "text", text: "按计划继续。" }],
            stopReason: "stop",
          } },
          { type: "agent_settled", aborted: false },
        ],
      },
    ],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "修复登录", "c1");
    await manager.prompt(session.id, "/check", "c2");
    await manager.prompt(session.id, "下一个问题", "c3");

    const entries = entriesOf(manager, session.id);
    const bubbles = userEntries(entries);
    expect(bubbles.map((entry) => entry.text)).toEqual(["修复登录", "/check", "下一个问题"]);
    const turns = turnEntries(entries);
    expect(turns).toHaveLength(3);
    expect(turns.map((turn) => turn.turnState)).toEqual(["completed", "completed", "completed"]);

    // 普通运行以 pi 写入对话的用户消息为证据绑定到乐观气泡。
    const [loginBubble, checkBubble, nextBubble] = bubbles;
    expect(loginBubble!.turnId).toBe(turns[0]!.id);
    // handled 的扩展命令没有对应运行，乐观气泡保持无轮次。
    expect(checkBubble!.turnId).toBeUndefined();
    // 事件先于响应时，由 start 响应回填下一轮的归属。
    expect(nextBubble!.turnId).toBe(turns[2]!.id);

    const loginTool = entries.find((entry) => entry.toolCallId === "call-login")!;
    expect(loginTool.turnId).toBe(turns[0]!.id);
    expect(loginTool.details).toMatchObject({ isError: false });

    // 扩展独立运行的工具与正文只属于它自己的轮次。
    const checkTool = entries.find((entry) => entry.toolCallId === "call-check")!;
    expect(checkTool.turnId).toBe(turns[1]!.id);
    expect(checkTool.details).toMatchObject({ isError: true });
    expect(bubbles.some((entry) => entry.turnId === turns[1]!.id)).toBe(false);

    const finals = entries.filter((entry) => entry.type === "assistant" && entry.assistantEnd === "final");
    expect(finals.map((entry) => [entry.text, entry.turnId])).toEqual([
      ["登录已修复。", turns[0]!.id],
      ["全项目检查失败。", turns[1]!.id],
      ["按计划继续。", turns[2]!.id],
    ]);
    const progress = entries.find((entry) => entry.text === "先跑测试。")!;
    expect(progress).toMatchObject({ assistantEnd: "tool", turnId: turns[0]!.id });
  } finally {
    await manager.shutdown();
  }
});

it("handled 在事件之前到达时，独立运行不挂到乐观气泡", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-handled-first.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      responseFirst: true,
      response: { disposition: "handled" },
      events: checkRunEvents(),
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "/check", "c1");

    const entries = entriesOf(manager, session.id);
    const turns = turnEntries(entries);
    expect(turns).toHaveLength(1);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
    expect(entries.find((entry) => entry.toolCallId === "call-check")!.turnId).toBe(turns[0]!.id);
  } finally {
    await manager.shutdown();
  }
});

it("handled 在事件之后到达时，等待中的轮次同样保持独立", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-handled-last.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "handled" },
      events: checkRunEvents(),
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "/check", "c1");

    const entries = entriesOf(manager, session.id);
    expect(turnEntries(entries)).toHaveLength(1);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
  } finally {
    await manager.shutdown();
  }
});

it("RPC 明确拒绝时乐观气泡没有对应轮次", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-rejected.jsonl", leafId: null },
    entries: [],
    steps: [{ match: "prompt", error: "模型不可用" }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await expect(manager.prompt(session.id, "失败的问题", "c1")).rejects.toThrow("模型不可用");

    const entries = entriesOf(manager, session.id);
    expect(userEntries(entries).map((entry) => entry.text)).toEqual(["失败的问题"]);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
    expect(turnEntries(entries)).toEqual([]);
  } finally {
    await manager.shutdown();
  }
});

it("扩展写出同样文字时 handled 结果不把运行挂到气泡", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-handled-echo.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "handled" },
      events: checkRunEvents("/check"),
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "/check", "c1");

    const entries = entriesOf(manager, session.id);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
    const turns = turnEntries(entries);
    expect(turns).toHaveLength(1);
    expect(entries.find((entry) => entry.toolCallId === "call-check")!.turnId).toBe(turns[0]!.id);
  } finally {
    await manager.shutdown();
  }
});

it("响应与事件落在同一数据块时按线上顺序应用 handled", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-handled-chunk.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      responseFirst: true,
      oneChunk: true,
      response: { disposition: "handled" },
      events: checkRunEvents("/check"),
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "/check", "c1");

    const entries = entriesOf(manager, session.id);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
    expect(turnEntries(entries)).toHaveLength(1);
  } finally {
    await manager.shutdown();
  }
});

it("RPC 拒绝前已写出匹配用户消息也不回填轮次", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-rejected-echo.jsonl", leafId: null },
    entries: [],
    steps: [{ match: "prompt", error: "模型不可用", events: checkRunEvents("/check") }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await expect(manager.prompt(session.id, "/check", "c1")).rejects.toThrow("模型不可用");

    const entries = entriesOf(manager, session.id);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
    expect(turnEntries(entries)).toHaveLength(1);
  } finally {
    await manager.shutdown();
  }
});

it("响应前启动两个运行时不回填乐观气泡", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-two-starts.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [
        { type: "agent_start" },
        { type: "agent_settled", aborted: false },
        { type: "agent_start" },
        { type: "agent_settled", aborted: false },
      ],
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "两个运行", "c1");

    const entries = entriesOf(manager, session.id);
    expect(turnEntries(entries)).toHaveLength(2);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
  } finally {
    await manager.shutdown();
  }
});

it("两轮写出同样的用户文字时 started 不唯一归属", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-two-echoes.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [...checkRunEvents("检查"), ...checkRunEvents("检查")],
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "检查", "c1");

    const entries = entriesOf(manager, session.id);
    // 两条运行都写了同样的用户消息，响应无法指向其中一条。
    expect(turnEntries(entries)).toHaveLength(2);
    expect(userEntries(entries)[0]!.turnId).toBeUndefined();
  } finally {
    await manager.shutdown();
  }
});

it("运行中发送默认排队，不立即归属运行中的轮次", async () => {
  const sessionFile = join(mkdtempSync(join(tmpdir(), "m-pi-echo-gate-")), "session.jsonl");
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: sessionFile, leafId: null },
    entries: [],
    steps: [
      // A 收尾前回显同样的用户文字，B 只在 A 收尾后发出。
      {
        match: "prompt", matchMessage: "开始",
        response: { disposition: "started" },
        events: [{ type: "agent_start" }],
        releaseEvents: "prior-echo",
        delayedEvents: [
          { type: "message_end", message: { role: "user", content: [{ type: "text", text: "检查" }] } },
          { type: "agent_settled", aborted: false },
        ],
      },
      {
        match: "prompt", matchMessage: "检查",
        response: { disposition: "started" },
        events: checkRunEvents("检查"),
      },
    ],
  });
  try {
    const session = await manager.create({ projectPath: project });
    await manager.prompt(session.id, "开始", "c1");
    await manager.prompt(session.id, "检查", "c2");

    const entries = entriesOf(manager, session.id);
    const bubbles = userEntries(entries);
    const turns = turnEntries(entries);
    // A 仍在运行：第二条消息进入排队，不立即发出，也不建立新轮次。
    expect(turns).toHaveLength(1);
    expect(bubbles[1]).toMatchObject({ id: "user-c2", queued: true });
    expect(bubbles[1]?.turnId).toBeUndefined();
    writeFileSync(`${sessionFile}.prior-echo.release`, "");
    await expect.poll(() => turnEntries(entriesOf(manager, session.id))).toHaveLength(2);
    const dispatched = entriesOf(manager, session.id);
    const nextTurn = turnEntries(dispatched)[1]!;
    expect(dispatched.find((entry) => entry.id === "user-c2")?.turnId).toBe(nextTurn.id);
    expect(dispatched.find((entry) => entry.toolCallId === "call-check")?.turnId).toBe(nextTurn.id);
  } finally {
    await manager.shutdown();
  }
});
