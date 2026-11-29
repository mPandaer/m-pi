import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";
import {
  compact,
  fetchCommandTable,
  fetchCommands,
  fetchModels,
  fetchThinkingLevels,
  getSessionStats,
  setModel,
  setThinkingLevel,
} from "../src/server/sessions/commands.js";

interface Request {
  id: number;
  type: string;
  [key: string]: unknown;
}

function respondingClient(responder: (request: Request) => unknown = () => ({})) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const requests: Request[] = [];
  stdin.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (line === "") continue;
      const request = JSON.parse(line) as Request;
      requests.push(request);
      stdout.write(encodeJsonl({
        id: request.id, type: "response", command: request.type, success: true, data: responder(request),
      }));
    }
  });
  const client = new RpcClient({ stdin, stdout }, { commandTimeoutMs: 50 });
  return { client, requests };
}

it("去掉 sourceInfo.path 等绝对路径，只保留来源类型", async () => {
  const stdin = new PassThrough(); const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  stdin.on("data", (chunk) => {
    const req = JSON.parse(String(chunk));
    stdout.write(encodeJsonl({
      id: req.id, type: "response", command: req.type, success: true, data: { commands: [
        { name: "deploy", description: "发布", source: "prompt", sourceInfo: { path: "/home/me/.pi/prompts/deploy.md" } },
      ] },
    }));
  });
  const commands = await fetchCommands(client);
  expect(commands[0]).toMatchObject({ name: "/deploy", source: "prompt", description: "发布" });
  expect(JSON.stringify(commands)).not.toContain("/home/me");
  expect(commands.some((c) => c.name === "/m-pi:reload")).toBe(false);
});

it("过滤内部命令和非法条目，转义描述中的换行与标记", async () => {
  const { client } = respondingClient(() => ({
    commands: [
      { name: "m-pi:reload", description: "reload", source: "extension", sourceInfo: {} },
      { name: "/compact", source: "builtin", sourceInfo: {} },
      { name: "no-source", description: "缺少来源", sourceInfo: {} },
      "非法条目",
      { description: "无名命令", source: "skill", sourceInfo: {} },
      {
        name: "ship",
        description: " 第一行\r\n第二行 <b>危险</b>  ",
        source: "skill",
        sourceInfo: { path: "/home/me/.pi/skills/ship/SKILL.md", source: "skill", scope: "project", origin: "project", baseDir: "/home/me" },
        argumentHint: "[环境]",
        disabledReason: "运行中不可用",
      },
      // 真实 pi 返回裸名；应补上 / 前缀（后续由 TUI 独有命令规则拦截）。
      { name: "accept:confirm", description: "确认", source: "extension", sourceInfo: {} },
    ],
  }));
  const commands = await fetchCommands(client);
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual({
    name: "/ship",
    description: "第一行 第二行 &lt;b&gt;危险&lt;/b&gt;",
    source: "skill",
    argumentHint: "[环境]",
    disabledReason: "运行中不可用",
  });
  expect(commands[1]).toMatchObject({ name: "/accept:confirm", source: "extension" });
  expect(JSON.stringify(commands)).not.toContain("/home/me");
});

it("裸命令名统一补上斜杠，已带斜杠的保持不变", async () => {
  const { client } = respondingClient(() => ({
    commands: [
      { name: "deploy", source: "prompt" },
      { name: "/already", source: "prompt" },
      { name: "settings", source: "extension" },
    ],
  }));
  const commands = await fetchCommands(client);
  expect(commands.map((command) => command.name)).toEqual(["/deploy", "/already", "/settings"]);
});

it("get_commands 失败或超时时返回空表且不抛", async () => {
  const failed = new PassThrough();
  const failedOut = new PassThrough();
  const failedClient = new RpcClient({ stdin: failed, stdout: failedOut }, { commandTimeoutMs: 50 });
  failed.on("data", (chunk) => {
    const request = JSON.parse(String(chunk));
    failedOut.write(encodeJsonl({
      id: request.id, type: "response", command: request.type, success: false, error: "get_commands 失败",
    }));
  });
  expect(await fetchCommands(failedClient)).toEqual([]);

  const stalled = new PassThrough();
  const stalledOut = new PassThrough();
  const stalledClient = new RpcClient({ stdin: stalled, stdout: stalledOut }, { commandTimeoutMs: 10 });
  expect(await fetchCommands(stalledClient)).toEqual([]);
  await stalledClient.close();
});

it("查询模型与思考级别时映射 pi 的结果", async () => {
  const { client, requests } = respondingClient((request) => {
    if (request.type === "get_available_models") {
      return { models: [
        { id: "gpt-5", provider: "openai", name: "GPT-5" },
        { id: "claude", provider: "anthropic" },
      ] };
    }
    return { levels: ["low", "high"] };
  });
  expect(await fetchModels(client)).toEqual([
    { provider: "openai", modelId: "gpt-5", label: "GPT-5" },
    { provider: "anthropic", modelId: "claude" },
  ]);
  expect(await fetchThinkingLevels(client)).toEqual(["low", "high"]);
  expect(requests.map((request) => request.type)).toEqual(["get_available_models", "get_available_thinking_levels"]);
});

it("fetchModels 保留完整 Model 字段", async () => {
  const { client } = respondingClient(() => ({
    models: [{
      provider: "relay", id: "m1", name: "M1",
      contextWindow: 500000, maxTokens: 16384, reasoning: true,
      input: ["text", "image"],
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      thinkingLevelMap: { off: null, low: "low", high: "high" },
    }],
  }));
  await expect(fetchModels(client)).resolves.toEqual([{
    provider: "relay", modelId: "m1", label: "M1",
    contextWindow: 500000, maxTokens: 16384, reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    thinkingLevelMap: { off: null, low: "low", high: "high" },
  }]);
});

it("设置模型、思考级别、压缩与统计只传递参数和映射结果", async () => {
  const { client, requests } = respondingClient((request) =>
    request.type === "get_session_stats" ? { tokens: { total: 42 }, sessionId: "s1" } : {},
  );
  await setModel(client, "openai", "gpt-5");
  await setThinkingLevel(client, "high");
  await compact(client);
  expect(await getSessionStats(client)).toEqual({ tokens: { total: 42 }, sessionId: "s1" });
  expect(requests).toEqual([
    { id: 1, type: "set_model", provider: "openai", modelId: "gpt-5" },
    { id: 2, type: "set_thinking_level", level: "high" },
    { id: 3, type: "compact" },
    { id: 4, type: "get_session_stats" },
  ]);
});

it("fetchCommandTable 报告 reload helper 是否可用但命令表仍隐藏它", async () => {
  const withHelper = respondingClient(() => ({
    commands: [
      { name: "m-pi:reload", source: "extension" },
      { name: "deploy", source: "prompt" },
    ],
  }));
  const table = await fetchCommandTable(withHelper.client);
  expect(table.hasReloadHelper).toBe(true);
  expect(table.commands.map((command) => command.name)).toEqual(["/deploy"]);

  const withoutHelper = respondingClient(() => ({
    commands: [{ name: "deploy", source: "prompt" }],
  }));
  const plain = await fetchCommandTable(withoutHelper.client);
  expect(plain.hasReloadHelper).toBe(false);
  expect(plain.commands.map((command) => command.name)).toEqual(["/deploy"]);
});

it("prompt 模板的 argument-hint 从 frontmatter 读取且不泄露路径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-prompt-"));
  const path = join(dir, "deploy.md");
  writeFileSync(path, "---\ndescription: 发布\nargument-hint: <环境>\n---\n发布说明\n");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  stdin.on("data", (chunk) => {
    const request = JSON.parse(String(chunk)) as Request;
    stdout.write(encodeJsonl({
      id: request.id, type: "response", command: request.type, success: true, data: { commands: [
        { name: "/deploy", source: "prompt", sourceInfo: { path } },
      ] },
    }));
  });

  const commands = await fetchCommands(client);
  expect(commands[0]).toMatchObject({ name: "/deploy", source: "prompt", argumentHint: "<环境>" });
  expect(JSON.stringify(commands)).not.toContain(dir);

  await client.close();
  rmSync(dir, { recursive: true, force: true });
});
