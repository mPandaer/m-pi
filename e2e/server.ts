import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../src/server/app.js";
import type { Config } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { hashPassword } from "../src/server/password.js";
import { modelsJsonPath } from "../src/server/providers/paths.js";
import { loadPiCatalog } from "../src/server/providers/pi-catalog.js";
import { createProviderService } from "../src/server/providers/service.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import { chatProcessEntries, chatProcessEvents, deployChatProcess, STOP_LATE_EVENT_DELAY_MS } from "../tests/fixtures/chat-process.js";
import type { PiLine } from "../src/server/rpc/client.js";

const HOST = "127.0.0.1";
// 缺目录用例另起服务，交由系统分配端口，避免与 Playwright 的共享服务冲突。
const noCatalog = process.env.M_PI_E2E_NO_CATALOG === "1";
const PORT = noCatalog ? 0 : 4173;
const UPSTREAM_PORT = noCatalog ? 0 : 4174;
const PASSWORD = "correct horse battery";
const PROJECT_NAME = "m-pi-e2e-project";
const OPENCODE_MODEL_ID = "e2e-opencode-model";
const STATIC_ROOT = fileURLToPath(new URL("../dist/client", import.meta.url));
const FAKE_PI = fileURLToPath(new URL("../tests/fixtures/fake-pi.mjs", import.meta.url));

if (!existsSync(STATIC_ROOT)) {
  throw new Error(`缺少前端构建产物：${STATIC_ROOT}；请先运行 npm run build:client`);
}

const tempDir = mkdtempSync(join(tmpdir(), "m-pi-e2e-"));
// 共享服务仍用 specs 依赖的固定路径；独立服务不碰该目录。
const PROJECT_PATH = noCatalog ? join(tempDir, PROJECT_NAME) : `/tmp/${PROJECT_NAME}`;
// 假 pi 的每会话历史文件（persistHistory）落在本次运行的临时目录里：
// 既不会与别的运行或真实会话混在一起，也能随 tempDir 一起清掉。
const fakeSessionDir = join(tempDir, "fake-sessions");

/**
 * 同源夹具给的是服务端解析后的 PiLine；场景要写回 pi 的 stdout 形态
 * （`{ type: 事件名, ...data }`），两者必须能往返，否则实时视图收不到事件。
 */
function toPiEvent(line: PiLine): Record<string, unknown> {
  if (line.kind !== "event") throw new Error(`对话夹具里只能有事件，收到 ${line.kind}`);
  return { type: line.name, ...line.data };
}

const DIFF = [
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-const a = 1;",
  "+const a = 2;",
].join("\n");

const deploy = deployChatProcess();
const SAME_SOURCE_PROMPT = "同源对话样例";
const PROCESS_BASH_CALL_ID = "process-bash";
const LONG_HISTORY = Array.from({ length: 205 }, (_, i) => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: `历史消息 ${i + 1}` }] },
}));

/**
 * 假 pi 场景：每个会话一个子进程，所以每种 prompt 用 matchMessage 分流。
 * - 「你好」：流式文本 + bash 工具 + edit diff；
 * - 「执行过程样例」：思考、进度文字、失败工具与最终正文（验证折叠过程）；
 * - 「长时间任务」：先保持运行，稍后完成（用于后台未读）；
 * - 「触发扩展」：挂起 confirm 弹窗，回答后继续输出；
 * - get_commands 同时返回扩展命令与 m-pi:reload helper。
 */
const scenario = {
  version: "1.6.0",
  mutableModelState: true,
  // 让假 pi 像真实 pi 一样把这一轮的会话条目落进会话文件：停止后重开能重建历史。
  persistHistory: true,
  historyDir: fakeSessionDir,
  livenessFile: join(tempDir, "liveness.json"),
  state: {
    sessionFile: join(tempDir, "m-pi-e2e-session.jsonl"),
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
          // 设置页保存后的供应商也应出现在模型选择器里。
          { provider: "e2e-relay", id: "e2e-model", name: "E2E Model" },
        ],
      },
    },
    {
      match: "get_available_thinking_levels",
      repeat: true,
      response: { levels: ["low", "medium", "high"] },
    },
    { match: "set_thinking_level", repeat: true, responseDelayMs: 450 },
    {
      match: "get_session_stats",
      repeat: true,
      response: { contextUsage: { tokens: 4200, contextWindow: 200000, percent: 2.1 } },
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
      matchMessage: "等待强制中断",
      response: { disposition: "accepted" },
      events: [{ type: "agent_start" }],
    },
    {
      match: "prompt",
      matchMessage: "限速流式",
      response: { disposition: "accepted" },
      stream: { count: 200, intervalMs: 25, prefix: "限速流式" },
    },
    {
      match: "prompt",
      matchMessage: "重连流式样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后台流式0 " } },
      ],
      eventStages: [
        { gate: "reconnect", events: [
          { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后台流式79 " } },
        ] },
        { gate: "reconnect-final", events: [
          { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "后台流式0 后台流式79 完成" }] } },
          { type: "agent_settled" },
        ] },
      ],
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
      // handled 扩展独立启动运行，实时与落盘复用同一份调用、结果和正文。
      match: "prompt",
      matchMessage: "/deploy",
      response: { disposition: "handled" },
      events: deploy.events.map(toPiEvent),
      historyEntries: deploy.entries,
    },
    {
      match: "prompt",
      matchMessage: "长对话滚动样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        // 长会话的首轮带一个工具：虚拟列表里也能验证两层展开与折叠。
        {
          type: "tool_execution_end",
          toolCallId: "long-bash",
          toolName: "bash",
          result: { command: "history", stdout: "长会话工具输出", exitCode: 0 },
        },
        ...LONG_HISTORY,
        { type: "agent_settled" },
      ],
    },
    ...[false, true].map((nearTail) => ({
      match: "prompt",
      matchMessage: nearTail ? "触屏虚拟化门槛尾部样例" : "触屏虚拟化门槛样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        ...Array.from({ length: 198 }, (_, i) => ({
          type: "message_end",
          message: { role: "assistant", content: [{
            type: "text",
            text: `门槛历史 ${i + 1}` + (nearTail && i >= 192 ? "\n\n正文段落".repeat(4)
              : i % 3 === 0 ? "\n\n第二段\n\n第三段" : ""),
          }] },
        })),
      ],
      eventStages: [
        { gate: "threshold", events: [
          { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "门槛新增末行" }] } },
          ...(nearTail ? [] : [{ type: "agent_settled" }]),
        ] },
        ...(nearTail ? [{ gate: "threshold-next", events: [
          { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "门槛再次追加末行" }] } },
          { type: "agent_settled" },
        ] }] : []),
      ],
    })),
    {
      match: "prompt",
      matchMessage: "长过程折叠样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        ...Array.from({ length: 24 }, (_, i) => ({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "thinking", thinking: `过程步骤 ${i + 1}` }] },
        })),
        ...LONG_HISTORY,
        { type: "agent_settled" },
      ],
    },
    {
      match: "prompt",
      matchMessage: "底部夹位样例",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        ...LONG_HISTORY,
        { type: "agent_settled" },
        { type: "agent_start" },
        ...Array.from({ length: 24 }, (_, i) => ({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "thinking", thinking: `夹位步骤 ${i + 1}` }] },
        })),
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "夹位前末行" }] } },
      ],
      releaseEvents: "scroll",
      delayedEvents: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "夹位后新增末行" }] } },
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
      // 与单元测试同一份同源夹具：实时事件与 pi 落盘条目来自同一个场景定义，
      // 停止后重建出来的视图才能和实时视图逐项对比。
      match: "prompt",
      matchMessage: SAME_SOURCE_PROMPT,
      response: { disposition: "accepted" },
      events: chatProcessEvents().map(toPiEvent),
      historyEntries: chatProcessEntries(SAME_SOURCE_PROMPT),
    },
    {
      match: "prompt",
      matchMessage: "执行过程样例",
      response: { disposition: "accepted" },
      // 同一个会话里可以重复运行，用来堆出可滚动的普通列表；
      // 每轮的工具调用 id 加后缀，避免归约把多轮工具并成一次。
      repeat: true,
      uniqueToolIds: true,
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "先确认问题。" } },
        { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } },
        { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "先读。" } },
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "toolcall_end",
            contentIndex: 2,
            toolCall: { id: PROCESS_BASH_CALL_ID, name: "bash", arguments: { command: "npm test" } },
          },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "先确认问题。" },
              { type: "text", text: "先读。" },
              { type: "toolCall", id: PROCESS_BASH_CALL_ID, name: "bash", arguments: { command: "npm test" } },
            ],
          },
        },
        {
          type: "tool_execution_start",
          toolCallId: PROCESS_BASH_CALL_ID,
          toolName: "bash",
          args: { command: "npm test" },
        },
        {
          type: "tool_execution_end",
          toolCallId: PROCESS_BASH_CALL_ID,
          toolName: "bash",
          durationMs: 12,
          isError: true,
          result: {
            content: [{ type: "text", text: "tests failed" }],
            details: { command: "npm test", exitCode: 1 },
          },
        },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "修复完成。" } },
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "修复完成。" }], stopReason: "stop" },
        },
        { type: "agent_settled", aborted: false },
      ],
    },
    {
      match: "prompt",
      matchMessage: "等待首字",
      response: { disposition: "accepted" },
      abortSettles: true,
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
      ],
      delayMs: STOP_LATE_EVENT_DELAY_MS,
      delayedEvents: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "迟到的回复" }] } },
        { type: "agent_settled", aborted: false },
      ],
    },
    {
      match: "prompt",
      matchMessage: "工具挂起",
      response: { disposition: "accepted" },
      abortSettles: true,
      events: [
        { type: "agent_start" },
        { type: "tool_execution_start", toolCallId: "hang-tool", toolName: "bash", args: { command: "sleep 60" } },
      ],
      delayMs: STOP_LATE_EVENT_DELAY_MS,
      delayedEvents: [
        { type: "tool_execution_end", toolCallId: "hang-tool", toolName: "bash", result: { command: "sleep 60", exitCode: 0 } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "挂起结束" }] } },
        { type: "agent_settled", aborted: false },
      ],
    },
    ...["即时", "延迟"].map((mode) => ({
      match: "prompt",
      matchMessage: `续发${mode}样例`,
      response: { disposition: "accepted" },
      releaseEvents: "resume",
      events: [{ type: "agent_start" }],
      delayedEvents: [
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "流式" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "回复" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "流式回复" }] } },
        { type: "agent_settled" },
      ],
    })),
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

rmSync(PROJECT_PATH, { recursive: true, force: true });
mkdirSync(PROJECT_PATH, { recursive: true });

const dbDir = join(tempDir, "db");
const logDir = join(tempDir, "logs");
mkdirSync(dbDir, { recursive: true });
mkdirSync(logDir, { recursive: true });
const dbPath = join(dbDir, "m-pi.db");
const scenarioPath = join(tempDir, "scenario.json");
const agentDir = join(tempDir, "agent");
mkdirSync(agentDir, { recursive: true });
const installRoot = join(agentDir, "install");
const piVersion = "1.7.0";
const dataDir = join(installRoot, "releases", piVersion, "node_modules/@earendil-works/pi-ai/dist/providers/data");
const opencodeModel = {
  id: OPENCODE_MODEL_ID,
  name: "E2E OpenCode Model",
  api: "openai-completions",
  contextWindow: 64_000,
};
mkdirSync(dataDir, { recursive: true });
if (!noCatalog) writeFileSync(join(installRoot, "current-version"), `${piVersion}\n`);
writeFileSync(join(dataDir, ".manifest.json"), JSON.stringify({ schemaVersion: 6, files: { "opencode.json": "fixture" } }));
writeFileSync(join(dataDir, "opencode.json"), JSON.stringify({
  [opencodeModel.api]: { [`chat:${opencodeModel.id}`]: opencodeModel },
}));
writeFileSync(join(agentDir, "models-store.json"), JSON.stringify({
  opencode: { models: [{ ...opencodeModel, name: "E2E OpenCode 更新模型" }] },
}));

function writeScenario(livenessIntervalMs = 0): void {
  writeFileSync(scenarioPath, `${JSON.stringify({ ...scenario, livenessIntervalMs }, null, 2)}\n`);
}
writeScenario();
const defaultSubagents = ["explorer", "reviewer"];
function writeSubagentRoster(agents: string[]): void {
  const temp = `${scenario.livenessFile}.tmp`;
  writeFileSync(temp, `${JSON.stringify({
    [scenario.state.sessionId]: { status: "idle", agents: agents.map((agent, index) => ({ id: `a${index + 1}`, agent })) },
  })}\n`);
  renameSync(temp, scenario.livenessFile);
}
writeSubagentRoster(defaultSubagents);
// 预置空的 models.dev 目录缓存，让拉取模型不依赖外网（缺失字段按 pi 默认补齐）。
mkdirSync(join(dbDir, "cache"), { recursive: true });
writeFileSync(
  join(dbDir, "cache", "models-dev.json"),
  `${JSON.stringify({ fetchedAt: new Date().toISOString(), data: {} })}\n`,
);

const config: Config = {
  host: HOST,
  port: PORT,
  password: hashPassword(PASSWORD),
  cookieSecret: randomBytes(32).toString("base64url"),
  // RPC 使用下方的假 pi launcher；目录查找不能回退到 PATH 中的真实 pi。
  piPath: join(tempDir, "pi-not-installed"),
  dbPath,
  logDir,
  secureCookie: false,
  piAgentDir: agentDir,
};

/** e2e 的 pi 可用模型：内置模型 + 测试临时 models.json 里声明的供应商。 */
function availableModels(): Set<string> {
  const available = new Set(["anthropic/claude-sonnet-4", "openai/gpt-5"]);
  try {
    const parsed = JSON.parse(readFileSync(modelsJsonPath(config), "utf8")) as {
      providers?: Record<string, { apiKey?: unknown; models?: Array<{ id?: unknown }> }>;
    };
    for (const [id, provider] of Object.entries(parsed.providers ?? {})) {
      if (id === "opencode" && typeof provider?.apiKey === "string" && provider.apiKey !== "") {
        available.add(`${id}/${OPENCODE_MODEL_ID}`);
      }
      for (const model of provider?.models ?? []) {
        if (typeof model.id === "string" && model.id !== "") {
          available.add(`${id}/${model.id}`);
        }
      }
    }
  } catch {
    // models.json 不存在或不可解析：只返回内置模型，与 pi 的降级行为一致。
  }
  return available;
}

const db = openDatabase(dbPath);
const manager = createSessionManager({
  config,
  db,
  now: () => Date.now(),
  // 保留会话进程的保活通道，浏览器用例通过它接收子代理名单。
  launcher: { path: process.execPath, args: [FAKE_PI, scenarioPath] },
});
manager.markInterruptedOnStartup();
// 探针伪造为「读临时 models.json」：保存回读能看见刚写入的供应商，
// 同时 e2e 不依赖真实 pi 二进制（真实 pi 的集成由手工冒烟覆盖）。
const providerService = createProviderService({
  config,
  manager,
  probe: { probeAvailableModels: async () => availableModels() },
  builtinCatalog: () => loadPiCatalog(config),
});
const app = buildApp({
  config,
  db,
  now: () => Date.now(),
  staticRoot: STATIC_ROOT,
  manager,
  providerService,
});

/**
 * 仅 e2e：模拟连接被服务端断开。浏览器断网（CDP offline）不会关掉已建立的
 * WebSocket，重连路径只能从这里触发；用例据此验证「同页重连、不重复」。
 */
app.get("/api/_e2e/drop-sockets", async () => {
  const server = (app as unknown as { websocketServer: { clients: Set<{ close(): void }> } }).websocketServer;
  let closed = 0;
  for (const client of server.clients) {
    client.close();
    closed += 1;
  }
  return { closed };
});

app.post<{ Params: { id: string; gate: string } }>("/api/_e2e/release/:id/:gate", async (request, reply) => {
  const { id, gate } = request.params;
  if (!/^[a-f0-9-]{36}$/.test(id) || !["scroll", "resume", "reconnect", "reconnect-final", "threshold", "threshold-next"].includes(gate)) return reply.code(400).send();
  writeFileSync(join(fakeSessionDir, `${id}.jsonl.${gate}.release`), "");
  return { released: true };
});

app.post<{ Params: { roster: string } }>("/api/_e2e/subagents/:roster", async (request, reply) => {
  switch (request.params.roster) {
    case "start":
      // 只有子代理用例创建的进程按生产 helper 的节奏重读名单。
      writeScenario(1000);
      writeSubagentRoster(defaultSubagents);
      break;
    case "reset":
      writeScenario();
      writeSubagentRoster(defaultSubagents);
      break;
    case "complete": writeSubagentRoster([]); break;
    case "wide": writeSubagentRoster(["explorer", "reviewer", "implementation-builder", "regression-checker", "documentation-writer"]); break;
    default: return reply.code(400).send();
  }
  return { updated: true };
});

const upstream = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${HOST}:${UPSTREAM_PORT}`);
  if (request.method === "GET" && url.pathname === "/v1/models") {
    const rich = url.searchParams.get("client_version") === "pi";
    if (url.searchParams.get("fixture") === "plain" && url.searchParams.has("client_version")) {
      // 仅显式选择的上游拒绝富清单请求；不带 client_version 才能拉到模型。
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "client_version is not supported" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(rich ? { models: [{
      id: "e2e-model",
      context_window: 234_567,
      max_output_tokens: 32_768,
      input_modalities: ["text", "image"],
      supported_reasoning_levels: ["off", "low", "medium", "high"],
      pricing: { input: 0 },
    }] } : { data: [{ id: "e2e-model" }] }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "你好！" } }],
      }));
    });
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: "not found" } }));
});
await new Promise<void>((resolve, reject) => {
  upstream.once("error", reject);
  upstream.listen(UPSTREAM_PORT, HOST, resolve);
});

const upstreamOrigin = `http://${HOST}:${(upstream.address() as AddressInfo).port}`;
const origin = await app.listen({ host: HOST, port: PORT });
// 供外部工具读取；specs 直接使用固定路径。
writeFileSync(join(tempDir, "project-path.txt"), `${PROJECT_PATH}\n`);
process.stdout.write(`m-pi e2e server: ${origin} (project ${PROJECT_NAME}; upstream ${upstreamOrigin})\n`);

let closing: Promise<void> | undefined;
function shutdown(): Promise<void> {
  closing ??= (async () => {
    try {
      await manager.shutdown();
    } finally {
      try {
        await app.close();
      } finally {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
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
process.send?.({ origin, upstream: upstreamOrigin });
