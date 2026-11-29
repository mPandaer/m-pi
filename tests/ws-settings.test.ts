import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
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

// 假 pi 的 callsFile 记录形如 {"method":..., "params":...}，每行一条命令。
function readCalls(ctx: ReturnType<typeof makeTestContext>): Array<{ method: string; params: unknown }> {
  const text = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8").trim();
  if (text === "") return [];
  return text.split("\n").map((line) => JSON.parse(line) as { method: string; params: unknown });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

it("setModel/setThinkingLevel 转发到 pi", async () => {
  const scenario = {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-settings-fake.jsonl", leafId: null },
    entries: [],
    callsFile: "calls.jsonl",
    steps: [],
  };
  const { ctx, server, socket, session } = await setup({ scenario });

  socket.send(JSON.stringify({ type: "setModel", sessionId: session.id, provider: "p", modelId: "m" }));
  socket.send(JSON.stringify({ type: "setThinkingLevel", sessionId: session.id, level: "high" }));
  // 等待假 pi 处理两条命令并落盘。
  await delay(50);

  const calls = readCalls(ctx);
  expect(calls).toEqual(expect.arrayContaining([
    { method: "set_model", params: { provider: "p", modelId: "m" } },
    { method: "set_thinking_level", params: { level: "high" } },
  ]));
  await server.close();
  await ctx.close();
});

it("extensionResponse 回传后弹窗从队列移除并推送 extensionUpdate", async () => {
  const scenario = {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-settings-fake.jsonl", leafId: null },
    entries: [],
    callsFile: "calls.jsonl",
    steps: [
      {
        match: "prompt",
        response: { disposition: "handled" },
        events: [
          { type: "extension_ui_request", id: "req-ext", method: "confirm", title: "确认操作" },
        ],
      },
    ],
  };
  const { ctx, server, socket, session } = await setup({ scenario });

  // 订阅后由 prompt 注入弹窗事件，确保 extensions.replace 在订阅者登记之后下发。
  await ctx.manager.prompt(session.id, "hi");
  const arrived = await nextPatchWithOp(socket, "extensions.replace");
  expect(arrived.patch.sessionId).toBe(session.id);
  expect(arrived.op.pendingExtensions).toEqual([
    { requestId: "req-ext", kind: "confirm", title: "确认操作" },
  ]);

  socket.send(JSON.stringify({
    type: "extensionResponse",
    sessionId: session.id,
    requestId: "req-ext",
    response: { confirmed: true },
  }));
  const cleared = await nextPatchWithOp(socket, "extensions.replace");
  expect(cleared.patch.sessionId).toBe(session.id);
  expect(cleared.op.pendingExtensions).toEqual([]);
  expect(ctx.manager.getSnapshot(session.id)!.pendingExtensions).toEqual([]);

  await delay(50);
  expect(readCalls(ctx)).toEqual(expect.arrayContaining([
    {
      method: "extension_ui_response",
      params: { id: "req-ext", confirmed: true },
    },
  ]));
  await server.close();
  await ctx.close();
});

it("未知 requestId 的 extensionResponse 返回 error 帧且连接仍可用", async () => {
  const { ctx, server, socket, session } = await setup();

  socket.send(JSON.stringify({
    type: "extensionResponse",
    sessionId: session.id,
    requestId: "missing",
    response: { confirmed: true },
  }));
  const error = await nextOfType(socket, "error");
  expect(error.sessionId).toBe(session.id);
  expect(["invalid-message", "session-not-found"]).toContain(error.code);

  // 出错不能断开连接：后续请求仍能得到正常响应。
  socket.send(JSON.stringify({ type: "refreshCommands", sessionId: session.id }));
  const update = await nextPatchWithOp(socket, "commands.replace");
  expect(update.patch.sessionId).toBe(session.id);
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
