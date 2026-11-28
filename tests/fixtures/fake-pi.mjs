// 仅用于测试的假 pi RPC 进程：按场景输出事件和响应，不参与运行时代码。
import { readFileSync } from "node:fs";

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

function handleCommand(command) {
  const step = steps.find((candidate) => !candidate.consumed && candidate.match === command.method);
  if (step !== undefined) step.consumed = true;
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
