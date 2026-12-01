import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

// 停止请求要等 pi 的确认：默认场景让假 pi 在 abort 后回 agent_settled(aborted)。
function stopScenario(steps: unknown[] = []): unknown {
  return {
    version: "1.6.0",
    state: { sessionFile: "/tmp/ws-control.jsonl", leafId: null },
    entries: [],
    steps: [...steps, { match: "abort", events: [{ type: "agent_settled", aborted: true }] }],
  };
}

async function setupSubscribed(steps: unknown[] = []) {
  const ctx = makeTestContext({ scenario: stopScenario(steps) });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  return { ctx, server, socket, session };
}

it("prompt 经 WebSocket 发送并推送 patch", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi" }));
  const patch = await nextOfType(socket, "patch");
  expect(patch.sessionId).toBe(session.id);
  expect(Array.isArray(patch.ops)).toBe(true);
  expect(ctx.manager.getSnapshot(session.id)!.entries.some((e) => e.type === "user" && e.text === "hi")).toBe(true);
  await server.close();
  await ctx.close();
});

it("畸形消息返回 error 帧且连接仍可用", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  for (const raw of ["not json", JSON.stringify({ type: "nope" }), JSON.stringify({ type: "prompt" })]) {
    socket.send(raw);
    const error = await nextMessage(socket);
    expect(error).toMatchObject({ type: "error", code: "invalid-message" });
  }
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await expect(nextOfType(socket, "snapshot")).resolves.toMatchObject({ sessionId: session.id });
  await server.close();
  await ctx.close();
});

it("未订阅时 closeSession 也广播 sessionsChanged", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  socket.send(JSON.stringify({ type: "unsubscribe" }));
  socket.send(JSON.stringify({ type: "closeSession", sessionId: session.id }));
  const message = await nextOfType(socket, "sessionsChanged");
  expect(message).toEqual({ type: "sessionsChanged" });
  await server.close();
  await ctx.close();
});

it("停止请求经 WebSocket 依次推送 stopping 与 stopped", async () => {
  const { ctx, server, socket, session } = await setupSubscribed([
    { match: "prompt", response: { disposition: "started" }, events: [{ type: "agent_start" }] },
  ]);
  const states: string[] = [];
  const drain = async (): Promise<void> => {
    const patch = await nextOfType(socket, "patch");
    for (const op of patch.ops as Array<Record<string, any>>) {
      if (op.entry?.type === "turn") states.push(op.entry.turnState);
    }
  };
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "开始" }));
  for (let i = 0; i < 20 && !states.includes("running"); i += 1) await drain();
  expect(states).toEqual(["running"]);

  socket.send(JSON.stringify({ type: "abort", sessionId: session.id }));
  for (let i = 0; i < 20 && states[states.length - 1] !== "stopped"; i += 1) await drain();

  expect(states).toEqual(["running", "stopping", "stopped"]);
  expect(ctx.manager.getSnapshot(session.id)!.entries.find((entry) => entry.type === "turn")?.turnState)
    .toBe("stopped");
  await server.close();
  await ctx.close();
});

it("reconnectSession 重新打开已关闭会话并返回新快照", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  await ctx.manager.prompt(session.id, "hi");
  await ctx.manager.abort(session.id);
  socket.send(JSON.stringify({ type: "reconnectSession", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot).toMatchObject({ sessionId: session.id });
  expect(snapshot.state.status).not.toBe("running");
  const names = snapshot.commands.map((command: { name: string }) => command.name);
  expect(names).toContain("/new");
  expect(names).toContain("/reload");
  await server.close();
  await ctx.close();
});
