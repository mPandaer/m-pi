import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import type { ProviderFileInfo } from "../src/shared/providers.js";
import type { ProviderService } from "../src/server/providers/service.js";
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

const MANAGED_FILE: ProviderFileInfo = { path: "/tmp/models.json", state: "managed", revision: "h" };

/** model-state 路由只依赖 getProviderNames；其余方法保留可用替身以满足类型。 */
function stubProviderService(names: Map<string, string>): ProviderService {
  const overview = {
    file: MANAGED_FILE,
    providers: [],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" } as const,
  };
  return {
    getOverview: async () => overview,
    getBuiltinCatalog: async () => overview.builtinCatalog,
    getBuiltinDetail: async () => null,
    getProvider: async () => null,
    getProviderNames: async () => names,
    takeover: async () => ({ file: MANAGED_FILE, dropped: [], overrides: [] }),
    listBackups: async () => [],
    restore: async () => overview,
    create: async () => ({ file: MANAGED_FILE, warnings: [], affectedSessions: [] }),
    update: async () => ({ file: MANAGED_FILE, warnings: [], affectedSessions: [] }),
    overwrite: async () => ({ file: MANAGED_FILE, warnings: [], affectedSessions: [] }),
    remove: async () => ({ file: MANAGED_FILE, warnings: [], affectedSessions: [] }),
    testModel: async (_id, modelId) => ({ ok: true, model: modelId }),
  };
}

async function setup(options: { scenario?: unknown; providerService?: ProviderService } = {}) {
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

it("model-state 接口补充去重后的 providers 与托管标记", async () => {
  const names = new Map([["relay", "Relay"], ["anthropic", "Anthropic"]]);
  const { ctx, cookie, session } = await setup({
    scenario: scenario([
      ...DEFAULT_MODELS,
      { id: "gpt-5", provider: "openai", name: "GPT-5" },
    ]),
    providerService: stubProviderService(names),
  });
  try {
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/model-state`,
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      current: { provider: "relay", modelId: "m1" },
      providers: [
        { id: "relay", name: "Relay", managed: true },
        { id: "anthropic", name: "Anthropic", managed: true },
        { id: "openai", managed: false },
      ],
    });
  } finally {
    await ctx.close();
  }
});
