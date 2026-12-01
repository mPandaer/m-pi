import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import type WebSocket from "ws";
import type { RawData } from "ws";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setup(options: { scenario?: unknown } = {}) {
  const ctx = makeTestContext(options);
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
  return { ctx, server, socket, session, project };
}

function waitFor(socket: WebSocket, type: string): Promise<any> {
  return new Promise((resolve) => {
    const onMessage = (data: RawData): void => {
      const message = JSON.parse(String(data));
      if (message?.type !== type) return;
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
  });
}

function runCommand(
  socket: WebSocket,
  sessionId: string,
  requestId: string,
  name: string,
  args?: string,
): void {
  socket.send(JSON.stringify({
    type: "runCommand",
    sessionId,
    requestId,
    name,
    ...(args === undefined ? {} : { args }),
  }));
}

it("/new 在会话所属项目下创建会话并返回摘要", async () => {
  const { ctx, server, socket, session, project } = await setup();
  runCommand(socket, session.id, "req-new", "/new");
  const result = await nextOfType(socket, "commandResult");
  expect(result).toMatchObject({
    type: "commandResult", sessionId: session.id, requestId: "req-new", ok: true,
  });
  expect(result.data.session.projectPath).toBe(project);
  expect(result.data.session.id).not.toBe(session.id);
  await server.close();
  await ctx.close();
});

it("/name 改名并更新快照标题", async () => {
  const { ctx, server, socket, session } = await setup();
  // 会话在首条消息后才落库，改名需要已存在的元数据。
  await ctx.manager.prompt(session.id, "hi");
  const resultPromise = waitFor(socket, "commandResult");
  const updatePromise = waitFor(socket, "sessionUpdate");
  runCommand(socket, session.id, "req-name", "/name", "新的标题");
  const [result, update] = await Promise.all([resultPromise, updatePromise]);
  expect(result).toMatchObject({ requestId: "req-name", ok: true });
  expect(update).toMatchObject({ sessionId: session.id, title: "新的标题" });
  expect(ctx.manager.getSnapshot(session.id)!.state.title).toBe("新的标题");
  await server.close();
  await ctx.close();
});

it("/settings 被拒绝且不会发送 prompt", async () => {
  const { ctx, server, socket, session } = await setup();
  runCommand(socket, session.id, "req-settings", "/settings");
  const result = await nextOfType(socket, "commandResult");
  expect(result).toMatchObject({ requestId: "req-settings", ok: false });
  expect(result.error).toContain("暂不支持");
  expect(ctx.manager.getSnapshot(session.id)!.entries).toHaveLength(0);
  await server.close();
  await ctx.close();
});

it("/reload 运行中被拒绝，空闲后成功并刷新命令表", async () => {
  const scenario = {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-fake.jsonl", leafId: null },
    entries: [],
    steps: [
      { match: "get_commands", response: { commands: [{ name: "m-pi:reload", source: "extension" }] } },
      { match: "prompt", response: { disposition: "handled" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  };
  const { ctx, server, socket, session } = await setup({ scenario });

  await ctx.manager.prompt(session.id, "开始工作");
  expect(ctx.manager.getSnapshot(session.id)!.state.status).toBe("running");

  runCommand(socket, session.id, "req-reload-running", "/reload");
  const rejected = await nextOfType(socket, "commandResult");
  expect(rejected).toMatchObject({ requestId: "req-reload-running", ok: false });
  expect(rejected.error).toContain("运行中");

  await ctx.manager.abort(session.id);
  expect(ctx.manager.getSnapshot(session.id)!.state.status).not.toBe("running");

  const resultPromise = waitFor(socket, "commandResult");
  const commandsPromise = nextPatchWithOp(socket, "commands.replace");
  runCommand(socket, session.id, "req-reload", "/reload");
  const [result, update] = await Promise.all([resultPromise, commandsPromise]);
  expect(result).toMatchObject({ requestId: "req-reload", ok: true });
  expect(update.patch.sessionId).toBe(session.id);
  expect(update.op.commands.map((command: { name: string }) => command.name)).toContain("/reload");

  await server.close();
  await ctx.close();
});

it("手动输入 TUI 独有命令被拦截", async () => {
  const { ctx, server, socket, session } = await setup();
  const before = ctx.manager.getSnapshot(session.id)!.entries.length;
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "  /settings" }));
  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error", sessionId: session.id, code: "unsupported-command",
  });
  expect(error.message).toContain("暂不支持");
  expect(ctx.manager.getSnapshot(session.id)!.entries).toHaveLength(before);
  await server.close();
  await ctx.close();
});

it("未知 /xxx 仍按普通文本发送", async () => {
  const { ctx, server, socket, session } = await setup();
  const patchPromise = waitFor(socket, "patch");
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "/deploy 生产" }));
  await patchPromise;
  const entries = ctx.manager.getSnapshot(session.id)!.entries;
  expect(entries.some((entry) => entry.type === "user" && entry.text === "/deploy 生产")).toBe(true);
  await server.close();
  await ctx.close();
});

it("refreshCommands 返回合并后的命令表", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "refreshCommands", sessionId: session.id }));
  const update = await nextPatchWithOp(socket, "commands.replace");
  expect(update.patch.sessionId).toBe(session.id);
  expect(update.op.commands.map((command: { name: string }) => command.name)).toContain("/new");
  await server.close();
  await ctx.close();
});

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
