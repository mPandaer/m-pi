import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import {
  expectNoMessageOfType, listenForWs, nextMessage, nextMessageWithin, nextOfType, openWs,
} from "./helpers/ws.js";

function scenario(dir: string) {
  return {
    version: "1.6.0",
    state: { sessionFile: `${dir}/s.jsonl`, leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "好" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "你好！" }] } },
      ],
    }],
  };
}

async function setup(options: { scenario?: unknown; outboundOptions?: Record<string, unknown> } = {}) {
  const ctx = makeTestContext({
    scenario: options.scenario ?? scenario("/tmp"),
    ...(options.outboundOptions === undefined ? {} : { outboundOptions: options.outboundOptions }),
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
  await nextOfType(socket, "hello");
  return { ctx, server, socket, session, cookie };
}

/** 一台 pi 进程的场景：prompt 直接在同一个连接里继续，abort 按真实 pi 的确认收尾。 */
function streamingScenario(dir: string, entries: unknown[] = []) {
  return {
    version: "1.6.0",
    state: { sessionFile: `${dir}/s.jsonl`, leafId: null },
    entries,
    steps: [
      {
        match: "prompt",
        matchMessage: "第一问",
        response: { disposition: "accepted" },
        events: [
          { type: "agent_start" },
          { type: "message_start", message: { role: "assistant", content: [] } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "先读" } },
        ],
      },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  };
}

/** pi 已把这一轮写进会话文件：条目 ID 与实时视图的临时 ID 完全不同。 */
function recordedScenario(dir: string, callsFile?: string) {
  return {
    version: "1.6.0",
    state: { sessionFile: `${dir}/s.jsonl`, leafId: null },
    entries: [
      { id: "p1", type: "message", message: { role: "user", content: "第一问" } },
      {
        id: "p2",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "先读" }], stopReason: "stop" },
      },
    ],
    ...(callsFile === undefined ? {} : { callsFile }),
    steps: [
      {
        match: "prompt",
        matchMessage: "第二问",
        response: { disposition: "accepted" },
        events: [
          { type: "agent_start" },
          {
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: "第二答" }], stopReason: "stop" },
          },
          { type: "agent_settled" },
        ],
      },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  };
}

/** 收集轮次状态直到满足条件；每次调用只看此后的补丁。 */
async function turnStatesUntil(
  socket: import("ws").default,
  done: (states: string[]) => boolean,
): Promise<string[]> {
  const states: string[] = [];
  for (;;) {
    const message = await nextMessage(socket);
    if (message?.type !== "patch") continue;
    for (const op of message.ops) {
      if (op.entry?.type === "turn" && typeof op.entry.turnState === "string") {
        states.push(op.entry.turnState);
      }
    }
    if (done(states)) return states;
  }
}

/**
 * 依次读帧，遇到 view-rebuilt 失效就 resync，直到拿到该会话的权威快照；
 * 同时记录此前到达的补丁，用来确认重建的 revision 没有先以补丁形式发布。
 */
async function snapshotAfterRebuild(
  socket: import("ws").default,
  sessionId: string,
): Promise<{ snapshot: any; invalidations: any[]; patches: any[] }> {
  const invalidations: any[] = [];
  const patches: any[] = [];
  for (;;) {
    const message = await nextMessage(socket);
    if (message?.type === "snapshot" && message.sessionId === sessionId) {
      return { snapshot: message, invalidations, patches };
    }
    if (message?.type === "patch" && message.sessionId === sessionId) patches.push(message);
    if (message?.type === "session.invalidate" && message.sessionId === sessionId) {
      invalidations.push(message);
      socket.send(JSON.stringify({ type: "resync", sessionId }));
    }
  }
}

/** 走完「prompt 第一问 → 停止」，返回停止后的轮次状态。 */
async function stopFirstTurn(
  socket: import("ws").default,
  sessionId: string,
): Promise<void> {
  socket.send(JSON.stringify({ type: "prompt", sessionId, text: "第一问", clientMessageId: "c1" }));
  await turnStatesUntil(socket, (states) => states.includes("running"));
  socket.send(JSON.stringify({ type: "abort", sessionId }));
  expect(await turnStatesUntil(socket, (states) => states[states.length - 1] === "stopped"))
    .toEqual(["stopping", "stopped"]);
}

async function patchesUntil(
  socket: import("ws").default,
  predicate: (patch: any) => boolean,
  startRevision: number,
): Promise<{ patches: any[]; revision: number }> {
  const patches: any[] = [];
  let revision = startRevision;
  for (;;) {
    const message = await nextMessage(socket);
    if (message.type !== "patch") continue;
    expect(message.baseRevision).toBe(revision);
    revision = message.revision;
    patches.push(message);
    if (predicate(message)) return { patches, revision };
  }
}

it("hello 后订阅拿到 snapshot，prompt 后只收 revision 连续的 patch", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot).toMatchObject({
    type: "snapshot",
    protocolVersion: 3,
    sessionId: session.id,
    revision: expect.any(Number),
  });

  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi", clientMessageId: "c1" }));
  const { patches } = await patchesUntil(
    socket,
    (patch) => patch.ops.some((op: any) => op.op === "entry.finalize"),
    snapshot.revision,
  );
  const ops = patches.flatMap((patch) => patch.ops);
  const begin = ops.find((op) => op.op === "entry.begin" && op.entry.type === "assistant");
  const finalize = ops.find((op) => op.op === "entry.finalize");
  expect(finalize.entry.text).toBe("你好！");
  // 16ms 内到达的 begin/append 可能被出站队列合并成一次 finalize；两种形态都合法。
  const appended = ops.filter((op) => op.op === "entry.append").map((op) => op.text).join("");
  expect(["", "你好"]).toContain(appended);
  if (begin !== undefined) {
    expect(begin.entry).toMatchObject({ type: "assistant", pending: true });
  }

  // prompt 的收尾还会补一帧 state.patch（标题落库），等它到达再取已知 revision。
  await new Promise((resolve) => setTimeout(resolve, 50));

  // 已知 revision 一致时走 subscribed 快路径，不再发整份快照。
  const known = ctx.manager.getRevision(session.id)!;
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id, knownRevision: known }));
  const subscribed = await nextOfType(socket, "subscribed");
  expect(subscribed).toMatchObject({ sessionId: session.id, revision: known });

  await server.close();
  await ctx.close();
});

it("协议版本不一致时回 protocol-mismatch，并拒绝后续帧", async () => {
  const { ctx, server, socket } = await setup();
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 999 }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({ code: "protocol-mismatch" });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: "whatever" }));
  const again = await nextOfType(socket, "error");
  expect(again).toMatchObject({ code: "protocol-mismatch" });
  await server.close();
  await ctx.close();
});

it("高水位暂停后，链路恢复时定时器补发排队补丁", async () => {
  let buffered = 0;
  const ctx = makeTestContext({
    scenario: scenario("/tmp"),
    outboundOptions: { bufferedAmount: () => buffered },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
  await nextOfType(socket, "hello");
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");

  buffered = 2 * 1024 * 1024;
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi" }));
  await new Promise((resolve) => setTimeout(resolve, 100));

  // 没有新的 manager 事件，仅靠 16ms 重试把积压补丁发出来。
  buffered = 0;
  const patch = await nextOfType(socket, "patch");
  expect(patch.sessionId).toBe(session.id);
  await server.close();
  await ctx.close();
});

it("关闭会话时即使出站队列拥塞也通知客户端清除名单，重同步不重启进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-close-roster-"));
  const livenessFile = join(dir, "liveness.json");
  const agents = [{ id: "a1", agent: "explorer" }];
  writeFileSync(livenessFile, JSON.stringify({ "close-roster": { status: "idle", agents } }));
  let buffered = 0;
  const callsFile = join(dir, "calls.log");
  const base = recordedScenario(dir, callsFile);
  const { ctx, server, socket, session } = await setup({
    scenario: { ...base, livenessFile, state: { ...base.state, sessionId: "close-roster" } },
    outboundOptions: { bufferedAmount: () => buffered },
  });
  try {
    socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
    const before = await nextOfType(socket, "snapshot");
    expect(before.state.subagents).toEqual(agents);

    buffered = 2 * 1024 * 1024;
    socket.send(JSON.stringify({ type: "closeSession", sessionId: session.id }));
    const received = [];
    for (;;) {
      const frame = await nextMessageWithin(socket, 1_000);
      if (frame === null || frame.type === "sessionsChanged") break;
      received.push(frame);
    }
    expect(received).toContainEqual({ type: "session.invalidate", sessionId: session.id, reason: "process-closed" });
    expect(received.some((frame) => frame.type === "patch")).toBe(false);

    const callsAfterClose = readFileSync(callsFile, "utf8");
    socket.send(JSON.stringify({ type: "resync", sessionId: session.id, knownRevision: before.revision }));
    buffered = 0;
    const after = await nextOfType(socket, "snapshot");
    expect(after.state.subagents).toEqual([]);
    expect(after.entries).toEqual(before.entries);
    expect(readFileSync(callsFile, "utf8")).toBe(callsAfterClose);
  } finally {
    await server.close();
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("队列溢出时发 invalidate，resync 后重新拿到 snapshot", async () => {
  const ctx = makeTestContext({
    scenario: scenario("/tmp"),
    outboundOptions: { sessionQueueCap: 4 },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
  await nextOfType(socket, "hello");
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");

  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi" }));
  const invalid = await nextOfType(socket, "session.invalidate");
  expect(invalid).toMatchObject({ sessionId: session.id, reason: "queue-overflow" });

  socket.send(JSON.stringify({ type: "resync", sessionId: session.id }));
  const again = await nextOfType(socket, "snapshot");
  expect(again.sessionId).toBe(session.id);
  await server.close();
  await ctx.close();
});

it("停止后原连接立即继续发送：服务端重建的历史先以快照替换旧视图，后续补丁从快照续接", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  await stopFirstTurn(socket, session.id);

  // pi 把这一轮写进了会话文件；下一次 open 会整体换条目。
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第二问", clientMessageId: "c2" }));

  const { snapshot, invalidations, patches } = await snapshotAfterRebuild(socket, session.id);
  expect(invalidations.every((item) => item.reason === "view-rebuilt")).toBe(true);
  // 重建的 revision 只能由快照发布：旧条目上不能先出现同一个 revision 的补丁。
  expect(patches.filter((patch) => patch.revision >= snapshot.revision)).toEqual([]);

  // 旧视图的临时条目（user-c1 与它那一轮的 assistant/turn）被 pi 的 ID 取代；
  // 快照在 resync 时取，所以包含这次 prompt 自己的乐观条目。
  const rebuiltIds = snapshot.entries.map((entry: any) => entry.id);
  expect(rebuiltIds.slice(0, 3)).toEqual(["p1", "turn-p1", "p2"]);
  expect(rebuiltIds).not.toContain("user-c1");
  expect(snapshot.entries.find((entry: any) => entry.id === "p1")).toMatchObject({
    type: "user", text: "第一问", turnId: "turn-p1",
  });
  expect(snapshot.entries.find((entry: any) => entry.id === "turn-p1")).toMatchObject({
    type: "turn", turnState: "completed",
  });

  // 这次 prompt 的乐观气泡已经包含在快照里，不会再作为补丁补一遍。
  expect(rebuiltIds).toContain("user-c2");

  // 快照之后的增量以快照 revision 为基准逐帧续接。
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第三问", clientMessageId: "c3" }));
  let revision = snapshot.revision;
  let upserted = false;
  for (let attempt = 0; attempt < 6 && !upserted; attempt += 1) {
    const patch = await nextOfType(socket, "patch");
    expect(patch.baseRevision).toBe(revision);
    revision = patch.revision;
    upserted = patch.ops.some((op: any) => op.op === "entry.upsert" && op.entry.id === "user-c3");
  }
  expect(upserted).toBe(true);

  await server.close();
  await ctx.close();
});

it("重建遇到背压时先发失效，resync 也要等链路排空才发快照", async () => {
  const buffered = { value: 0 };
  const { ctx, server, socket, session } = await setup({
    scenario: streamingScenario("/tmp"),
    outboundOptions: { bufferedAmount: () => buffered.value },
  });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  await stopFirstTurn(socket, session.id);

  buffered.value = 2 * 1024 * 1024;
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第二问", clientMessageId: "c2" }));

  const invalid = await nextOfType(socket, "session.invalidate");
  expect(invalid).toMatchObject({ sessionId: session.id, reason: "view-rebuilt" });

  // 真实客户端收到失效后立刻 resync；链路仍然拥塞，整份快照必须等排空。
  socket.send(JSON.stringify({ type: "resync", sessionId: session.id }));
  await expectNoMessageOfType(socket, "snapshot", 150);

  // 冲掉积压后，重同步拿到的是发送当时的权威视图。
  buffered.value = 0;
  const snapshot = await nextOfType(socket, "snapshot");
  const ids = snapshot.entries.map((entry: any) => entry.id);
  // 重建的 pi 条目在队列最前，旧视图的临时条目（user-c1）已不在其中。
  expect(ids.slice(0, 3)).toEqual(["p1", "turn-p1", "p2"]);
  expect(ids).not.toContain("user-c1");

  await server.close();
  await ctx.close();
});

it("重建失效只发失效：由客户端 resync 取快照，重复的回复不再重发", async () => {
  const buffered = { value: 0 };
  const { ctx, server, socket, session } = await setup({
    scenario: streamingScenario("/tmp"),
    outboundOptions: { bufferedAmount: () => buffered.value },
  });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const before = await nextOfType(socket, "snapshot");
  await stopFirstTurn(socket, session.id);

  buffered.value = 2 * 1024 * 1024;
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第二问", clientMessageId: "c2" }));
  const invalid = await nextOfType(socket, "session.invalidate");
  expect(invalid).toMatchObject({ sessionId: session.id, reason: "view-rebuilt" });
  expect(typeof invalid.token).toBe("number");

  // 服务端不抢发快照：没有 resync 就没有快照。
  await expectNoMessageOfType(socket, "snapshot", 150);

  // 客户端 resync（带回失效编号）后链路仍拥塞：整份快照排队，排空后才发。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: invalid.token,
  }));
  await expectNoMessageOfType(socket, "snapshot", 100);
  buffered.value = 0;
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot.entries.map((entry: any) => entry.id).slice(0, 3))
    .toEqual(["p1", "turn-p1", "p2"]);

  // 同一条失效的重复回复（客户端还没应用快照）不会再补一份。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: invalid.token,
  }));
  await expectNoMessageOfType(socket, "snapshot", 150);

  await server.close();
  await ctx.close();
});

it("重建失效的回复带着当前 revision 时只回确认", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  await ctx.manager.abort(session.id);
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  await ctx.manager.open(session.id);
  const invalid = await nextOfType(socket, "session.invalidate");
  const revision = ctx.manager.getRevision(session.id)!;

  // 客户端已经持有这一份视图：只回确认，不再发整份快照。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: revision, token: invalid.token,
  }));
  const confirmed = await nextOfType(socket, "subscribed");
  expect(confirmed).toMatchObject({ sessionId: session.id, revision });
  await expectNoMessageOfType(socket, "snapshot", 150);

  await server.close();
  await ctx.close();
});

it("快照之后收到过期的 watch 失效，回复仍会换一份新快照", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  // 先发一条 prompt 让会话落库（markRead 才有东西可更新），再订阅拿到当时的快照。
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第一问", clientMessageId: "c1" }));
  for (let attempt = 0; attempt < 100 && ctx.manager.listSummaries().length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(ctx.manager.listSummaries()).toHaveLength(1);
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");

  // watch 带着过期的 revision：服务端标记失效，token 记下的就是刚才那份快照的 revision。
  socket.send(JSON.stringify({
    type: "watch", sessions: [{ sessionId: session.id, revision: snapshot.revision - 1 }],
  }));
  const invalid = await nextOfType(socket, "session.invalidate");
  expect(invalid).toMatchObject({ sessionId: session.id, reason: "view-rebuilt" });
  expect(typeof invalid.token).toBe("number");

  // 普通更新把 revision 推前：失效之前发出的快照不覆盖这次恢复。
  ctx.manager.markRead(session.id);
  const advanced = ctx.manager.getRevision(session.id)!;
  expect(advanced).toBeGreaterThan(snapshot.revision);

  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: snapshot.revision, token: invalid.token,
  }));
  const refreshed = await nextOfType(socket, "snapshot");
  expect(refreshed.revision).toBe(advanced);

  await server.close();
  await ctx.close();
});

it("普通 resync 即使 revision 没变也要拿到快照", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const first = await nextOfType(socket, "snapshot");

  // 补丁链断掉时客户端不带 knownRevision，也不对应任何失效：必须无条件换一份快照。
  socket.send(JSON.stringify({ type: "resync", sessionId: session.id }));
  const again = await nextOfType(socket, "snapshot");
  expect(again.revision).toBe(first.revision);
  expect(again.entries.map((entry: any) => entry.id)).toEqual(first.entries.map((entry: any) => entry.id));

  await server.close();
  await ctx.close();
});

it("重建失效后同会话重新订阅接管恢复，迟到的 resync 不再重发", async () => {
  const buffered = { value: 0 };
  const { ctx, server, socket, session } = await setup({
    scenario: streamingScenario("/tmp"),
    outboundOptions: { bufferedAmount: () => buffered.value },
  });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const before = await nextOfType(socket, "snapshot");
  await stopFirstTurn(socket, session.id);

  buffered.value = 2 * 1024 * 1024;
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第二问", clientMessageId: "c2" }));
  const invalid = await nextOfType(socket, "session.invalidate");
  expect(invalid).toMatchObject({ sessionId: session.id, reason: "view-rebuilt" });

  // 新的同会话订阅接管恢复：拥塞时它自己的快照也在排队。
  socket.send(JSON.stringify({
    type: "subscribe", sessionId: session.id, knownRevision: before.revision,
  }));
  await expectNoMessageOfType(socket, "snapshot", 100);
  buffered.value = 0;
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot.entries.map((entry: any) => entry.id).slice(0, 3))
    .toEqual(["p1", "turn-p1", "p2"]);

  // 之前那次失效的迟到回复不能再补一份。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: invalid.token,
  }));
  await expectNoMessageOfType(socket, "snapshot", 150);

  await server.close();
  await ctx.close();
});

it("同一会话的重叠失效只补一份快照，普通补丁推进后也不会重开恢复", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const before = await nextOfType(socket, "snapshot");

  // 两次相邻重建：每次都会发一次带编号的 view-rebuilt 失效。
  const tokens: number[] = [];
  for (let round = 0; round < 2; round += 1) {
    await ctx.manager.abort(session.id);
    writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
    await ctx.manager.open(session.id);
    const invalid = await nextOfType(socket, "session.invalidate");
    expect(invalid).toMatchObject({ sessionId: session.id, reason: "view-rebuilt" });
    tokens.push(invalid.token);
  }
  expect(new Set(tokens).size).toBe(2);

  // 第一条回复补一份快照。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: tokens[0],
  }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot.entries.map((entry: any) => entry.id).slice(0, 3))
    .toEqual(["p1", "turn-p1", "p2"]);

  // 普通补丁把 revision 往前推：第二次失效的回复仍然只属于那一次恢复。
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第三问", clientMessageId: "c3" }));
  const patch = await nextOfType(socket, "patch");
  expect(patch.baseRevision).toBe(snapshot.revision);
  expect(ctx.manager.getRevision(session.id)).toBeGreaterThan(snapshot.revision);

  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: tokens[1],
  }));
  // 已经回复过的第一条失效再来一次也不会补。
  socket.send(JSON.stringify({
    type: "resync", sessionId: session.id, knownRevision: before.revision, token: tokens[0],
  }));
  await expectNoMessageOfType(socket, "snapshot", 150);

  await server.close();
  await ctx.close();
});

it("reconnectSession 自己触发重建时只发一份快照", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  // 先停掉进程，再让 pi 的会话文件里出现这一轮：reconnectSession 会走重建。
  await ctx.manager.abort(session.id);
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));

  socket.send(JSON.stringify({ type: "reconnectSession", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot.entries.map((entry: any) => entry.id)).toEqual(["p1", "turn-p1", "p2"]);
  expect(snapshot.revision).toBe(ctx.manager.getRevision(session.id));
  // open() 已经排过同一份视图，重连处理器不再补发。
  await expectNoMessageOfType(socket, "snapshot", 150);

  await server.close();
  await ctx.close();
});

it("显式重连不会在重建快照之后再发一份同样的视图", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: streamingScenario("/tmp") });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  await stopFirstTurn(socket, session.id);
  writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "第二问", clientMessageId: "c2" }));
  const { snapshot } = await snapshotAfterRebuild(socket, session.id);

  // open() 走的是仍存活的进程：没有重建，也不会再发第二份快照。
  socket.send(JSON.stringify({ type: "reconnectSession", sessionId: session.id }));
  let revision = snapshot.revision;
  const deadline = Date.now() + 150;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const message = await nextMessageWithin(socket, remaining);
    if (message === null) break;
    expect(message.type).not.toBe("snapshot");
    if (message.type === "patch") {
      // 后续补丁始终从接收者（快照）的 revision 续接。
      expect(message.baseRevision).toBe(revision);
      revision = message.revision;
    }
  }

  await server.close();
  await ctx.close();
});

it("同一进程内断线重连只恢复一次视图", async () => {
  const { ctx, server, socket, session, cookie } = await setup({
    scenario: recordedScenario("/tmp", "calls.jsonl"),
  });
  // 先结束 create 起的进程：订阅时的 open 会按 pi 的记录重建一次视图。
  await ctx.manager.abort(session.id);
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const first = await nextOfType(socket, "snapshot");
  expect(first.entries.map((entry: any) => entry.id)).toEqual(["p1", "turn-p1", "p2"]);

  const closed = new Promise((resolve) => socket.on("close", resolve));
  socket.close();
  await closed;

  const again = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(again); // sessionsChanged
  again.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
  await nextOfType(again, "hello");
  again.send(JSON.stringify({
    type: "subscribe", sessionId: session.id, knownRevision: first.revision,
  }));
  const subscribed = await nextOfType(again, "subscribed");
  expect(subscribed).toMatchObject({ sessionId: session.id, revision: first.revision });

  // 视图只在打开进程时恢复一次，重连命中已同步的 revision。
  const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
    .trim().split("\n").filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { method: string });
  expect(calls.filter((call) => call.method === "get_entries")).toHaveLength(1);
  expect(ctx.manager.getSnapshot(session.id)!.entries.map((entry) => entry.id))
    .toEqual(["p1", "turn-p1", "p2"]);

  again.close();
  await server.close();
  await ctx.close();
});

it.each(["reply", "entry.sync"])("背压中重新订阅的重建快照先于 %s，排空后 revision 连续", async (source) => {
  let bytes = 0;
  let onBufferedRead: (() => void) | undefined;
  const { ctx, server, socket, session } = await setup({
    scenario: streamingScenario("/tmp"),
    outboundOptions: { bufferedAmount: () => { onBufferedRead?.(); return bytes; } },
  });
  try {
    socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
    const old = await nextOfType(socket, "snapshot");
    await stopFirstTurn(socket, session.id);
    bytes = 2 * 1024 * 1024;
    writeFileSync(join(ctx.dir, "scenario.json"), JSON.stringify(recordedScenario("/tmp")));
    await ctx.manager.open(session.id);
    await nextOfType(socket, "session.invalidate");

    socket.send(JSON.stringify({ type: "unsubscribe" }));
    let opened!: () => void;
    const subscribeOpen = new Promise<void>((resolve) => { opened = resolve; });
    // 确认 subscribe 已走完 open，并进入队列水位检查。其他定时器探测不作为订阅屏障。
    const originalOpen = ctx.manager.open;
    ctx.manager.open = async (id) => {
      const snapshot = await originalOpen(id);
      onBufferedRead = () => { onBufferedRead = undefined; opened(); };
      return snapshot;
    };
    socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id, knownRevision: old.revision }));
    await subscribeOpen;
    ctx.manager.open = originalOpen;
    if (source === "reply") {
      await ctx.manager.prompt(session.id, "第二问", "blocked");
    } else {
      socket.send(JSON.stringify({ type: "entry.sync", sessionId: session.id, id: "p2" }));
      socket.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
      await nextOfType(socket, "hello");
    }
    const authoritative = ctx.manager.getSnapshot(session.id)!;
    bytes = 0;
    for (;;) {
      const frame = await nextMessage(socket);
      if (frame.sessionId !== session.id || (frame.type !== "snapshot" && frame.type !== "patch")) continue;
      expect(frame.type).toBe("snapshot");
      expect(frame.revision).toBe(authoritative.revision);
      expect(frame.entries).toEqual(authoritative.entries);
      if (source === "reply") expect(frame.entries.filter((entry: any) => entry.text === "第二答")).toHaveLength(1);
      break;
    }
    await ctx.manager.prompt(session.id, "再发送", "drained");
    const { patches } = await patchesUntil(socket, (frame) => frame.ops.some(
      (op: any) => op.entry?.id === "user-drained",
    ), authoritative.revision);
    expect(patches.every((frame) => frame.sessionId === session.id)).toBe(true);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("背压中的普通 resync 不会被同 revision 的 watch 取消", async () => {
  let bytes = 0;
  const { ctx, server, socket, session } = await setup({
    scenario: recordedScenario("/tmp"),
    outboundOptions: { bufferedAmount: () => bytes },
  });
  try {
    socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
    const before = await nextOfType(socket, "snapshot");
    bytes = 2 * 1024 * 1024;
    socket.send(JSON.stringify({ type: "resync", sessionId: session.id }));
    socket.send(JSON.stringify({ type: "unsubscribe" }));
    socket.send(JSON.stringify({ type: "watch", sessions: [{ sessionId: session.id, revision: before.revision }] }));
    socket.send(JSON.stringify({ type: "hello", protocolVersion: 3 }));
    await nextOfType(socket, "hello");
    await ctx.manager.prompt(session.id, "第二问", "recovery");
    const authoritative = ctx.manager.getSnapshot(session.id)!;
    bytes = 0;
    for (;;) {
      const frame = await nextMessage(socket);
      if (frame.sessionId !== session.id || (frame.type !== "snapshot" && frame.type !== "patch")) continue;
      expect(frame.type).toBe("snapshot");
      expect(frame.revision).toBe(authoritative.revision);
      expect(frame.entries).toEqual(authoritative.entries);
      expect(frame.entries.filter((entry: any) => entry.text === "第二答")).toHaveLength(1);
      break;
    }
    await ctx.manager.prompt(session.id, "后续发送", "after-recovery");
    await patchesUntil(socket, (frame) => frame.ops.some(
      (op: any) => op.entry?.id === "user-after-recovery",
    ), authoritative.revision);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("工具图片字节不进入实时补丁、快照或 entry.sync", async () => {
  const image = { type: "image", mimeType: "image/png", data: "ZXhhY3QtaW1hZ2UtYnl0ZXM=" };
  const content = [{ type: "text", text: "工具仍显示文字" }, image];
  const { ctx, server, socket, session } = await setup({ scenario: {
    ...scenario("/tmp"),
    entries: [
      { id: "saved-user", type: "message", message: { role: "user", content: "先读图片" } },
      { id: "saved-call", type: "message", message: { role: "assistant", content: [
        { type: "toolCall", id: "saved", name: "read", arguments: {} },
      ] } },
      { id: "saved-tool", type: "message", message: { role: "toolResult", toolCallId: "saved", toolName: "read", content } },
    ],
    steps: [{ match: "prompt", response: { disposition: "started" }, events: [
      { type: "agent_start" },
      { type: "tool_execution_end", toolCallId: "live", toolName: "read", result: { content, details: { nested: image } } },
      { type: "agent_settled" },
    ] }],
  } });
  try {
    await ctx.manager.prompt(session.id, "先落库", "init");
    await ctx.manager.closeSession(session.id);
    const send = (message: object) => socket.send(JSON.stringify({ ...message, sessionId: session.id }));
    send({ type: "subscribe" });
    const snapshot = await nextOfType(socket, "snapshot");
    const saved = snapshot.entries.find((entry: any) => entry.toolCallId === "saved");
    expect(saved).toBeDefined();
    const check = (frame: unknown) => {
      const wire = JSON.stringify(frame);
      expect(wire).toContain("工具仍显示文字");
      expect(wire).not.toContain(image.data);
    };
    check(snapshot);
    send({ type: "entry.sync", id: saved.id });
    check(await nextOfType(socket, "patch"));
    await ctx.manager.prompt(session.id, "实时读图片", "live");
    for (;;) {
      const patch = await nextOfType(socket, "patch");
      if (!patch.ops.some((op: any) => op.entry?.toolCallId === "live")) continue;
      check(patch);
      break;
    }
  } finally {
    await server.close();
    await ctx.close();
  }
});
