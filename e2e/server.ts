import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../src/server/app.js";
import type { Config } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { hashPassword } from "../src/server/password.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const HOST = "127.0.0.1";
const PORT = 4173;
const PASSWORD = "correct horse battery";
// 控制器裁决：固定项目路径，specs 直接填入该路径。
const PROJECT_PATH = "/tmp/m-pi-e2e-project";
const PROJECT_NAME = "m-pi-e2e-project";
const STATIC_ROOT = fileURLToPath(new URL("../dist/client", import.meta.url));
const FAKE_PI = fileURLToPath(new URL("../tests/fixtures/fake-pi.mjs", import.meta.url));

const DIFF = [
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-const a = 1;",
  "+const a = 2;",
].join("\n");

/**
 * 假 pi 场景：每个会话一个子进程，所以每种 prompt 用 matchMessage 分流。
 * - 「你好」：流式文本 + bash 工具 + edit diff；
 * - 「长时间任务」：先保持运行，稍后完成（用于后台未读）；
 * - 「触发扩展」：挂起 confirm 弹窗，回答后继续输出；
 * - get_commands 同时返回扩展命令与 m-pi:reload helper。
 */
const scenario = {
  version: "1.6.0",
  state: {
    sessionFile: join(tmpdir(), "m-pi-e2e-session.jsonl"),
    leafId: null,
    sessionId: "e2e-session",
    model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" },
    thinkingLevel: "low",
    isStreaming: false,
    isCompacting: false,
  },
  entries: [],
  steps: [
    {
      match: "get_commands",
      response: {
        commands: [
          { name: "m-pi:reload", source: "extension" },
          { name: "/deploy", source: "extension", description: "部署到测试环境" },
          { name: "/review", source: "prompt", description: "审查当前改动" },
        ],
      },
    },
    {
      match: "get_available_models",
      repeat: true,
      response: {
        models: [
          { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
          { provider: "openai", id: "gpt-5", name: "GPT-5" },
        ],
      },
    },
    {
      match: "get_available_thinking_levels",
      repeat: true,
      response: { levels: ["low", "medium", "high"] },
    },
    {
      match: "prompt",
      matchMessage: "长时间任务",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后台" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "运行" } },
      ],
      delayMs: 1500,
      delayedEvents: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "后台运行完成" }] } },
        { type: "agent_settled" },
      ],
    },
    {
      match: "prompt",
      matchMessage: "限速流式",
      response: { disposition: "accepted" },
      stream: { count: 200, intervalMs: 25, prefix: "限速流式" },
    },
    {
      match: "prompt",
      matchMessage: "后台流式",
      response: { disposition: "accepted" },
      stream: { count: 80, intervalMs: 25, prefix: "后台流式" },
    },
    {
      match: "prompt",
      matchMessage: "触发扩展",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "等待确认" } },
        {
          type: "extension_ui_request",
          id: "ext-1",
          method: "confirm",
          title: "需要确认",
          message: "请确认扩展操作",
        },
      ],
    },
    {
      match: "prompt",
      matchMessage: "/deploy",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "部署命令已收到" }] } },
        { type: "agent_settled" },
      ],
    },
    {
      match: "prompt",
      matchMessage: "长对话滚动样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        ...Array.from({ length: 205 }, (_, i) => ({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `历史消息 ${i + 1}` }] },
        })),
        { type: "agent_settled" },
      ],
    },
    {
      match: "prompt",
      matchMessage: "滚动样式样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: [
          "prose-" + "x".repeat(225), "", "```text", "short code", "```", "", "```text", "long code " + "x".repeat(180), "```", "",
          "| 标题 | 内容 |", "| --- | --- |", "| 宽表格 | " + "x".repeat(180) + " |",
        ].join("\n") }] } },
        { type: "tool_execution_end", toolCallId: "scroll-bash", toolName: "bash", result: { command: "输出样例", stdout: "long log " + "x".repeat(180), exitCode: 0 } },
        { type: "tool_execution_end", toolCallId: "scroll-edit", toolName: "edit", result: { path: "wide.ts", diff: "@@ -1 +1 @@\n-old\n+long diff " + "x".repeat(180) } },
        { type: "agent_settled" },
      ],
    },
    {
      match: "prompt",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "流式" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "回复" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "流式回复" }] } },
        { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" },
        {
          type: "tool_execution_end",
          toolCallId: "bash-1",
          toolName: "bash",
          result: { command: "npm test", stdout: "tests passed", exitCode: 0, durationMs: 42 },
        },
        { type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit" },
        {
          type: "tool_execution_end",
          toolCallId: "edit-1",
          toolName: "edit",
          result: { path: "src/a.ts", diff: DIFF },
        },
        { type: "agent_settled" },
      ],
    },
    {
      match: "extension_ui_response",
      response: {},
      events: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "等待确认" }] } },
        { type: "notify", message: "扩展已确认" },
        { type: "agent_settled" },
      ],
    },
  ],
};

if (!existsSync(STATIC_ROOT)) {
  throw new Error(`缺少前端构建产物：${STATIC_ROOT}；请先运行 npm run build:client`);
}

rmSync(PROJECT_PATH, { recursive: true, force: true });
mkdirSync(PROJECT_PATH, { recursive: true });

const tempDir = mkdtempSync(join(tmpdir(), "m-pi-e2e-"));
const dbDir = join(tempDir, "db");
const logDir = join(tempDir, "logs");
mkdirSync(dbDir, { recursive: true });
mkdirSync(logDir, { recursive: true });
const dbPath = join(dbDir, "m-pi.db");
const scenarioPath = join(tempDir, "scenario.json");
writeFileSync(scenarioPath, `${JSON.stringify(scenario, null, 2)}\n`);

const config: Config = {
  host: HOST,
  port: PORT,
  password: hashPassword(PASSWORD),
  cookieSecret: randomBytes(32).toString("base64url"),
  piPath: "pi",
  dbPath,
  logDir,
  secureCookie: false,
};

const db = openDatabase(dbPath);
const manager = createSessionManager({
  config,
  db,
  now: () => Date.now(),
  launcher: { path: process.execPath, args: [FAKE_PI, scenarioPath] },
});
manager.markInterruptedOnStartup();
const app = buildApp({
  config,
  db,
  now: () => Date.now(),
  staticRoot: STATIC_ROOT,
  manager,
});

await app.listen({ host: HOST, port: PORT });
// 供外部工具读取；specs 直接使用固定路径。
writeFileSync(join(tempDir, "project-path.txt"), `${PROJECT_PATH}\n`);
process.stdout.write(`m-pi e2e server: http://${HOST}:${PORT} (project ${PROJECT_NAME})\n`);

let closing: Promise<void> | undefined;
function shutdown(): Promise<void> {
  closing ??= (async () => {
    try {
      await manager.shutdown();
    } finally {
      try {
        await app.close();
      } finally {
        db.close();
        rmSync(tempDir, { recursive: true, force: true });
        rmSync(PROJECT_PATH, { recursive: true, force: true });
      }
    }
  })();
  return closing;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().catch(() => undefined).finally(() => process.exit(0));
  });
}
