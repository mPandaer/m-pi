// 仅用于测试的假 pi RPC 进程：按真实 pi 1.7.0 协议输出事件和响应，不参与运行时代码。
// 输入：{ id, type, ...fields }
// 输出：{ id, type: "response", command, success: true, data } 或 success: false + error
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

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

const version = typeof scenario.version === "string" ? scenario.version : "1.6.0";
if (args.includes("--version")) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

const state = scenario.state ?? { sessionFile: "/tmp/fake.jsonl", leafId: null };
const entries = scenario.entries ?? [];
const steps = (Array.isArray(scenario.steps) ? scenario.steps : []).map((step) => ({
  ...step,
  consumed: false,
}));
const exitAfterEvents = scenario.exitAfterEvents === true;
const exitCodeAfterEvents = typeof scenario.exitCodeAfterEvents === "number"
  ? scenario.exitCodeAfterEvents : 1;

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function defaultData(type) {
  switch (type) {
    case "prompt": return { disposition: "handled" };
    case "get_state": return state;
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
  if (step.matchMessage === undefined) return true;
  const message = command.message;
  return typeof message === "string" && message.includes(step.matchMessage);
}

function handleCommand(command) {
  recordCall(command);
  const step = steps.find((candidate) => matchesStep(candidate, command));
  if (step !== undefined && step.repeat !== true) step.consumed = true;
  // 真实 pi 的 prompt 在事件之前就返回 disposition；默认仍按「事件先、响应后」输出。
  const responseFirst = step?.responseFirst === true;
  const response = responseLine(command, step);
  // `responseDelayMs` 把响应推迟写回，用来观察「重建进行中」这类窗口。
  const responseDelayMs = typeof step?.responseDelayMs === "number" ? step.responseDelayMs : 0;
  const deferredResponse = responseDelayMs > 0 && response !== null;
  const lines = [];
  if (!deferredResponse && responseFirst && response !== null) lines.push(response);
  for (const raw of step?.rawLines ?? []) lines.push(raw);
  for (const event of step?.events ?? []) lines.push(JSON.stringify(event));
  if (!deferredResponse && !responseFirst && response !== null) lines.push(response);
  if (deferredResponse) {
    setTimeout(() => { process.stdout.write(`${response}\n`); }, responseDelayMs);
  }
  // `oneChunk` 把响应与事件写进同一次 write，模拟它们落在同一个 stdout 数据块里。
  if (step?.oneChunk === true) {
    if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
  } else {
    for (const line of lines) process.stdout.write(`${line}\n`);
  }

  // 只在带事件的步骤（如 prompt 崩溃场景）后退出；普通的 get_state 等仍正常响应。
  const events = step?.events ?? [];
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
        writeLine({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: streamed }] },
        });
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

  // 可选延迟事件：用于「会话在后台继续运行后完成」这类端到端场景。
  const delayed = step?.delayedEvents ?? [];
  if (delayed.length > 0) {
    const delayMs = typeof step.delayMs === "number" ? step.delayMs : 0;
    setTimeout(() => {
      for (const event of delayed) writeLine(event);
      if (exitAfterEvents) process.stdout.write("", () => process.exit(exitCodeAfterEvents));
    }, delayMs);
  }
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
