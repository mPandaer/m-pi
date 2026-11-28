import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setupTwo() {
  const ctx = makeTestContext();
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const a = await ctx.manager.create({ projectPath: project });
  const b = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket);
  return { ctx, server, socket, a, b, cookie };
}

it("两个会话各自订阅互不串流，切换订阅后旧会话继续运行", async () => {
  const { ctx, server, socket, a, b } = await setupTwo();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  socket.send(JSON.stringify({ type: "subscribe", sessionId: b.id }));
  await nextOfType(socket, "snapshot");

  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await ctx.manager.prompt(a.id, "a 的任务");
  await new Promise((r) => setTimeout(r, 100));
  expect(received.some((m) => m.type === "event" && m.sessionId === a.id)).toBe(false);

  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  await ctx.manager.prompt(a.id, "继续");
  const event = await nextOfType(socket, "event");
  expect(event.sessionId).toBe(a.id);
  await server.close();
  await ctx.close();
});

it("发送后断开，重连仍能看到会话与最新快照", async () => {
  const { ctx, server, socket, a, cookie } = await setupTwo();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  socket.send(JSON.stringify({ type: "prompt", sessionId: a.id, text: "断开前的消息" }));
  await nextOfType(socket, "event");
  socket.close();

  const again = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(again);
  again.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  const snapshot = await nextOfType(again, "snapshot");
  expect(snapshot.entries.some((e: any) => e.type === "user" && e.text === "断开前的消息")).toBe(true);
  await server.close();
  await ctx.close();
});

it("第二个连接接管后旧连接不再收到事件", async () => {
  const { ctx, server, a, cookie } = await setupTwo();
  const first = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(first);
  const second = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(second);
  const taken = await nextOfType(first, "error");
  expect(taken.code).toBe("taken-over");

  second.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await expect(nextOfType(second, "snapshot")).resolves.toMatchObject({ sessionId: a.id });
  await server.close();
  await ctx.close();
});
