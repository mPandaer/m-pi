import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAX_MODELS_FILE_BYTES } from "../src/server/pi-config.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

const SESSION_FILE = "/tmp/m-pi-ws-model-state-fake.jsonl";

interface FakeModel {
  id: string;
  provider: string;
  name?: string;
}

const DEFAULT_MODELS: FakeModel[] = [
  { id: "m1", provider: "relay", name: "M1" },
  { id: "m2", provider: "relay" },
  { id: "claude", provider: "anthropic", name: "Claude" },
];

function scenario(models: FakeModel[] = DEFAULT_MODELS, extraSteps: unknown[] = []): unknown {
  return {
    version: "1.6.0",
    state: {
      sessionFile: SESSION_FILE,
      leafId: null,
      model: { id: "m1", provider: "relay", name: "M1" },
      thinkingLevel: "high",
    },
    entries: [],
    steps: [
      ...extraSteps,
      { match: "get_available_models", repeat: true, response: { models } },
      {
        match: "get_available_thinking_levels",
        repeat: true,
        response: { levels: ["low", "high"] },
      },
    ],
  };
}

async function setup(options: { scenario?: unknown } = {}) {
  const ctx = makeTestContext(options);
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
  return { ctx, server, socket, session, cookie };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

it("setModel 带 requestId 时返回 modelState 回执", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: scenario() });
  socket.send(JSON.stringify({
    type: "setModel",
    sessionId: session.id,
    provider: "relay",
    modelId: "m1",
    requestId: "r1",
  }));

  const ack = await nextOfType(socket, "modelState");
  expect(ack).toMatchObject({
    type: "modelState",
    sessionId: session.id,
    requestId: "r1",
    state: {
      current: { provider: "relay", modelId: "m1", label: "M1" },
    },
  });
  expect(ack.state.models).toHaveLength(3);
  expect(ack.state.thinkingLevels).toEqual(["low", "high"]);
  expect(ack.state.currentThinkingLevel).toBe("high");

  await server.close();
  await ctx.close();
});

it("setThinkingLevel 带 requestId 时返回 modelState 回执", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: scenario() });
  socket.send(JSON.stringify({
    type: "setThinkingLevel",
    sessionId: session.id,
    level: "low",
    requestId: "t1",
  }));

  const ack = await nextOfType(socket, "modelState");
  expect(ack).toMatchObject({
    type: "modelState",
    sessionId: session.id,
    requestId: "t1",
    state: { currentThinkingLevel: "high" },
  });

  await server.close();
  await ctx.close();
});

it("setModel 失败时返回带同一 requestId 的 error", async () => {
  const { ctx, server, socket, session } = await setup({
    scenario: scenario(DEFAULT_MODELS, [{ match: "set_model", error: "provider rejected" }]),
  });
  socket.send(JSON.stringify({
    type: "setModel",
    sessionId: session.id,
    provider: "relay",
    modelId: "m1",
    requestId: "r2",
  }));

  const error = await nextOfType(socket, "error");
  expect(error).toMatchObject({
    type: "error",
    sessionId: session.id,
    requestId: "r2",
    code: "internal",
  });
  expect(error.message).toContain("provider rejected");

  await server.close();
  await ctx.close();
});

it("没有 requestId 的设置消息保持 fire-and-forget，不回发 modelState", async () => {
  const { ctx, server, socket, session } = await setup({ scenario: scenario() });
  socket.send(JSON.stringify({
    type: "setModel",
    sessionId: session.id,
    provider: "relay",
    modelId: "m2",
  }));
  await delay(100);

  socket.send(JSON.stringify({
    type: "setThinkingLevel",
    sessionId: session.id,
    level: "low",
    requestId: "r3",
  }));
  const ack = await nextOfType(socket, "modelState");
  // 若旧的无 requestId 消息也回了 modelState，这里会先取到没有 requestId 的那条。
  expect(ack.requestId).toBe("r3");

  await server.close();
  await ctx.close();
});

it("model-state 接口从 models.json 读取显示名，去重且不标记为托管", async () => {
  const { ctx, cookie, session } = await setup({
    scenario: scenario([
      ...DEFAULT_MODELS,
      { id: "gpt-5", provider: "openai", name: "GPT-5" },
    ]),
  });
  try {
    const { piAgentDir } = ctx.config;
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(join(piAgentDir, "models.json"), JSON.stringify({
      providers: {
        relay: { name: "Relay" },
        anthropic: { name: "Anthropic" },
      },
    }));
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/model-state`,
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.current).toMatchObject({ provider: "relay", modelId: "m1" });
    expect(body.providers).toStrictEqual([
      { id: "relay", name: "Relay", managed: false },
      { id: "anthropic", name: "Anthropic", managed: false },
      { id: "openai", managed: false },
    ]);
  } finally {
    await ctx.close();
  }
});

it("models.json 超过字节上限时 model-state 仍返回去重后的供应商，但省略名称", async () => {
  const { ctx, cookie, session } = await setup({ scenario: scenario() });
  try {
    const { piAgentDir } = ctx.config;
    mkdirSync(piAgentDir, { recursive: true });
    const contents = JSON.stringify({ providers: { relay: { name: "Relay" } } });
    writeFileSync(join(piAgentDir, "models.json"), contents.padEnd(MAX_MODELS_FILE_BYTES + 1024, " "));

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/model-state`,
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().providers).toStrictEqual([
      { id: "relay", managed: false },
      { id: "anthropic", managed: false },
    ]);
  } finally {
    await ctx.close();
  }
});
