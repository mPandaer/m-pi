import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as nextTimer } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { applyPatch, viewFromSnapshot } from "../client/src/core/store/session.js";
import type { PatchFrame } from "../src/shared/ws.js";
import { OutboundQueue } from "../src/server/ws/outbound.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { RpcClient } from "../src/server/rpc/client.js";
import * as piProcess from "../src/server/rpc/process.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function readPromptMessages(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").flatMap((line) => {
    try {
      const message = (JSON.parse(line) as { message?: unknown }).message;
      return typeof message === "string" ? [message] : [];
    } catch {
      // 读取可能正好赶上进程写到一半；忽略坏行，等下一次轮询。
      return [];
    }
  });
}

const firstTurn = {
  match: "prompt",
  matchMessage: "先跑测试",
  response: { disposition: "started" },
  abortSettles: true,
  events: [{ type: "agent_start" }],
  releaseEvents: "settle",
  delayedEvents: [{ type: "agent_settled", aborted: false }],
};
const finishPrompt = {
  match: "prompt",
  response: { disposition: "started" },
  events: [{ type: "agent_start" }, { type: "agent_settled", aborted: false }],
  repeat: true,
};

async function context(steps: object[] = [firstTurn, finishPrompt], scenario: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-queue-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "s.jsonl");
  const promptsFile = join(dir, "prompts.log");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0",
    state: { sessionFile, leafId: null },
    entries: [],
    promptsFile,
    steps,
    ...scenario,
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db,
    now: () => NOW,
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  onTestFinished(async () => {
    try {
      await manager.shutdown();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const session = await manager.create({ projectPath });
  const snapshot = () => manager.getSnapshot(session.id)!;
  const entry = (id: string) => snapshot().entries.find((item) => item.id === id);
  const release = (gate: string) => writeFileSync(`${sessionFile}.${gate}.release`, "");
  const waitForPrompt = async (count: number) => {
    await vi.waitFor(() => expect(readPromptMessages(promptsFile).length).toBeGreaterThanOrEqual(count));
  };
  const waitForDrain = async () => {
    // 让已排定的定时器进入 prompt lock，再用一个不改动队列的请求等待它释放。
    await nextTimer(0);
    await expect(manager.withdrawQueued(session.id, "missing")).rejects.toThrow("排队消息不存在");
    // 让 fake pi 处理此前写入的命令，再读 prompt 记录。
    await manager.refreshCommands(session.id);
  };
  return { db, dir, manager, sessionId: session.id, entry, snapshot, release, waitForPrompt, waitForDrain,
    promptTexts: () => readPromptMessages(promptsFile) };
}

it("运行中发送进入排队，收尾后自动发出", async () => {
  const { manager, sessionId, entry, release, waitForPrompt, promptTexts } = await context();
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "再补一个单测", "c2", { send: "auto" });
  expect(entry("user-c2")).toMatchObject({ id: "user-c2", queued: true, text: "再补一个单测" });
  release("settle");
  await waitForPrompt(2);
  expect(entry("user-c2")).toBeDefined();
  expect(entry("user-c2")?.queued).not.toBe(true);
  expect(promptTexts()).toEqual(["先跑测试", "再补一个单测"]);
});

it("撤回把文字交回并从视图移除", async () => {
  const { manager, sessionId, entry } = await context();
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "写错了", "c2", { send: "queue" });
  await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({
    text: "写错了",
    imageCount: 0,
  });
  expect(entry("user-c2")).toBeUndefined();
});

it("立即发会先停当前轮，越过队首发送所选条目，再发送原队首", async () => {
  const { manager, sessionId, snapshot, waitForPrompt, promptTexts } = await context();
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "队首", "c2", { send: "queue" });
  await manager.prompt(sessionId, "插队", "c3", { send: "queue" });
  await manager.promoteQueued(sessionId, "user-c3");
  await waitForPrompt(3);
  expect(promptTexts()).toEqual(["先跑测试", "插队", "队首"]);
  expect(snapshot().entries.filter((entry) => entry.type === "user").map((entry) => entry.id)).toEqual(["user-c3", "user-c2"]);
});

it("停止后进程被重开，排队条目仍在并随后发出", async () => {
  const { manager, sessionId, entry, waitForPrompt, promptTexts } = await context();
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "收尾后做这个", "c2", { send: "queue" });
  await manager.abort(sessionId);
  // 重开后视图来自历史（历史里没有排队条目），排队条目必须被重新发布。
  await manager.open(sessionId);
  expect(entry("user-c2")?.queued).toBe(true);
  await waitForPrompt(2);
  expect(promptTexts()).toEqual(["先跑测试", "收尾后做这个"]);
  expect(entry("user-c2")).toBeDefined();
  expect(entry("user-c2")?.queued).not.toBe(true);
});

it.each([false, true])("后续出队必须等第一条排队消息收尾（先收到 agent_start：%s）", async (startWithReply) => {
  const { manager, sessionId, entry, snapshot, release, waitForPrompt, waitForDrain, promptTexts } = await context([
    firstTurn,
    {
      match: "prompt", matchMessage: "队首", response: { disposition: "started" }, responseGate: "reply",
      eventStages: [
        { gate: "idle", events: [{ type: "notify", message: "仍在等待回复" }] },
        { gate: "start", events: [{ type: "agent_start" }] },
        { gate: "second-settle", events: [{ type: "agent_settled" }] },
      ],
    },
    finishPrompt,
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "队首", "c2");
  await manager.prompt(sessionId, "第二条", "c3");
  release("settle");
  await waitForPrompt(2);
  release("idle");
  await vi.waitFor(() => expect(snapshot().entries.some((item) => item.text === "仍在等待回复")).toBe(true));
  await nextTimer(0);
  if (startWithReply) {
    release("start");
    await vi.waitFor(() => expect(snapshot().state.status).toBe("running"));
  }
  release("reply");
  await waitForDrain();
  // 第一次屏障等回执释放锁，并用 RPC 往返等出队的 finally 完成。
  // 再等一轮定时器和锁，确保 finally 排定的补查也先于下方断言。
  await waitForDrain();
  expect(promptTexts()).toEqual(["先跑测试", "队首"]);
  expect(entry("user-c3")).toMatchObject({ queued: true });
  if (!startWithReply) {
    release("start");
    await vi.waitFor(() => expect(snapshot().state.status).toBe("running"));
  }
  release("second-settle");
  await waitForPrompt(3);
  expect(promptTexts()).toEqual(["先跑测试", "队首", "第二条"]);
});

it.each(["withdraw", "promote"])("出队拒绝后暂停，直到用户恢复（%s）", async (recovery) => {
  const { manager, sessionId, entry, snapshot, release, waitForPrompt, waitForDrain, promptTexts } = await context([
    firstTurn,
    {
      match: "prompt", matchMessage: "失败条目", error: "pi 拒绝排队消息", oneChunk: true,
      events: [{ type: "agent_settled" }],
      releaseEvents: "idle", delayedEvents: [{ type: "notify", message: "失败后的空闲事件" }],
    },
    finishPrompt,
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "失败条目", "c2");
  await manager.prompt(sessionId, "下一条", "c3");
  const onError = vi.fn();
  manager.subscribe((event) => {
    if (event.type === "ops" && event.state.error !== null) onError(event.state.error);
  });
  release("settle");
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("pi 拒绝排队消息"));
  release("idle");
  await vi.waitFor(() => expect(snapshot().entries.some((item) => item.text === "失败后的空闲事件")).toBe(true));
  await waitForDrain();
  expect(promptTexts()).toEqual(["先跑测试", "失败条目"]);
  expect(entry("user-c2")).toMatchObject({ queued: true, text: "失败条目" });
  expect(entry("user-c3")).toMatchObject({ queued: true });
  if (recovery === "withdraw") {
    await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({ text: "失败条目", imageCount: 0 });
    await waitForPrompt(3);
    expect(promptTexts()).toEqual(["先跑测试", "失败条目", "下一条"]);
    expect(entry("user-c2")).toBeUndefined();
  } else {
    await manager.promoteQueued(sessionId, "user-c3");
    await waitForPrompt(4);
    expect(promptTexts()).toEqual(["先跑测试", "失败条目", "下一条", "失败条目"]);
  }
});

it("关闭未收到回执的出队请求会还原排队气泡，重开后仍提示发送状态未知", async () => {
  const { manager, sessionId, entry, snapshot, release, waitForPrompt, waitForDrain, promptTexts } = await context([
    firstTurn,
    { match: "prompt", responseGate: "never" },
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "尚未确认", "c2", { images: [{ mimeType: "image/png", data: "AQID" }] });
  release("settle");
  await waitForPrompt(2);
  await manager.closeSession(sessionId);
  const queued = { id: "user-c2", queued: true, text: "尚未确认", images: [{ mimeType: "image/png", bytes: 3 }] };
  expect(entry("user-c2")).toMatchObject(queued);
  expect(snapshot().state.error).toBe("排队消息发送状态未知");
  const reopened = await manager.open(sessionId);
  expect(reopened.state.error).toBe("排队消息发送状态未知");
  expect(entry("user-c2")).toMatchObject(queued);
  await waitForDrain();
  expect(promptTexts()).toEqual(["先跑测试", "尚未确认"]);
  await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({ text: "尚未确认", imageCount: 1 });
  expect(snapshot().state.error).toBeNull();
});

it("pi 接受出队消息后元数据写入失败，不回滚已发送的消息", async () => {
  const { db, manager, sessionId, entry, snapshot, release, waitForPrompt, waitForDrain, promptTexts } = await context([
    firstTurn,
    { match: "prompt", response: { disposition: "handled" }, responseGate: "reply" },
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "已接受", "c2");
  db.exec(`CREATE TRIGGER fail_activity BEFORE UPDATE OF last_activity_at ON sessions
    BEGIN SELECT RAISE(FAIL, 'metadata write failed'); END;`);
  release("settle");
  await waitForPrompt(2);
  release("reply");
  await vi.waitFor(() => expect(snapshot().state.error).toBe("metadata write failed"));
  await waitForDrain();
  expect(entry("user-c2")).toBeDefined();
  expect(entry("user-c2")?.queued).not.toBe(true);
  expect(promptTexts()).toEqual(["先跑测试", "已接受"]);
  await expect(manager.withdrawQueued(sessionId, "user-c2")).rejects.toThrow("排队消息不存在");
});

it("closeSession 结束运行中轮次后重新打开进程并继续出队", async () => {
  const { manager, sessionId, entry, snapshot, waitForPrompt, promptTexts } = await context();
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "关闭后发出", "c2");
  // 子进程退出后，closePi 仍可能在排空回执。保证 exit 触发的定时器先于 finishClose 运行。
  const exited = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const drain = vi.spyOn(RpcClient.prototype, "drainPending").mockImplementationOnce(async () => {
    exited.resolve();
    await finishClose.promise;
  });
  const closing = manager.closeSession(sessionId);
  try {
    await exited.promise;
    await nextTimer(0);
  } finally {
    finishClose.resolve();
    drain.mockRestore();
    await closing;
  }
  expect(snapshot().entries.find((item) => item.type === "turn")?.turnState).toBe("interrupted");
  await waitForPrompt(2);
  expect(promptTexts()).toEqual(["先跑测试", "关闭后发出"]);
  expect(entry("user-c2")).toBeDefined();
  expect(entry("user-c2")?.queued).not.toBe(true);
});


it("普通 prompt 即使先拿锁，也不会越过已接受的队列", async () => {
  const { manager, sessionId, snapshot, release, waitForPrompt, promptTexts } = await context([
    { ...firstTurn, delayedEvents: [
      { type: "message_end", message: { role: "assistant", content: "A 的最终回复" } },
      ...firstTurn.delayedEvents,
    ] },
    { ...finishPrompt, matchMessage: "排队消息", events: [
      { type: "agent_start" },
      { type: "tool_execution_end", toolCallId: "b-tool", toolName: "read", result: { text: "B 的工具" } },
      { type: "message_end", message: { role: "assistant", content: "B 的回复" } },
      { type: "agent_settled" },
    ] },
    finishPrompt,
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "排队消息", "c2");
  const sent = Promise.withResolvers<void>();
  const unsubscribe = manager.subscribe((event) => {
    if (event.type !== "ops" || event.state.status === "running") return;
    unsubscribe();
    sent.resolve(manager.prompt(sessionId, "普通消息", "c3"));
  });
  release("settle");
  await sent.promise;
  await waitForPrompt(3);
  expect(promptTexts()).toEqual(["先跑测试", "排队消息", "普通消息"]);
  await vi.waitFor(() => {
    const entries = snapshot().entries;
    const index = (text: string) => entries.findIndex((entry) => entry.text === text);
    expect(index("A 的最终回复")).toBeGreaterThanOrEqual(0);
    expect(index("排队消息")).toBeGreaterThan(index("A 的最终回复"));
    expect(index("B 的回复")).toBeGreaterThan(index("排队消息"));
    expect(index("普通消息")).toBeGreaterThan(entries.findLastIndex((entry) => entry.text === "B 的回复"));
    expect(entries.find((entry) => entry.toolCallId === "b-tool")?.turnId).toBe(entries[index("排队消息")]?.turnId);
    expect(entries[index("排队消息")]?.turnId).toBeDefined();
  });
});

it("重开期间启动新轮时，出队必须等重放的轮次收尾", async () => {
  const { manager, sessionId, snapshot, entry, release, waitForDrain, waitForPrompt, promptTexts } = await context([
    firstTurn,
    {
      match: "get_entries", events: [{ type: "agent_start" }],
      releaseEvents: "startup-settle", delayedEvents: [{ type: "agent_settled" }],
    },
    finishPrompt,
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "排队消息", "c2");
  await manager.abort(sessionId);
  await vi.waitFor(() => expect(snapshot().state.status).toBe("running"));
  await waitForDrain();
  expect(promptTexts()).toEqual(["先跑测试"]);
  expect(entry("user-c2")).toMatchObject({ queued: true });
  release("startup-settle");
  await waitForPrompt(2);
  expect(promptTexts()).toEqual(["先跑测试", "排队消息"]);
});

it.each([false, true])("空闲时排队请求立即投影，只有 pi 接受才回执（拒绝：%s）", async (rejected) => {
  const { manager, sessionId, entry, release, waitForPrompt } = await context([{
    match: "prompt", responseGate: "reply",
    ...(rejected ? { error: "pi 拒绝了消息" } : { response: { disposition: "handled" } }),
  }]);
  const onAccepted = vi.fn();
  const result = manager.prompt(sessionId, "空闲回退", "fallback", { send: "queue", onAccepted });
  const settled = rejected ? expect(result).rejects.toThrow("pi 拒绝了消息") : expect(result).resolves.toBeUndefined();
  await waitForPrompt(1);
  const optimistic = { id: "user-fallback", type: "user", text: "空闲回退" };
  expect(entry("user-fallback")).toEqual(optimistic);
  expect(onAccepted).not.toHaveBeenCalled();
  release("reply");
  await settled;
  expect(entry("user-fallback")).toEqual(optimistic);
  expect(onAccepted).toHaveBeenCalledTimes(rejected ? 0 : 1);
});


it("队列图片出队前重新检查模型，切回视觉模型后可继续", async () => {
  const { manager, sessionId, entry, snapshot, release, waitForPrompt, promptTexts } = await context([
    firstTurn, finishPrompt,
  ], {
    mutableModelState: true,
    models: [
      { provider: "test", id: "text", input: ["text"] },
      { provider: "test", id: "vision", input: ["text", "image"] },
    ],
  });
  const images = [{ mimeType: "image/png" as const, data: "AAAA" }];
  await manager.setModel(sessionId, "test", "vision");
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "排队图片", "c2", { images });
  await manager.setModel(sessionId, "test", "text");
  release("settle");
  await vi.waitFor(() => expect(snapshot().state.error).toMatch(/模型不支持图片/));
  expect(promptTexts()).toEqual(["先跑测试"]);
  expect(entry("user-c2")?.queued).toBe(true);
  await manager.setModel(sessionId, "test", "vision");
  await manager.promoteQueued(sessionId, "user-c2");
  await waitForPrompt(2);
  expect(promptTexts()).toEqual(["先跑测试", "排队图片"]);
});

it("RPC 客户端关闭但进程存活时暂停图片出队，不再自动重试", async () => {
  const spawn = vi.spyOn(piProcess, "spawnPi");
  try {
    const { manager, sessionId, entry, snapshot, release, promptTexts } = await context();
    await manager.prompt(sessionId, "先跑测试", "c1");
    await manager.prompt(sessionId, "排队图片", "c2", { images: [{ mimeType: "image/png", data: "AQID" }] });
    expect(spawn).toHaveBeenCalledTimes(1);
    const proc = spawn.mock.results[0]!.value as piProcess.PiProcess;
    // 注入真实 stdin 错误处理路径，保留子进程，让已安排的收尾事件照常到达。
    proc.child.stdin.emit("error", new Error("测试 stdin 写入失败"));
    const send = vi.spyOn(proc.client, "send");
    release("settle");
    const checks = () => send.mock.calls.filter(([method]) => method === "get_state").length;
    await vi.waitFor(() => expect(checks()).toBeGreaterThan(0));
    // 允许下一拍的出队定时器运行，若重复排定则计数会继续上升。
    await nextTimer(30);
    expect({ reason: snapshot().state.error, checks: checks() }).toEqual({ reason: "RPC 客户端已关闭", checks: 1 });
    expect(proc.exited).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(entry("user-c2")?.queued).toBe(true);
    expect(promptTexts()).toEqual(["先跑测试"]);
    await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({ text: "排队图片", imageCount: 1 });
    expect(snapshot().state.error).toBeNull();
  } finally {
    spawn.mockRestore();
  }
});

it.each(["closeSession", "abort"] as const)("出队查模型时 %s，重开后自动发送图片", async (close) => {
  const visionState = {
    model: { id: "vision", provider: "test", input: ["text", "image"] },
  };
  const { dir, manager, sessionId, entry, snapshot, release, waitForPrompt, promptTexts } = await context([
    // 建会话和接受图片时先正常回复，只有实际出队前的第三次检查被挂起。
    { match: "get_state" },
    { match: "get_state", response: visionState },
    { match: "get_state", response: visionState, responseGate: "capability" },
    firstTurn, finishPrompt,
  ], { callsFile: "calls.jsonl" });
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "排队图片", "c2", { images: [{ mimeType: "image/png", data: "AQID" }] });
  const rebuilt = vi.fn();
  const unsubscribe = manager.subscribe((event) => {
    if (event.type === "view-rebuilt") rebuilt(event.sessionId);
  });
  try {
    release("settle");
    await vi.waitFor(() => expect(snapshot().state.status).not.toBe("running"));
    await vi.waitFor(() => {
      const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string });
      expect(calls.filter(({ method }) => method === "get_state")).toHaveLength(3);
    });
    expect(promptTexts()).toEqual(["先跑测试"]);
    expect(entry("user-c2")?.queued).toBe(true);
    await manager[close](sessionId);
    expect(snapshot().state.error).toBeNull();
    await waitForPrompt(2);
    expect(rebuilt).toHaveBeenCalledWith(sessionId);
    expect(promptTexts()).toEqual(["先跑测试", "排队图片"]);
    expect(entry("user-c2")?.queued).toBeUndefined();
  } finally {
    unsubscribe();
  }
});


it.each([
  { backpressured: false, promoted: false },
  { backpressured: true, promoted: false },
  { backpressured: false, promoted: true },
  { backpressured: true, promoted: true },
])("派发回滚后快照与补丁保持队列顺序（背压：$backpressured，定向：$promoted）", async ({ backpressured, promoted }) => {
  const firstId = promoted ? "user-c3" : "user-c2";
  const secondId = promoted ? "user-c2" : "user-c3";
  const firstText = promoted ? "C" : "B";
  const secondText = promoted ? "B" : "C";
  const { manager, sessionId, snapshot, release, waitForPrompt, promptTexts } = await context([
    firstTurn,
    { match: "prompt", matchMessage: firstText, error: "pi 拒绝出队" },
    finishPrompt,
  ]);
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "B", "c2");
  await manager.prompt(sessionId, "C", "c3");
  const view = viewFromSnapshot(snapshot());
  let buffered = backpressured ? 1024 * 1024 : 0;
  const frames: PatchFrame[] = [];
  const outbound = new OutboundQueue({
    send: (message) => { if (message.type === "patch") frames.push(message); },
    bufferedAmount: () => buffered,
    onInvalidate: vi.fn(),
  });
  outbound.noteSnapshot(sessionId, view.revision);
  const unsubscribe = manager.subscribe((event) => {
    if (event.type !== "ops" || event.sessionId !== sessionId) return;
    outbound.push(sessionId, event.ops, event.revision);
    outbound.flush();
  });
  const waiting = (entries: typeof view.entries) => entries.filter((entry) => entry.queued).map(({ id }) => id);
  try {
    // 空闲后触发定向发送，确保使用同一进程里的「仅拒绝一次」场景。
    let promotion: Promise<void> | undefined;
    const unsubscribeSettle = manager.subscribe((event) => {
      if (promoted && event.type === "ops" && event.state.status !== "running" && promotion === undefined) {
        promotion = manager.promoteQueued(sessionId, firstId);
      }
    });
    release("settle");
    try {
      await vi.waitFor(() => expect(snapshot().state.error).toBe("pi 拒绝出队"));
      await promotion;
    } finally {
      unsubscribeSettle();
    }
    expect(promptTexts()).toEqual(["先跑测试", firstText]);
    buffered = 0;
    outbound.flush();
    for (const frame of frames) expect(applyPatch(view, frame)).toBe("ok");
    expect({ patch: waiting(view.entries), snapshot: waiting(snapshot().entries) }).toEqual({
      patch: [firstId, secondId], snapshot: [firstId, secondId],
    });
    await manager.promoteQueued(sessionId, firstId);
    await waitForPrompt(4);
    expect(promptTexts()).toEqual(["先跑测试", firstText, firstText, secondText]);
  } finally {
    unsubscribe();
  }
});
