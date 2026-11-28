import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { normalizeModelState } from "../src/server/sessions/manager.js";
import { makeTestContext } from "./helpers/app.js";

it("model-state 缺失字段降级为 null/[]", () => {
  expect(normalizeModelState({ models: [], current: null, thinkingLevels: [] })).toEqual({
    models: [], current: null, thinkingLevels: [], currentThinkingLevel: null,
  });
});

it("真实 pi 的 current 使用 id 字段时归一化为 modelId", () => {
  expect(normalizeModelState({
    models: [{ provider: "anthropic", id: "claude-sonnet" }],
    current: { provider: "anthropic", id: "claude-sonnet" },
    thinkingLevels: ["low", "high"],
    currentThinkingLevel: "high",
  })).toEqual({
    models: [{ provider: "anthropic", modelId: "claude-sonnet" }],
    current: { provider: "anthropic", modelId: "claude-sonnet" },
    thinkingLevels: ["low", "high"],
    currentThinkingLevel: "high",
  });
});

it("normalizeModelState 丢弃非法条目并降级思考级别", () => {
  expect(normalizeModelState({
    models: [{ provider: "x" }, "bad", { provider: "y", modelId: "m" }],
    current: null,
    thinkingLevels: ["low", 3],
    currentThinkingLevel: 5,
  })).toEqual({
    models: [{ provider: "y", modelId: "m" }],
    current: null,
    thinkingLevels: ["low"],
    currentThinkingLevel: null,
  });
});

function exportScenario(response: unknown): unknown {
  return {
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-contract-shape.jsonl", leafId: null },
    entries: [],
    steps: [{ match: "export_html", response }],
  };
}

async function seed(ctx: ReturnType<typeof makeTestContext>): Promise<{ projectPath: string }> {
  const projectPath = join(ctx.dir, "project");
  mkdirSync(projectPath, { recursive: true });
  insertProject(ctx.db, {
    path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  return { projectPath };
}

it("exportHtml 兼容 {content} 响应", async () => {
  const html = "<!doctype html><title>content</title><p>导出内容</p>";
  const ctx = makeTestContext({ scenario: exportScenario({ content: html }) });
  try {
    const { projectPath } = await seed(ctx);
    const session = await ctx.manager.create({ projectPath });

    const path = await ctx.manager.exportHtml(session.id);

    expect(readFileSync(path, "utf8")).toBe(html);
  } finally {
    await ctx.close();
  }
});

it("exportHtml 兼容直接返回 HTML 字符串", async () => {
  const html = "<!doctype html><title>string</title><p>字符串导出</p>";
  const ctx = makeTestContext({ scenario: exportScenario(html) });
  try {
    const { projectPath } = await seed(ctx);
    const session = await ctx.manager.create({ projectPath });

    const path = await ctx.manager.exportHtml(session.id);

    expect(readFileSync(path, "utf8")).toBe(html);
  } finally {
    await ctx.close();
  }
});

it("exportHtmlWithSource 在 pi 返回内容时标记 pi 来源", async () => {
  const html = "<!doctype html><title>pi</title><p>pi 导出</p>";
  const ctx = makeTestContext({ scenario: exportScenario({ content: html }) });
  try {
    const { projectPath } = await seed(ctx);
    const session = await ctx.manager.create({ projectPath });

    const result = await ctx.manager.exportHtmlWithSource(session.id);

    expect(result.source).toBe("pi");
    expect(readFileSync(result.path, "utf8")).toBe(html);
  } finally {
    await ctx.close();
  }
});

it("exportHtmlWithSource 在 pi 无导出结果时标记 local 兜底", async () => {
  const ctx = makeTestContext({ scenario: exportScenario({}) });
  try {
    const { projectPath } = await seed(ctx);
    const session = await ctx.manager.create({ projectPath });

    const result = await ctx.manager.exportHtmlWithSource(session.id);

    expect(result.source).toBe("local");
    expect(readFileSync(result.path, "utf8")).toContain('<html lang="zh-CN">');
  } finally {
    await ctx.close();
  }
});
