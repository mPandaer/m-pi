import { mkdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setup(options?: Parameters<typeof makeTestContext>[0]) {
  const ctx = makeTestContext(options);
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

async function nextPatchWithOp(
  socket: import("ws").default,
  opName: string,
): Promise<{ patch: any; op: any }> {
  for (;;) {
    const message = await nextMessage(socket);
    if (message.type !== "patch") continue;
    const op = message.ops.find((item: any) => item.op === opName);
    if (op !== undefined) return { patch: message, op };
  }
}

it("subscribe 先收到完整快照，随后收到 revision 递增的 patch", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot).toMatchObject({ type: "snapshot", sessionId: session.id });
  expect(snapshot.revision).toBeGreaterThanOrEqual(0);

  await ctx.manager.prompt(session.id, "hi");
  const patch = await nextOfType(socket, "patch");
  expect(patch.sessionId).toBe(session.id);
  expect(patch.baseRevision).toBe(snapshot.revision);
  expect(patch.revision).toBeGreaterThan(snapshot.revision);
  await server.close();
  await ctx.close();
});

it("unsubscribe 后不再收到该会话的 patch", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  socket.send(JSON.stringify({ type: "unsubscribe" }));
  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await ctx.manager.prompt(session.id, "hi");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(received.some((message) => message.type === "patch" && message.sessionId === session.id)).toBe(false);
  await server.close();
  await ctx.close();
});

it("snapshot 的命令表是合并后的应用命令表", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  const names = snapshot.commands.map((command: { name: string }) => command.name);
  expect(names).toContain("/new");
  expect(names).toContain("/reload");
  await server.close();
  await ctx.close();
});

it("commands.replace 携带合并并过滤后的应用命令表", async () => {
  const ctx = makeTestContext({
    scenario: {
      version: "1.6.0",
      state: { sessionFile: "/tmp/m-pi-fake.jsonl", leafId: null },
      entries: [],
      steps: [
        {
          match: "get_commands",
          repeat: true,
          response: {
            commands: [
              { name: "/settings", source: "extension" },
              { name: "/status", source: "extension", description: "状态" },
            ],
          },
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

  void ctx.manager.refreshCommands(session.id);
  const { op } = await nextPatchWithOp(socket, "commands.replace");
  const names = op.commands.map((command: { name: string }) => command.name);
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

it("订阅 A 时，B 的扩展请求只推送 sessionUpdate，不推送 patch 或 extensions.replace", async () => {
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
  // 侧栏摘要按 10Hz 合并，等过一个合并窗口。
  await new Promise((resolve) => setTimeout(resolve, 250));

  const updates = received.filter(
    (message) => message.type === "sessionUpdate" && message.sessionId === background.id,
  );
  expect(updates.some((message) => message.needsAction === true)).toBe(true);
  expect(received.some((message) => message.type === "patch" && message.sessionId === background.id)).toBe(false);
  expect(received.some((message) =>
    message.type === "patch"
    && message.ops.some((op: any) => op.op === "extensions.replace")
  )).toBe(false);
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

it("切换订阅后旧会话不再推送，新会话收到快照与 patch", async () => {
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
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(received.some((message) => message.type === "patch" && message.sessionId === session.id)).toBe(false);

  await ctx.manager.prompt(other.id, "new");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(received.some((message) => message.type === "patch" && message.sessionId === other.id)).toBe(true);
  await server.close();
  await ctx.close();
});

it("弹窗队列变化时通过 extensions.replace 推送", async () => {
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
  await nextOfType(socket, "snapshot");

  const pending = nextPatchWithOp(socket, "extensions.replace");
  await ctx.manager.prompt(session.id, "hi");
  const { op } = await pending;
  expect(op.pendingExtensions).toEqual([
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

it("有效 contextUsage 随补丁推送但不进入 sessionUpdate 摘要", async () => {
  const usage = { tokens: 4200, contextWindow: 200000, percent: 2.1 };
  const { ctx, socket, session } = await setup({ scenario: {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-fake.jsonl", leafId: null },
    steps: [{ match: "get_session_stats", response: { contextUsage: usage } }],
  } });
  try {
    const received: any[] = [];
    socket.on("message", (data) => received.push(JSON.parse(String(data))));
    socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
    await nextOfType(socket, "snapshot");
    await vi.waitFor(() => {
      const ops = received.filter((message) => message.type === "patch" && message.sessionId === session.id)
        .flatMap((message) => message.ops);
      expect(ops).toContainEqual({ op: "state.patch", state: expect.objectContaining({ contextUsage: usage }) });
      const updates = received.filter((message) => message.type === "sessionUpdate" && message.sessionId === session.id);
      expect(updates.length).toBeGreaterThan(0);
      for (const update of updates) expect(update).not.toHaveProperty("contextUsage");
    });
  } finally {
    await ctx.close();
  }
});
