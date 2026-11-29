import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setup() {
  const ctx = makeTestContext();
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  return { ctx, server, socket, session };
}

it("subscribe 先收到完整快照，随后收到递增 seq 的 view 事件", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextMessage(socket);
  expect(snapshot).toMatchObject({ type: "snapshot", sessionId: session.id });
  expect(snapshot.revision).toBeGreaterThanOrEqual(0);
  await ctx.manager.prompt(session.id, "hi");
  const event = await nextMessage(socket);
  expect(event.type).toBe("event");
  expect(event.sessionId).toBe(session.id);
  expect(event.event).toMatchObject({ type: "view" });
  expect(event.seq).toBeGreaterThan(snapshot.revision);
  await server.close();
  await ctx.close();
});

it("unsubscribe 后不再收到该会话的 event", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextMessage(socket);
  socket.send(JSON.stringify({ type: "unsubscribe" }));
  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await new Promise((r) => setTimeout(r, 20));
  await ctx.manager.prompt(session.id, "hi");
  await new Promise((r) => setTimeout(r, 50));
  expect(received.some((m) => m.type === "event" && m.sessionId === session.id)).toBe(false);
  await server.close();
  await ctx.close();
});

it("snapshot 的命令表是合并后的应用命令表", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextMessage(socket);
  expect(snapshot.type).toBe("snapshot");
  const names = snapshot.commands.map((command: { name: string }) => command.name);
  expect(names).toContain("/new");
  expect(names).toContain("/reload");
  await server.close();
  await ctx.close();
});

it("view 事件快照的命令表是合并并过滤后的应用命令表", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-fake.jsonl", leafId: null },
      entries: [],
      steps: [
        {
          match: "get_commands",
          response: {
            commands: [
              { name: "/settings", source: "extension" },
              { name: "/status", source: "extension", description: "状态" },
            ],
          },
        },
        {
          match: "prompt",
          response: { disposition: "handled" },
          events: [{ type: "agent_settled" }],
        },
      ],
    },
  });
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

  await ctx.manager.prompt(session.id, "hi");
  const event = await nextOfType(socket, "event");
  expect(event.event.type).toBe("view");
  const names = event.event.snapshot.commands.map((command: { name: string }) => command.name);
  expect(names).toContain("/new");
  expect(names).toContain("/status");
  expect(names).not.toContain("/settings");
  await server.close();
  await ctx.close();
});

it("未订阅的会话完成时也推送 sessionsChanged", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-background.jsonl", leafId: null },
      entries: [],
      steps: [
        {
          match: "prompt",
          response: { disposition: "handled" },
        },
        {
          match: "prompt",
          response: { disposition: "handled" },
          events: [{ type: "agent_start" }, { type: "agent_settled" }],
        },
      ],
    },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const viewed = await ctx.manager.create({ projectPath: project });
  const background = await ctx.manager.create({ projectPath: project });
  // 先落一条元数据，排除首条消息插入会话行本身触发的 sessionsChanged。
  await ctx.manager.prompt(background.id, "预热");
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: viewed.id }));
  await nextOfType(socket, "snapshot");

  const changed = waitForMessage(socket, "sessionsChanged");
  await ctx.manager.prompt(background.id, "完成");
  await expect(changed).resolves.toEqual({ type: "sessionsChanged" });
  await server.close();
  await ctx.close();
});

it("订阅 A 时，B 的扩展请求仍推送 sessionUpdate，但不推送 event 或 extensionUpdate", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-background-extension.jsonl", leafId: null },
      entries: [],
      steps: [
        {
          match: "prompt",
          response: { disposition: "handled" },
          events: [
            { type: "agent_start" },
            { type: "extension_ui_request", id: "req-bg", method: "confirm", title: "确认操作" },
          ],
        },
      ],
    },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const viewed = await ctx.manager.create({ projectPath: project });
  const background = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: viewed.id }));
  await nextOfType(socket, "snapshot");

  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await ctx.manager.prompt(background.id, "hi");
  await new Promise((r) => setTimeout(r, 100));

  const updates = received.filter(
    (message) => message.type === "sessionUpdate" && message.sessionId === background.id,
  );
  expect(updates.some((message) => message.needsAction === true)).toBe(true);
  expect(received.some((m) => m.type === "event" && m.sessionId === background.id)).toBe(false);
  expect(received.some((m) => m.type === "extensionUpdate" && m.sessionId === background.id)).toBe(false);
  expect(received.some((m) => m.type === "commandsUpdate" && m.sessionId === background.id)).toBe(false);
  await server.close();
  await ctx.close();
});

it("未订阅的会话崩溃时也推送 sessionsChanged", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-background-crash.jsonl", leafId: null },
      entries: [],
      exitAfterEvents: true,
      steps: [
        {
          match: "prompt",
          response: { disposition: "handled" },
        },
        {
          match: "prompt",
          response: { disposition: "accepted" },
          events: [{ type: "agent_start" }],
        },
      ],
    },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const viewed = await ctx.manager.create({ projectPath: project });
  const background = await ctx.manager.create({ projectPath: project });
  // 先落一条元数据，排除首条消息插入会话行本身触发的 sessionsChanged。
  await ctx.manager.prompt(background.id, "预热");
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: viewed.id }));
  await nextOfType(socket, "snapshot");

  const changed = waitForMessage(socket, "sessionsChanged");
  await ctx.manager.prompt(background.id, "崩溃");
  await expect(changed).resolves.toEqual({ type: "sessionsChanged" });
  await server.close();
  await ctx.close();
});

it("切换订阅后旧会话不再推送，新会话收到快照与事件", async () => {
  const { ctx, server, socket, session } = await setup();
  const project = `${ctx.dir}/project`;
  const other = await ctx.manager.create({ projectPath: project });

  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const first = await nextOfType(socket, "snapshot");
  expect(first).toMatchObject({ type: "snapshot", sessionId: session.id });

  socket.send(JSON.stringify({ type: "subscribe", sessionId: other.id }));
  const second = await nextOfType(socket, "snapshot");
  expect(second).toMatchObject({ type: "snapshot", sessionId: other.id });

  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await ctx.manager.prompt(session.id, "old");
  await new Promise((r) => setTimeout(r, 50));
  expect(received.some((m) => m.type === "event" && m.sessionId === session.id)).toBe(false);

  await ctx.manager.prompt(other.id, "new");
  await new Promise((r) => setTimeout(r, 50));
  expect(received.some((m) => m.type === "event" && m.sessionId === other.id)).toBe(true);
  await server.close();
  await ctx.close();
});

it("弹窗队列变化时推送 extensionUpdate", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-fake.jsonl", leafId: null },
      entries: [],
      steps: [
        {
          match: "prompt",
          response: { disposition: "handled" },
          events: [
            { type: "extension_ui_request", id: "req-1", method: "confirm", title: "确认操作" },
          ],
        },
      ],
    },
  });
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextMessage(socket); // snapshot

  const update = waitForMessage(socket, "extensionUpdate");
  await ctx.manager.prompt(session.id, "hi");
  const extensionUpdate = await update;
  expect(extensionUpdate.sessionId).toBe(session.id);
  expect(extensionUpdate.pendingExtensions).toEqual([
    { requestId: "req-1", kind: "confirm", title: "确认操作" },
  ]);
  await server.close();
  await ctx.close();
});

function waitForMessage(
  socket: import("ws").default,
  type: string,
  timeoutMs = 2000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`等待 ${type} 消息超时`));
    }, timeoutMs);
    function onMessage(data: import("ws").RawData): void {
      const message = JSON.parse(String(data));
      if (message?.type !== type) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(message);
    }
    socket.on("message", onMessage);
  });
}
