import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";
import { normalizeModelState } from "../src/server/sessions/manager.js";
import { login, makeTestContext } from "./helpers/app.js";

const SESSION_FILE = "/tmp/m-pi-model-state-fake.jsonl";

function scenario(state: Record<string, unknown>, includeLists = true): unknown {
  return {
    version: "1.6.0",
    state: { sessionFile: SESSION_FILE, leafId: null, ...state },
    entries: [],
    steps: includeLists
      ? [
        {
          match: "get_available_models",
          response: {
            models: [
              { id: "gpt-5", provider: "openai", name: "GPT-5" },
              { id: "claude", provider: "anthropic" },
            ],
          },
        },
        {
          match: "get_available_thinking_levels",
          response: { levels: ["low", "high"] },
        },
      ]
      : [],
  };
}

const EXPECTED_WITH_SELECTION = {
  models: [
    { provider: "openai", modelId: "gpt-5", label: "GPT-5" },
    { provider: "anthropic", modelId: "claude" },
  ],
  current: { provider: "openai", modelId: "gpt-5", label: "GPT-5" },
  thinkingLevels: ["low", "high"],
  currentThinkingLevel: "high",
};

it("getModelState 合并可用模型、思考级别与当前选择", async () => {
  const ctx = makeTestContext({
    scenario: scenario({
      model: { id: "gpt-5", provider: "openai", name: "GPT-5" },
      thinkingLevel: "high",
    }),
  });
  try {
    const projectPath = join(ctx.dir, "project");
    mkdirSync(projectPath);
    insertProject(ctx.db, {
      path: projectPath, name: "p", trustProject: false,
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    const session = await ctx.manager.create({ projectPath });

    expect(await ctx.manager.getModelState(session.id)).toEqual(EXPECTED_WITH_SELECTION);
  } finally {
    await ctx.close();
  }
});

it("getModelState 对缺失的模型/思考级别字段返回 null 与空列表", async () => {
  const ctx = makeTestContext({ scenario: scenario({}, false) });
  try {
    const projectPath = join(ctx.dir, "project");
    mkdirSync(projectPath);
    insertProject(ctx.db, {
      path: projectPath, name: "p", trustProject: false,
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    const session = await ctx.manager.create({ projectPath });

    expect(await ctx.manager.getModelState(session.id)).toEqual({
      models: [],
      current: null,
      thinkingLevels: [],
      currentThinkingLevel: null,
    });
  } finally {
    await ctx.close();
  }
});

it("normalizeModelState 丢弃非法模型元数据而不抛错", () => {
  const state = normalizeModelState({
    models: [{
      provider: "relay",
      id: "m1",
      contextWindow: "bad",
      maxTokens: 0,
      reasoning: "true",
      input: ["audio"],
      cost: { input: 2, output: 10 },
      thinkingLevelMap: { low: "low", broken: 5 },
    }],
    current: null,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });

  expect(state.models).toEqual([{ provider: "relay", modelId: "m1" }]);
});

it("当前模型保留完整元数据", () => {
  const state = normalizeModelState({
    models: [],
    current: {
      provider: "relay", id: "m1", name: "M1",
      contextWindow: 500000, maxTokens: 16384, reasoning: true,
      input: ["text", "image"],
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      thinkingLevelMap: { off: null, low: "low" },
    },
    thinkingLevels: [],
    currentThinkingLevel: null,
  });

  expect(state.current).toEqual({
    provider: "relay", modelId: "m1", label: "M1",
    contextWindow: 500000, maxTokens: 16384, reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    thinkingLevelMap: { off: null, low: "low" },
  });
});

it("GET /api/sessions/:id/model-state 对尚未落库的新会话也返回模型状态", async () => {
  const ctx = makeTestContext({
    scenario: scenario({
      model: { id: "gpt-5", provider: "openai", name: "GPT-5" },
      thinkingLevel: "high",
    }),
  });
  try {
    insertProject(ctx.db, {
      path: "/srv/new", name: "new", trustProject: false,
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    const session = await ctx.manager.create({ projectPath: "/srv/new" });
    const cookie = await login(ctx.app);

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/model-state`,
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ...EXPECTED_WITH_SELECTION,
      providers: [
        { id: "openai", managed: false },
        { id: "anthropic", managed: false },
      ],
    });
  } finally {
    await ctx.close();
  }
});

it("GET /api/sessions/:id/model-state 返回当前模型状态", async () => {
  const ctx = makeTestContext({
    scenario: scenario({
      model: { id: "gpt-5", provider: "openai", name: "GPT-5" },
      thinkingLevel: "high",
    }),
  });
  try {
    insertProject(ctx.db, {
      path: "/srv/a", name: "a", trustProject: false,
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    insertSession(ctx.db, {
      id: "s1", sessionFile: SESSION_FILE, projectPath: "/srv/a", title: "会话",
      createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
    });
    const cookie = await login(ctx.app);

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/sessions/s1/model-state",
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ...EXPECTED_WITH_SELECTION,
      providers: [
        { id: "openai", managed: false },
        { id: "anthropic", managed: false },
      ],
    });

    const missing = await ctx.app.inject({
      method: "GET",
      url: "/api/sessions/nope/model-state",
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
  } finally {
    await ctx.close();
  }
});
