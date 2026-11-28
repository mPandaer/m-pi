// 仅用于测试的假 pi RPC 进程：按场景输出事件和响应，不参与运行时代码。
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

// 场景提供 callsFile 时，把每条收到的命令追加成一行 {"method":..., "params":...}。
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
  appendFileSync(callsFile, `${JSON.stringify({
    method: command.method,
    params: command.params ?? null,
  })}\n`);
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

function defaultResult(method) {
  if (method === "prompt") return { disposition: "handled" };
  if (method === "get_state") return state;
  if (method === "get_entries") return { entries, leafId: state.leafId ?? null };
  if (method === "get_commands") return { commands: [] };
  return {};
}

function matchesStep(step, command) {
  if (step.consumed || step.match !== command.method) return false;
  if (step.matchMessage === undefined) return true;
  const message = command.params?.message;
  return typeof message === "string" && message.includes(step.matchMessage);
}

function handleCommand(command) {
  recordCall(command);
  const step = steps.find((candidate) => matchesStep(candidate, command));
  if (step !== undefined && step.repeat !== true) step.consumed = true;
  for (const raw of step?.rawLines ?? []) process.stdout.write(`${raw}\n`);
  for (const event of step?.events ?? []) writeLine(event);
  const result = step?.response !== undefined ? step.response : defaultResult(command.method);
  const error = step?.error;
  if (typeof error === "string") writeLine({ id: command.id, error });
  else writeLine({ id: command.id, result });

  // 只在带事件的步骤（如 prompt 崩溃场景）后退出；普通的 get_state 等仍正常响应。
  const events = step?.events ?? [];
  if (exitAfterEvents && events.length > 0) {
    process.stdout.write("", () => process.exit(exitCodeAfterEvents));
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
