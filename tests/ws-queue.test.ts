import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { expectNoMessageOfType, listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

const IMAGE = { mimeType: "image/png", data: "AAAA" };

/** 第一条 prompt 让会话进入运行态；后续 prompt 才走排队路径。 */
function runningScenario() {
  return {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-queue-ws.jsonl", leafId: null },
    entries: [],
    steps: [
      {
        match: "prompt",
        matchMessage: "先跑测试",
        response: { disposition: "started" },
        events: [{ type: "agent_start" }],
      },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
      {
        match: "prompt",
        response: { disposition: "started" },
        events: [{ type: "agent_start" }, { type: "agent_settled", aborted: false }],
        repeat: true,
      },
    ],
  };
}

async function setup(options: { running?: boolean; scenario?: unknown } = {}) {
  const ctx = makeTestContext({ scenario: options.running === true ? runningScenario() : options.scenario });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, {
    path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  if (options.running === true) {
    await ctx.manager.prompt(session.id, "先跑测试", "c1");
    expect(ctx.manager.getSnapshot(session.id)!.state.status).toBe("running");
  }
  return { ctx, server, socket, session };
}

/** 跳过已缓冲的旧补丁，等到指定条目的 entry.upsert。 */
async function nextEntryUpsert(
  socket: import("ws").default,
  entryId: string,
): Promise<{ patch: any; op: any }> {
  for (;;) {
    const message = await nextMessage(socket);
    if (message.type !== "patch") continue;
    const op = message.ops.find((item: any) => item.op === "entry.upsert" && item.entry?.id === entryId);
    if (op !== undefined) return { patch: message, op };
  }
}

async function nextPromptReceipt(socket: import("ws").default, requestId: string): Promise<void> {
  expect(await nextOfType(socket, "commandResult")).toMatchObject({ requestId, ok: true });
}

it("prompt 带 5 张图校验失败回 error 且不进 manager", async () => {
  const { ctx, server, socket, session } = await setup();
  const before = ctx.manager.getSnapshot(session.id)!.entries.length;
  socket.send(JSON.stringify({
    type: "prompt",
    sessionId: session.id,
    text: "看图",
    images: [IMAGE, IMAGE, IMAGE, IMAGE, IMAGE],
  }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error", code: "invalid-message", message: "一条消息最多 4 张图片",
  });
  expect(ctx.manager.getSnapshot(session.id)!.entries).toHaveLength(before);
  await server.close();
  await ctx.close();
});

it("空消息且无图片回 error 消息为空", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "" }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error", code: "invalid-message", message: "消息为空",
  });
  await server.close();
  await ctx.close();
});

it("send 非合法值回 error", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi", send: "bogus" }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error", code: "invalid-message", message: "发送方式不合法",
  });
  await server.close();
  await ctx.close();
});

it.each([false, true])("空闲 prompt 先发布气泡，再按 clientMessageId 回执（拒绝：%s）", async (rejected) => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ws-prompt-"));
  const sessionFile = join(dir, "session.jsonl");
  const { ctx, server, socket, session } = await setup({ scenario: {
    version: "1.6.0", state: { sessionFile, leafId: null }, entries: [],
    steps: [{
      match: "prompt", responseGate: "reply",
      ...(rejected ? { error: "模型不可用" } : { response: { disposition: "handled" } }),
    }],
  } });
  try {
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "原草稿", clientMessageId: "c1" }));
    const { op } = await nextEntryUpsert(socket, "user-c1");
    expect(op.entry).toEqual({ id: "user-c1", type: "user", text: "原草稿" });
    writeFileSync(`${sessionFile}.reply.release`, "");
    if (rejected) {
      expect(await nextOfType(socket, "error")).toMatchObject({
        type: "error", sessionId: session.id, requestId: "c1", code: "internal", message: "模型不可用",
      });
    } else {
      expect(await nextOfType(socket, "commandResult")).toEqual({
        type: "commandResult", sessionId: session.id, requestId: "c1", ok: true,
      });
    }
    expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.id === "user-c1"))
      .toEqual(op.entry);
  } finally {
    await server.close();
    await ctx.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

it("pi 接受后会话文件写入失败，保留气泡与视图错误且不发送拒绝", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: {
    version: "1.6.0", state: { sessionFile: null, leafId: null }, entries: [], steps: [],
  } });
  try {
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "已接受", clientMessageId: "c1" }));
    await nextEntryUpsert(socket, "user-c1");
    expect(await nextOfType(socket, "commandResult")).toMatchObject({ sessionId: session.id, requestId: "c1", ok: true });
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(session.id)!.state.error).toMatch(/缺少 pi 会话文件/));
    expect(ctx.manager.getSnapshot(session.id)!.entries.some((entry) => entry.id === "user-c1")).toBe(true);
    await expectNoMessageOfType(socket, "error", 50);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("主动关闭未收到 pi 回执的 prompt 不发接受回执", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/m-pi-queue-ws.jsonl", leafId: null }, entries: [],
    steps: [{ match: "prompt", responseGate: "never" }],
  } });
  try {
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "等待回执", clientMessageId: "c1" }));
    await nextEntryUpsert(socket, "user-c1");
    socket.send(JSON.stringify({ type: "closeSession", sessionId: session.id }));
    for (;;) {
      const message = await nextMessage(socket);
      if (message.type === "session.invalidate" && message.reason === "process-closed") break;
      expect(message.type).not.toBe("commandResult");
      expect(message.type).not.toBe("error");
    }
    await expectNoMessageOfType(socket, "commandResult", 50);
    expect(ctx.manager.getSnapshot(session.id)!.state.error).toBeNull();
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("没有 clientMessageId 的旧客户端仍可发送 prompt", async () => {
  const { ctx, server, socket, session } = await setup();
  try {
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "旧客户端" }));
    const patch = await nextOfType(socket, "patch");
    expect(patch.ops).toContainEqual(expect.objectContaining({
      op: "entry.upsert", entry: expect.objectContaining({ type: "user", text: "旧客户端" }),
    }));
    await expectNoMessageOfType(socket, "commandResult", 100);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("运行中 prompt 默认排队，patch 里出现 queued 条目", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "再补一个单测", clientMessageId: "c2",
  }));
  const { op } = await nextEntryUpsert(socket, "user-c2");
  expect(op.entry).toMatchObject({ id: "user-c2", queued: true, text: "再补一个单测" });
  expect(await nextOfType(socket, "commandResult")).toEqual({
    type: "commandResult", sessionId: session.id, requestId: "c2", ok: true,
  });
  await server.close();
  await ctx.close();
});

it("运行中带图片 prompt 排队，视图只带图片元数据", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "看图", clientMessageId: "c2",
    images: [IMAGE], send: "queue",
  }));
  const { op } = await nextEntryUpsert(socket, "user-c2");
  expect(op.entry).toMatchObject({
    id: "user-c2", queued: true, text: "看图",
    images: [{ mimeType: "image/png", bytes: 3 }],
  });
  await server.close();
  await ctx.close();
});

it("queue.withdraw 回执带文字与图片数", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "写错了", clientMessageId: "c2",
  }));
  await nextEntryUpsert(socket, "user-c2");
  await nextPromptReceipt(socket, "c2");
  socket.send(JSON.stringify({
    type: "queue.withdraw", sessionId: session.id, entryId: "user-c2", requestId: "r1",
  }));
  const result = await nextOfType(socket, "commandResult");
  expect(result).toMatchObject({
    type: "commandResult", sessionId: session.id, requestId: "r1", ok: true,
    data: { text: "写错了", imageCount: 0 },
  });
  expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.id === "user-c2"))
    .toBeUndefined();
  await server.close();
  await ctx.close();
});

it("queue.withdraw 图片消息回执带图片数", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "写错了", clientMessageId: "c2", images: [IMAGE],
  }));
  await nextEntryUpsert(socket, "user-c2");
  await nextPromptReceipt(socket, "c2");
  socket.send(JSON.stringify({
    type: "queue.withdraw", sessionId: session.id, entryId: "user-c2", requestId: "r1",
  }));
  const result = await nextOfType(socket, "commandResult");
  expect(result).toMatchObject({
    type: "commandResult", ok: true, data: { text: "写错了", imageCount: 1 },
  });
  await server.close();
  await ctx.close();
});

it("queue.promote 回执 ok", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "队首", clientMessageId: "c2", send: "queue",
  }));
  await nextEntryUpsert(socket, "user-c2");
  await nextPromptReceipt(socket, "c2");
  socket.send(JSON.stringify({
    type: "prompt", sessionId: session.id, text: "插队", clientMessageId: "c3", send: "queue",
  }));
  await nextEntryUpsert(socket, "user-c3");
  await nextPromptReceipt(socket, "c3");
  socket.send(JSON.stringify({
    type: "queue.promote", sessionId: session.id, entryId: "user-c3", requestId: "r2",
  }));
  const result = await nextOfType(socket, "commandResult");
  expect(result).toMatchObject({
    type: "commandResult", sessionId: session.id, requestId: "r2", ok: true,
  });
  await server.close();
  await ctx.close();
});

it("缺 requestId 的 queue.withdraw 回 invalid-message", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({
    type: "queue.withdraw", sessionId: session.id, entryId: "user-c2",
  }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({ type: "error", code: "invalid-message" });
  await server.close();
  await ctx.close();
});

it("运行中手动输入被禁用的命令直接提示且不排队", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  const reload = ctx.manager.getSnapshot(session.id)!.commands.find((command) => command.name === "/reload");
  expect(reload?.disabledReason).toBe("运行中无法重载");
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "/reload" }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error", sessionId: session.id, code: "unsupported-command", message: "运行中无法重载",
  });
  expect(ctx.manager.getSnapshot(session.id)!.entries.some((entry) => entry.text === "/reload"))
    .toBe(false);
  await server.close();
  await ctx.close();
});

it("队列已满时用原 clientMessageId 关联第六条的 error", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  try {
    for (let index = 1; index <= 5; index += 1) {
      const clientMessageId = `queued-${index}`;
      socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: `排队 ${index}`, clientMessageId, send: "queue" }));
      await nextEntryUpsert(socket, `user-${clientMessageId}`);
      expect(await nextOfType(socket, "commandResult")).toMatchObject({ requestId: clientMessageId, ok: true });
    }
    socket.send(JSON.stringify({
      type: "prompt", sessionId: session.id, text: "第六条", clientMessageId: "queued-6", images: [IMAGE], send: "queue",
    }));
    expect(await nextOfType(socket, "error")).toMatchObject({
      type: "error", sessionId: session.id, requestId: "queued-6", message: "本轮已排 5 条，等一条发完再加",
    });
    const entries = ctx.manager.getSnapshot(session.id)!.entries;
    expect(entries.filter((entry) => entry.queued)).toHaveLength(5);
    expect(entries.some((entry) => entry.id === "user-queued-6")).toBe(false);
    await expectNoMessageOfType(socket, "commandResult", 50);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("运行中按别名立即执行扩展，模板仍排队", async () => {
  const scenario: { steps: object[] } = runningScenario();
  scenario.steps.unshift({ match: "get_commands", response: { commands: [
    { name: "now", source: "extension", aliases: ["instant"] },
    { name: "template", source: "prompt" },
  ] } }, { match: "prompt", matchMessage: "/now args", response: { disposition: "handled" } });
  const { ctx, server, socket, session } = await setup({ scenario });
  try {
    await ctx.manager.prompt(session.id, "先跑测试", "c1");
    const send = (text: string, clientMessageId: string) => socket.send(JSON.stringify({
      type: "prompt", sessionId: session.id, text, clientMessageId, send: "queue",
    }));
    send("/instant args", "c2");
    await nextPromptReceipt(socket, "c2");
    let snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.id === "user-c2")).toMatchObject({ text: "/instant args" });
    expect(snapshot.entries.find((entry) => entry.id === "user-c2")?.queued).toBeUndefined();
    expect(snapshot.entries.find((entry) => entry.id === "user-c2")?.turnId).toBeUndefined();
    expect(snapshot.entries.some((entry) => entry.text === "命令已处理")).toBe(true);
    expect(snapshot.state.status).toBe("running");
    send("/template", "c3");
    await nextPromptReceipt(socket, "c3");
    snapshot = ctx.manager.getSnapshot(session.id)!;
    expect(snapshot.entries.find((entry) => entry.id === "user-c3")?.queued).toBe(true);
  } finally {
    await server.close();
    await ctx.close();
  }
});


it("WebSocket 拒绝给纯文本模型发送图片，并关联原请求", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: {
    ...runningScenario(),
    state: { sessionFile: "/tmp/m-pi-queue-ws.jsonl", model: { input: ["text"] } },
  } });
  try {
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, clientMessageId: "img", text: "", images: [IMAGE] }));
    const result = await nextMessage(socket);
    expect(result).toMatchObject({ type: "error", requestId: "img", message: expect.stringMatching(/模型不支持图片/) });
    expect(ctx.manager.getSnapshot(session.id)?.entries).toEqual([]);
  } finally {
    await server.close();
    await ctx.close();
  }
});

it("显式关闭后无需重新订阅就能收到自动出队的回复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ws-close-"));
  const sessionFile = join(dir, "session.jsonl");
  const prior = runningScenario();
  const { ctx, server, socket, session } = await setup({ scenario: {
    ...prior, state: { sessionFile, leafId: null }, steps: [prior.steps[0]!, {
      match: "prompt", matchMessage: "自动出队", response: { disposition: "started" },
      events: [{ type: "agent_start" }], releaseEvents: "reply",
      delayedEvents: [
        { type: "message_end", message: { role: "assistant", content: "重开后的回复" } },
        { type: "agent_settled" },
      ],
    }],
  } });
  try {
    const send = (message: object) => socket.send(JSON.stringify({ ...message, sessionId: session.id }));
    await ctx.manager.prompt(session.id, "先跑测试", "c1");
    send({ type: "prompt", text: "自动出队", clientMessageId: "c2" });
    await nextPromptReceipt(socket, "c2");
    send({ type: "closeSession" });
    const closed = await nextOfType(socket, "session.invalidate");
    expect(closed.reason).toBe("process-closed");
    send({ type: "resync" });
    await nextOfType(socket, "snapshot");
    const rebuilt = await nextOfType(socket, "session.invalidate");
    expect(rebuilt.reason).toBe("view-rebuilt");
    send({ type: "resync", token: rebuilt.token });
    await nextOfType(socket, "snapshot");
    await vi.waitFor(() => expect(ctx.manager.getSnapshot(session.id)?.state.status).toBe("running"));
    writeFileSync(`${sessionFile}.reply.release`, "");
    for (;;) {
      const message = await nextMessage(socket);
      if (message.type === "session.invalidate") send({ type: "resync", token: message.token });
      if (message.type === "snapshot" && message.entries.some((entry: any) => entry.text === "重开后的回复")) break;
      if (message.type === "patch" && message.ops.some((op: any) => op.entry?.text === "重开后的回复")) break;
    }
  } finally {
    await server.close();
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


it("撤回提交后在新连接按原请求恢复结果，未知请求不会删除气泡", async () => {
  const { ctx, server, socket, session } = await setup({ running: true });
  try {
    const request = { type: "queue.withdraw", sessionId: session.id, entryId: "user-c2", requestId: "r1" };
    socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "恢复草稿", clientMessageId: "c2" }));
    await nextPromptReceipt(socket, "c2");
    socket.send(JSON.stringify({ ...request, recoverOnly: true }));
    expect(await nextOfType(socket, "commandResult")).toMatchObject({ requestId: "r1", ok: false });
    expect(ctx.manager.getSnapshot(session.id)?.entries.find(({ id }) => id === "user-c2")?.queued).toBe(true);
    socket.send(JSON.stringify(request));
    const result = await nextOfType(socket, "commandResult");
    expect(result).toMatchObject({ requestId: "r1", ok: true, data: { text: "恢复草稿" } });
    socket.close();
    const recovered = openWs(`${server.url.replace("http", "ws")}/ws`, await login(ctx.app));
    await nextMessage(recovered);
    recovered.send(JSON.stringify({ ...request, recoverOnly: true }));
    expect(await nextOfType(recovered, "commandResult")).toEqual(result);
  } finally {
    await server.close();
    await ctx.close();
  }
});
