import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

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

async function setup() {
  const ctx = makeTestContext({ scenario: scenario("/tmp") });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 2 }));
  await nextOfType(socket, "hello");
  return { ctx, server, socket, session };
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
    protocolVersion: 2,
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
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 2 }));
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
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 2 }));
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
