// 仅用于测试的假 pi RPC 进程：按真实 pi 1.7.0 协议输出事件和响应，不参与运行时代码。
// 输入：{ id, type, ...fields }
// 输出：{ id, type: "response", command, success: true, data } 或 success: false + error
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const args = process.argv.slice(2);
const scenarioPath = args[0];

let scenario = {};
if (scenarioPath !== undefined && !scenarioPath.startsWith("--")) {
  try {
    scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  } catch {
    scenario = {};
  }
}

// 场景提供 callsFile 时，把每条收到的命令追加成一行 {"method": type, "params": fields}。
// 相对路径按场景文件所在目录解析，便于测试把记录文件放在临时目录里。
const callsFile = typeof scenario.callsFile === "string" && scenario.callsFile !== ""
  ? (isAbsolute(scenario.callsFile)
    ? scenario.callsFile
    : resolve(
      scenarioPath !== undefined && !scenarioPath.startsWith("--")
        ? dirname(scenarioPath)
        : process.cwd(),
      scenario.callsFile,
    ))
  : null;

function recordCall(command) {
  if (callsFile === null) return;
  const { type, id, ...fields } = command;
  const params = { ...fields };
  // 普通命令的 id 是客户端生成的数字请求号，不属于语义参数；扩展回答的 id 是
  // 对应扩展请求的字符串 id，保留下来供断言。
  if (type === "extension_ui_response" && typeof id === "string") params.id = id;
  appendFileSync(callsFile, `${JSON.stringify({ method: type, params })}\n`);
}

// 场景提供 promptsFile 时，把每条收到的 prompt 的 message 追加成一行。
// 供排队测试按进程记录已发出的 prompt，用 waitForPrompt(n) 等它到达。
const promptsFile = typeof scenario.promptsFile === "string" && scenario.promptsFile !== ""
  ? (isAbsolute(scenario.promptsFile)
    ? scenario.promptsFile
    : resolve(
      scenarioPath !== undefined && !scenarioPath.startsWith("--")
        ? dirname(scenarioPath)
        : process.cwd(),
      scenario.promptsFile,
    ))
  : null;

function recordPrompt(command) {
  if (promptsFile === null || command.type !== "prompt") return;
  appendFileSync(promptsFile, `${JSON.stringify({ message: command.message })}\n`);
}

const version = typeof scenario.version === "string" ? scenario.version : "1.6.0";
if (args.includes("--version")) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

const state = scenario.state ?? { sessionFile: "/tmp/fake.jsonl", leafId: null };
const entries = scenario.entries ?? [];

// 场景显式开启时，把这一轮的完整会话条目追加到 `<--session 文件>.history.jsonl`，
// 重启进程后读回：模拟 pi 自己的 JSONL 会话文件，用来测试停止、重开后的历史重建。
// 条目形态与 pi 一致：用户消息、助手消息、toolResult；默认目录按临时目录，场景可指定。
const persistHistory = scenario.persistHistory === true;
const historyDir = typeof scenario.historyDir === "string" && scenario.historyDir !== ""
  ? scenario.historyDir
  : join(tmpdir(), "m-pi-fake-sessions");
const sessionIndex = args.indexOf("--session");
const sessionFileArg = sessionIndex >= 0 ? args[sessionIndex + 1] : undefined;
const sessionIdIndex = args.indexOf("--session-id");
const sessionIdArg = sessionIdIndex >= 0 ? args[sessionIdIndex + 1] : undefined;
// 每个会话一个会话文件：创建时按 --session-id 命名，重开时沿用 --session 路径。
const sessionFilePath = persistHistory
  ? sessionFileArg
    ?? (sessionIdArg !== undefined ? join(historyDir, `${sessionIdArg}.jsonl`) : undefined)
  : undefined;
const historyFile = sessionFilePath !== undefined ? `${sessionFilePath}.history.jsonl` : null;
if (historyFile !== null) mkdirSync(dirname(historyFile), { recursive: true });
if (historyFile !== null && existsSync(historyFile)) {
  for (const [index, line] of readFileSync(historyFile, "utf8").split("\n").entries()) {
    if (line.trim() === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      // 夹具自己写的记录损坏说明夹具或被测代码有问题，直接让测试失败。
      process.stderr.write(`假 pi 历史记录损坏（${historyFile}:${index + 1}）：${String(error)}\n`);
      process.exit(1);
    }
    entries.push(parsed);
  }
}

// 只有 persistHistory 场景才把消息累计进 entries：其他场景的 entries 由测试预置，
// 写入会改变 get_entries 的返回并破坏既有断言。
function appendHistory(entry) {
  if (historyFile === null) return;
  entries.push(entry);
  appendFileSync(historyFile, `${JSON.stringify(entry)}\n`);
  // 图片 HTTP 接口按 get_state 报告的会话文件路径读字节；把同一份条目镜像到那里，
  // 否则报告路径（sessionFilePath）里没有历史，按需取图会 404。
  if (sessionFilePath !== undefined && sessionFilePath !== historyFile) {
    appendFileSync(sessionFilePath, `${JSON.stringify(entry)}\n`);
  }
}

// 同源场景提供完整的一轮 pi 条目，接到已有历史后重编号，保持会话内 id 唯一。
function appendFixtureHistory(historyEntries, runTag, distinctToolIds) {
  for (const source of historyEntries) {
    const { id: _id, parentId: _parent, ...entry } = distinctToolIds ? uniqueToolIds(source, runTag) : source;
    appendHistory({ ...entry, id: `history-${entries.length + 1}`, parentId: entries.at(-1)?.id ?? null });
  }
}

/**
 * 每轮工具调用改写成带轮次后缀的 id：同一会话重复跑同一场景时，
 * 归约器按 `toolCallId` 合并，复用 id 会把两轮的工具并成一次。
 */
function uniqueToolIds(value, runTag) {
  if (Array.isArray(value)) return value.map((item) => uniqueToolIds(item, runTag));
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = key === "toolCallId" && typeof item === "string"
      ? `${item}-${runTag}`
      : uniqueToolIds(item, runTag);
  }
  // 工具调用有两种形状：message_end 内容块的 `type: "toolCall"`，
  // 以及流式 `toolcall_end` 里的 `{ id, name, arguments }`。两处必须同步改写，
  // 否则同一次调用会有两个 id，实时视图里出现两张工具卡。
  const isToolCall = (out.type === "toolCall" || (out.name !== undefined && out.arguments !== undefined))
    && typeof out.id === "string";
  if (isToolCall) out.id = `${out.id}-${runTag}`;
  return out;
}

/** pi 落盘的条目：用户消息、助手消息与工具结果各一条。 */
function recordEvent(event) {
  if (event.type === "message_end") {
    const message = event.message;
    if (message === null || typeof message !== "object") return;
    if (message.role !== "assistant" && message.role !== "user") return;
    appendHistory({ id: `history-${entries.length + 1}`, type: "message", message });
    return;
  }
  if (event.type !== "tool_execution_end") return;
  const result = event.result ?? {};
  const content = Array.isArray(result.content)
    ? result.content
    : typeof result.stdout === "string" || typeof result.text === "string"
      ? [{ type: "text", text: result.stdout ?? result.text }]
      : [];
  const { content: _ignored, ...details } = result;
  appendHistory({
    id: `history-${entries.length + 1}`,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content,
      details: result.details ?? details,
      isError: event.isError === true,
    },
  });
}
const steps = (Array.isArray(scenario.steps) ? scenario.steps : []).map((step) => ({
  ...step,
  consumed: false,
}));
const exitAfterEvents = scenario.exitAfterEvents === true;
const exitCodeAfterEvents = typeof scenario.exitCodeAfterEvents === "number"
  ? scenario.exitCodeAfterEvents : 1;

function openLivenessSocket() {
  if (process.env.M_PI_LIVENESS_FD !== "3" || scenario.liveness === false) return;
  try {
    return new Socket({ fd: 3 });
  } catch {
    // 继承来的环境变量可能没有对应的 socket/pipe。
    return;
  }
}

const socket = openLivenessSocket();
if (socket) {
  socket.on("error", () => socket.destroy());
  const sample = () => {
    try {
      return JSON.parse(readFileSync(scenario.livenessFile, "utf8"))[state.sessionId ?? args[args.indexOf("--session-id") + 1]] ?? {};
    } catch {
      return {};
    }
  };
  let lastPublished;
  const publish = ({ status, agents }, id, reply = status ?? "idle") => {
    if (socket.destroyed) return;
    const payload = { version: 1, status: reply, agents: Array.isArray(agents) ? agents : [] };
    const key = JSON.stringify(payload);
    // 回复必须发出；定时帧按最后一次发布的状态和名单去重，不比较探针 id。
    if (id === undefined && key === lastPublished) return;
    lastPublished = key;
    socket.write((id === undefined ? key : JSON.stringify({ ...payload, id })) + "\n");
  };
  publish(sample());
  if (scenario.livenessIntervalMs > 0) {
    const timer = setInterval(() => publish(sample()), scenario.livenessIntervalMs);
    timer.unref();
    socket.once("close", () => clearInterval(timer));
  }
  let input = "";
  socket.setEncoding("utf8").on("data", (chunk) => {
    input += chunk;
    const lines = input.split("\n");
    input = lines.pop();
    for (const line of lines) {
      const { id } = JSON.parse(line);
      const { reply, delay = 0 } = sample();
      if (scenario.livenessCallsFile) appendFileSync(scenario.livenessCallsFile, "probe\n");
      if (reply === "missing") continue;
      const respond = () => publish(sample(), id, reply);
      if (delay > 0) setTimeout(respond, delay);
      else respond();
    }
  });
  socket.unref();
}

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function defaultData(type) {
  switch (type) {
    case "prompt": return { disposition: "handled" };
    case "get_state":
      return sessionFilePath === undefined ? state : { ...state, sessionFile: sessionFilePath };
    case "get_entries": return { entries, leafId: state.leafId ?? null };
    case "get_commands": return { commands: [] };
    case "get_available_models": return { models: [] };
    case "get_available_thinking_levels": return { levels: [] };
    case "get_session_stats": return {};
    case "export_html": return {};
    default: return {};
  }
}

// 扩展 UI 回答不产生命令响应：真实 pi 只解析挂起的请求。
function responseLine(command, step) {
  if (command.type === "extension_ui_response") return null;
  const error = step?.error;
  if (typeof error === "string") {
    return JSON.stringify({ id: command.id, type: "response", command: command.type, success: false, error });
  }
  const data = step?.response !== undefined ? step.response : defaultData(command.type);
  return JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data });
}

function matchesStep(step, command) {
  if (step.consumed || step.match !== command.type) return false;
  if (step.requiresImages === true && !(command.images?.length > 0)) return false;
  if (step.matchMessage === undefined) return true;
  const message = command.message;
  return typeof message === "string" && message.includes(step.matchMessage);
}

// 步骤可用 abortSettles 指定：收到 abort 就立刻发出确认，模拟 pi 完成中止。
let activePromptStep = null;

function handleCommand(command) {
  recordCall(command);
  recordPrompt(command);
  if (command.type === "abort" && activePromptStep?.abortSettles === true) {
    writeLine({ type: "agent_settled", aborted: true });
    activePromptStep = null;
  }
  const step = steps.find((candidate) => matchesStep(candidate, command));
  if (step !== undefined && step.repeat !== true) step.consumed = true;
  if (scenario.mutableModelState === true && step?.error === undefined) {
    if (command.type === "set_model") {
      state.model = scenario.models?.find(({ provider, id }) => provider === command.provider && id === command.modelId)
        ?? { provider: command.provider, id: command.modelId };
    }
    if (command.type === "set_thinking_level") state.thinkingLevel = command.level;
  }
  if (command.type === "prompt") activePromptStep = step ?? null;
  // 用户消息只在 pi 真的把这一轮交给 agent 时落盘：扩展处理（handled）不写会话文件。
  const disposition = step?.response?.disposition ?? defaultData("prompt").disposition;
  const runsAgent = (step?.events?.length ?? 0) > 0 || step?.stream !== undefined
    || (step?.delayedEvents?.length ?? 0) > 0;
  // 每轮一个唯一后缀：同一会话重复跑同一场景时，工具调用 id 不能复用。
  const runTag = entries.length;
  const promptEvents = typeof command.message === "string" && step?.uniqueToolIds === true
    ? step.events.map((event) => uniqueToolIds(event, runTag))
    : step?.events ?? [];
  const fixtureHistory = step?.historyEntries;
  const promptImages = Array.isArray(command.images) ? command.images : [];
  const userContent = command.type === "prompt" && typeof command.message === "string"
    ? [
        { type: "text", text: command.message },
        ...promptImages.map((image) => ({ type: "image", mimeType: image.mimeType, data: image.data })),
      ]
    : undefined;
  let userEntry;
  if (fixtureHistory !== undefined) {
    appendFixtureHistory(fixtureHistory, runTag, step?.uniqueToolIds === true);
  } else if (command.type === "prompt" && typeof command.message === "string"
    && (command.message !== "" || promptImages.length > 0)
    && (disposition === "started" || disposition === "accepted") && runsAgent) {
    userEntry = {
      id: `history-${entries.length + 1}`,
      type: "message",
      message: { role: "user", content: userContent, timestamp: Date.now() },
    };
    if (promptImages.length === 0) appendHistory(userEntry);
  }
  // 真实 pi 的 prompt 在事件之前就返回 disposition；默认仍按「事件先、响应后」输出。
  const responseFirst = step?.responseFirst === true;
  const response = responseLine(command, step);
  // 无 persistHistory 时仍可用 state.sessionFile 作响应与事件的放行文件基址。
  const gateBasePath = sessionFilePath ?? (typeof state.sessionFile === "string" ? state.sessionFile : undefined);
  const responseDelayMs = typeof step?.responseDelayMs === "number" ? step.responseDelayMs : 0;
  const responseGate = typeof step?.responseGate === "string" && gateBasePath !== undefined
    ? `${gateBasePath}.${step.responseGate}.release`
    : undefined;
  const deferredResponse = response !== null && (responseDelayMs > 0 || responseGate !== undefined);
  const lines = [];
  if (!deferredResponse && responseFirst && response !== null) lines.push(response);
  for (const raw of step?.rawLines ?? []) lines.push(raw);
  for (const event of promptEvents) {
    lines.push(JSON.stringify(event));
    if (fixtureHistory === undefined) recordEvent(event);
    if (userEntry !== undefined && promptImages.length > 0 && event.type === "agent_start") {
      lines.push(JSON.stringify({ type: "message_start", message: userEntry.message }));
      lines.push(JSON.stringify({ type: "message_end", message: userEntry.message }));
      if (step?.oneChunk !== true) {
        process.stdout.write(`${lines.splice(0).join("\n")}\n`);
      }
      appendHistory(userEntry);
      if (step?.emitUserEntryAppended === true) {
        lines.push(JSON.stringify({ type: "entry_appended", entry: userEntry }));
      }
      userEntry = undefined;
    }
  }

  if (!deferredResponse && !responseFirst && response !== null) lines.push(response);
  if (deferredResponse) {
    const reply = () => { process.stdout.write(`${response}\n`); };
    if (responseGate !== undefined) {
      whenReleased(responseGate, reply);
    } else {
      setTimeout(reply, responseDelayMs);
    }
  }
  // `oneChunk` 把响应与事件写进同一次 write，模拟它们落在同一个 stdout 数据块里。
  if (step?.oneChunk === true) {
    if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
  } else {
    for (const line of lines) process.stdout.write(`${line}\n`);
  }

  // 只在带事件的步骤（如 prompt 崩溃场景）后退出；普通的 get_state 等仍正常响应。
  const events = promptEvents;
  if (exitAfterEvents && events.length > 0) {
    process.stdout.write("", () => process.exit(exitCodeAfterEvents));
  }

  // 可选流式输出：按固定间隔发 text_delta，最后 message_end + agent_settled。
  const stream = step?.stream;
  if (stream !== null && typeof stream === "object") {
    writeLine({ type: "agent_start" });
    writeLine({ type: "message_start", message: { role: "assistant", content: [] } });
    const count = Number(stream.count ?? 40);
    const intervalMs = Number(stream.intervalMs ?? 25);
    const prefix = typeof stream.prefix === "string" ? stream.prefix : "字";
    let streamed = "";
    let index = 0;
    const timer = setInterval(() => {
      if (index >= count) {
        clearInterval(timer);
        const end = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: streamed }] } };
        writeLine(end);
        if (fixtureHistory === undefined) recordEvent(end);
        writeLine({ type: "agent_settled" });
        return;
      }
      const delta = `${prefix}${index} `;
      streamed += delta;
      writeLine({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
      });
      index += 1;
    }, intervalMs);
    timer.unref?.();
  }

  // 可选延迟事件：同一会话的多个阶段可以分别由文件屏障放行。
  const emitDelayed = (delayed) => {
    for (const event of delayed) {
      writeLine(event);
      if (fixtureHistory === undefined) recordEvent(event);
    }
    if (exitAfterEvents) process.stdout.write("", () => process.exit(exitCodeAfterEvents));
  };
  const stages = step?.eventStages ?? [{ gate: step?.releaseEvents, events: step?.delayedEvents ?? [] }];
  for (const { gate, events } of stages) {
    if (events.length === 0) continue;
    if (typeof gate === "string" && gateBasePath !== undefined) {
      whenReleased(`${gateBasePath}.${gate}.release`, () => emitDelayed(events));
    } else {
      const delayMs = typeof step.delayMs === "number" ? step.delayMs : 0;
      setTimeout(() => emitDelayed(events), delayMs).unref();
    }
  }
}

function whenReleased(path, run) {
  const poll = setInterval(() => {
    if (!existsSync(path)) return;
    clearInterval(poll);
    run();
  }, 10);
  poll.unref();
}

let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
  for (;;) {
    const lf = pending.indexOf(0x0a);
    if (lf < 0) return;
    const line = pending.subarray(0, lf).toString("utf8");
    pending = pending.subarray(lf + 1);
    try {
      handleCommand(JSON.parse(line.endsWith("\r") ? line.slice(0, -1) : line));
    } catch {
      // 非法行按协议错误忽略，不结束进程。
    }
  }
});
