/**
 * 隔离的真实 pi 冒烟。
 *
 * 默认使用临时 HOME，不读写真实的 `~/.pi/agent`：
 * - 临时 HOME 中放置冒烟扩展与提示词模板；
 * - 通过 `-e` 加载生产用的 `extensions/m-pi-helper.js`（提供 `/m-pi:reload`）；
 * - 依次验证扩展命令、confirm 交互、`/m-pi:reload`、`export_html` 与 abort 后退出。
 *
 * `--model` 使用真实 HOME 的 provider 配置做一次真实模型调用，验证 bash 工具、
 * 助手文本与 abort 后 settled；会话存储仍写在临时目录。
 *
 * 运行：npx tsx scripts/smoke-pi.ts [--model]
 * 可用环境变量 M_PI_PI_PATH 指定 pi 路径；默认使用 ~/.pi/agent/bin/pi，找不到时用 PATH 里的 pi。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { classifyRpcLine } from "../src/server/rpc/client.js";
import { closePi, helperExtensionPath, spawnPi, type PiProcess } from "../src/server/rpc/process.js";

const execFileAsync = promisify(execFile);
const STEP_TIMEOUT_MS = 30_000;
const MODEL_TIMEOUT_MS = 120_000;
const ABORT_SETTLE_MS = 5_000;

export interface SmokeArgs {
  model: boolean;
}

/** 解析冒烟参数。目前只支持 `--model`。 */
export function parseSmokeArgs(argv: string[]): SmokeArgs {
  return { model: argv.includes("--model") };
}

/** pi < 1.6 无法保证冒烟所需的 RPC 与扩展能力，应打印 SKIP 并退出 0。 */
export function shouldRun(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 6);
}

interface SmokeEvent {
  name: string;
  data: Record<string, unknown>;
  at: number;
}

interface RunState {
  rawLines: string[];
  events: SmokeEvent[];
  ui: Array<{ request: Record<string, unknown> }>;
  exit: { code: number | null; signal: NodeJS.Signals | null } | null;
}

interface CommandsData {
  commands: Array<{ name: string; description?: string; source: string }>;
}

interface PromptData {
  disposition: string;
}

interface ExportData {
  path: string;
}

interface LastAssistantTextData {
  text: string | null;
}

class SmokeFailure extends Error {
  readonly detail: string | undefined;

  constructor(message: string, detail?: string) {
    super(message);
    this.name = "SmokeFailure";
    this.detail = detail;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(state: RunState): string {
  const lines = state.rawLines.slice(-80);
  const events = state.events.slice(-40).map((event) => event.name).join(", ");
  return [
    "--- 最近 RPC 输出 ---",
    ...lines,
    `--- 最近事件 --- ${events}`,
  ].join("\n");
}

function ensure(condition: unknown, message: string, state: RunState): asserts condition {
  if (!condition) throw new SmokeFailure(message, describe(state));
}

async function waitUntil<T>(
  check: () => T | undefined,
  label: string,
  timeoutMs: number,
  state: RunState,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new SmokeFailure(`等待超时（${timeoutMs}ms）：${label}`, describe(state));
}

function resolvePiPath(): string {
  const fromEnv = process.env.M_PI_PI_PATH;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const managed = join(homedir(), ".pi", "agent", "bin", "pi");
  return existsSync(managed) ? managed : "pi";
}

async function readPiVersion(piPath: string): Promise<string> {
  const { stdout } = await execFileAsync(piPath, ["--version"]);
  const found = stdout.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  if (found === undefined) throw new Error(`无法解析 pi 版本：${stdout.trim()}`);
  return found;
}

/**
 * 隔离环境：临时 HOME + 关闭 pi.dev 网络请求，并移除 provider 凭据与目录覆盖，
 * 避免隔离冒烟意外调用真实模型或读写真实 agent 目录。
 */
function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PI_OFFLINE: "1" };
  delete env.PI_CODING_AGENT_DIR;
  delete env.PI_CODING_AGENT_SESSION_DIR;
  for (const key of Object.keys(env)) {
    if (key.endsWith("_API_KEY")) delete env[key];
  }
  return env;
}

function writeSmokeExtension(home: string): void {
  const path = join(home, ".pi/agent/extensions/smoke.js");
  writeFileSync(path, `export default function (pi) {
  pi.registerCommand("smoke:confirm", {
    description: "m-pi 隔离冒烟确认",
    handler: async (_args, ctx) => {
      const confirmed = await ctx.ui.confirm("m-pi smoke", "确认隔离冒烟？");
      ctx.ui.notify(confirmed ? "confirmed" : "cancelled", "info");
    },
  });
}
`);
}

function writeTemplate(home: string, name: string, description: string): void {
  const path = join(home, `.pi/agent/prompts/${name}.md`);
  writeFileSync(path, [
    "---",
    `description: ${description}`,
    'argument-hint: "[focus]"',
    "---",
    `${description}正文：\${1:-无}`,
    "",
  ].join("\n"));
}

/**
 * 预置一个最小的会话文件再以 `--session` 打开。
 *
 * pi 拒绝导出不存在或空的会话文件；隔离冒烟没有 provider 配置，不能靠发送消息
 * 生成会话，因此先写一个合法的 header + 一条问答，再让 pi 打开它。文件位于临时
 * 目录，冒烟结束随临时目录一起删除。
 */
function writeSeedSession(dir: string, cwd: string): string {
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
  const now = Date.now();
  const header = {
    type: "session", version: 3, id, timestamp: new Date(now).toISOString(), cwd,
  };
  const user = {
    type: "message", id: "a1b2c3d4", parentId: null, timestamp: new Date(now + 1000).toISOString(),
    message: { role: "user", content: "m-pi smoke conversation", timestamp: now + 1000 },
  };
  const assistant = {
    type: "message", id: "b2c3d4e5", parentId: "a1b2c3d4", timestamp: new Date(now + 2000).toISOString(),
    message: {
      role: "assistant", content: [{ type: "text", text: "m-pi smoke ok" }],
      api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5",
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop", timestamp: now + 2000,
    },
  };
  writeFileSync(path, [header, user, assistant].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return path;
}

function createRecorder(state: RunState): (line: string) => void {
  return (line: string): void => {
    state.rawLines.push(line);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const decoded = classifyRpcLine(value);
    if (decoded.kind === "event") {
      state.events.push({ name: decoded.name, data: decoded.data, at: Date.now() });
    } else if (decoded.kind === "extension") {
      state.ui.push({ request: decoded.request });
    }
  };
}

function commandNames(result: CommandsData): string {
  return result.commands.map((command) => command.name).join(", ");
}

function hasCommand(result: CommandsData, name: string): boolean {
  return result.commands.some((command) => command.name === name);
}

async function runIsolated(piPath: string): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "m-pi-smoke-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const logs = join(root, "logs");
  const logPath = join(logs, "pi.log");
  mkdirSync(join(home, ".pi/agent/extensions"), { recursive: true });
  mkdirSync(join(home, ".pi/agent/prompts"), { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeSmokeExtension(home);
  writeTemplate(home, "smoke-template", "m-pi 隔离冒烟模板");
  const sessionPath = writeSeedSession(join(logs, "sessions"), project);

  const state: RunState = { rawLines: [], events: [], ui: [], exit: null };
  const onLine = createRecorder(state);
  let proc: PiProcess | undefined;

  try {
    proc = spawnPi({
      launcher: { path: piPath, args: [] },
      cwd: project,
      sessionArgs: ["--mode", "rpc", "--session", sessionPath, "-e", helperExtensionPath()],
      logPath,
      env: isolatedEnv(home),
      onLine,
      onExit: (code, signal) => {
        state.exit = { code, signal };
      },
    });
    const client = proc.client;

    // 1. 扩展命令与提示词模板已加载。
    const first = await client.send<CommandsData>("get_commands");
    const firstNames = commandNames(first);
    ensure(hasCommand(first, "smoke:confirm"), `get_commands 缺少 smoke:confirm：${firstNames}`, state);
    ensure(hasCommand(first, "smoke-template"), `get_commands 缺少 smoke-template：${firstNames}`, state);
    process.stdout.write(`[ok] get_commands：${firstNames}\n`);

    // 2. 扩展 confirm 真实往返。
    const confirmPrompt = client.send<PromptData>("prompt", { message: "/smoke:confirm" });
    confirmPrompt.catch(() => {});
    const request = await waitUntil(
      () => state.ui.find((entry) => entry.request.method === "confirm"),
      "扩展 confirm 请求",
      STEP_TIMEOUT_MS,
      state,
    );
    ensure(request.request.id !== undefined, "confirm 请求缺少 id", state);
    await client.sendNoReply({ type: "extension_ui_response", id: request.request.id, confirmed: true });
    const confirmed = await confirmPrompt;
    ensure(confirmed.disposition === "handled", `confirm 命令未被扩展处理：${confirmed.disposition}`, state);
    await waitUntil(
      () => state.ui.find((entry) => entry.request.method === "notify" && entry.request.message === "confirmed"),
      "扩展收到 confirmed",
      STEP_TIMEOUT_MS,
      state,
    );
    process.stdout.write("[ok] 扩展 confirm 已确认\n");

    // 3. /m-pi:reload 后出现新模板。
    writeTemplate(home, "second-template", "m-pi 第二个模板");
    const reload = await client.send<PromptData>("prompt", { message: "/m-pi:reload" });
    ensure(reload.disposition === "handled", `reload 命令未被扩展处理：${reload.disposition}`, state);
    const second = await client.send<CommandsData>("get_commands");
    ensure(hasCommand(second, "second-template"), `/m-pi:reload 后缺少 second-template：${commandNames(second)}`, state);
    process.stdout.write("[ok] /m-pi:reload 已加载新模板\n");

    // 4. export_html 返回真实文件。
    const exportPath = join(logs, "export.html");
    const exported = await client.send<ExportData>("export_html", { outputPath: exportPath });
    ensure(existsSync(exported.path), `export_html 文件不存在：${exported.path}`, state);
    ensure(statSync(exported.path).size > 0, `export_html 文件为空：${exported.path}`, state);
    process.stdout.write(`[ok] export_html：${exported.path}\n`);

    // 5. abort 后关闭，进程组在 5 秒内退出。
    await client.send("abort");
    const started = Date.now();
    await closePi(proc);
    proc = undefined;
    const elapsed = Date.now() - started;
    ensure(elapsed <= ABORT_SETTLE_MS, `abort 后进程组退出超时（${elapsed}ms > ${ABORT_SETTLE_MS}ms）`, state);
    process.stdout.write(`[ok] abort 后进程组 ${elapsed}ms 内退出\n`);
    return 0;
  } catch (error) {
    await reportFailure(error, logPath, state);
    if (proc !== undefined) await closePi(proc).catch(() => {});
    return 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runModel(piPath: string): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "m-pi-smoke-model-"));
  const project = join(root, "project");
  const logs = join(root, "logs");
  const logPath = join(logs, "pi.log");
  mkdirSync(project, { recursive: true });
  mkdirSync(logs, { recursive: true });

  const state: RunState = { rawLines: [], events: [], ui: [], exit: null };
  const onLine = createRecorder(state);
  let proc: PiProcess | undefined;

  try {
    proc = spawnPi({
      launcher: { path: piPath, args: [] },
      cwd: project,
      // 使用真实 HOME 的 provider 配置；会话仍写入临时目录，避免污染真实会话列表。
      sessionArgs: [
        "--mode", "rpc", "--session-id", `smoke-model-${randomUUID()}`,
        "--session-dir", join(logs, "sessions"), "-e", helperExtensionPath(),
      ],
      logPath,
      onLine,
      onExit: (code, signal) => {
        state.exit = { code, signal };
      },
    });
    const client = proc.client;

    // 第一轮：真实模型调用 + bash 工具。
    let phase = state.events.length;
    const firstPrompt = client.send<PromptData>("prompt", {
      message: "请用 bash 运行 printf m-pi-smoke 并回复输出",
    });
    firstPrompt.catch(() => {});
    const firstResponse = await firstPrompt;
    ensure(firstResponse.disposition === "started", `首个 prompt 未启动：${firstResponse.disposition}`, state);
    await waitUntil(
      () => state.events.slice(phase).find((event) => event.name === "agent_start"),
      "agent_start",
      MODEL_TIMEOUT_MS,
      state,
    );
    const bashStart = await waitUntil(
      () => state.events.slice(phase).find(
        (event) => event.name === "tool_execution_start" && event.data.toolName === "bash",
      ),
      "bash 工具开始",
      MODEL_TIMEOUT_MS,
      state,
    );
    process.stdout.write(`[ok] bash 工具已启动：${JSON.stringify(bashStart.data.args)}\n`);
    await waitUntil(
      () => state.events.slice(phase).find((event) => event.name === "agent_settled"),
      "首轮 agent_settled",
      MODEL_TIMEOUT_MS,
      state,
    );
    const last = await client.send<LastAssistantTextData>("get_last_assistant_text");
    ensure(
      typeof last.text === "string" && last.text.trim() !== "",
      `助手文本为空：${JSON.stringify(last.text)}`,
      state,
    );
    process.stdout.write(`[ok] 助手文本：${last.text.replace(/\s+/g, " ").slice(0, 160)}\n`);

    // 第二轮：长任务后 abort，5 秒内 settled。
    phase = state.events.length;
    const longPrompt = client.send<PromptData>("prompt", {
      message: "请用 bash 运行 sleep 60 并等待它结束，然后回复 done",
    });
    longPrompt.catch(() => {});
    await longPrompt;
    await waitUntil(
      () => state.events.slice(phase).find((event) => event.name === "agent_start"),
      "长任务 agent_start",
      MODEL_TIMEOUT_MS,
      state,
    );
    await waitUntil(
      () => state.events.slice(phase).find(
        (event) => event.name === "tool_execution_start" && event.data.toolName === "bash",
      ),
      "长任务 bash 工具开始",
      MODEL_TIMEOUT_MS,
      state,
    );
    const abortAt = Date.now();
    const abort = client.send("abort");
    abort.catch(() => {});
    const settled = await waitUntil(
      () => state.events.slice(phase).find((event) => event.name === "agent_settled"),
      "abort 后 agent_settled",
      ABORT_SETTLE_MS,
      state,
    );
    const settleMs = Date.now() - abortAt;
    ensure(settled.data.aborted === true, `abort 后未标记 aborted：${JSON.stringify(settled.data)}`, state);
    process.stdout.write(`[ok] abort 后 ${settleMs}ms 内 settled\n`);
    await abort;

    await closePi(proc);
    proc = undefined;
    return 0;
  } catch (error) {
    await reportFailure(error, logPath, state);
    if (proc !== undefined) await closePi(proc).catch(() => {});
    return 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function reportFailure(error: unknown, logPath: string, state: RunState): Promise<void> {
  const message = errorMessage(error);
  process.stderr.write(`SMOKE FAILED: ${message}\n`);
  if (error instanceof SmokeFailure && error.detail !== undefined) {
    process.stderr.write(`${error.detail}\n`);
  } else {
    process.stderr.write(`${describe(state)}\n`);
  }
  try {
    const log = readFileSync(logPath, "utf8");
    if (log.trim() !== "") process.stderr.write(`--- pi stderr ---\n${log}\n`);
  } catch {
    // 日志文件不存在时忽略。
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseSmokeArgs(argv);
  const piPath = resolvePiPath();
  let version: string;
  try {
    version = await readPiVersion(piPath);
  } catch (error) {
    process.stderr.write(`SMOKE FAILED: 无法读取 pi 版本（${piPath}）：${errorMessage(error)}\n`);
    return 1;
  }
  if (!shouldRun(version)) {
    process.stdout.write(`SKIP: pi ${version} < 1.6\n`);
    return 0;
  }
  process.stdout.write(`pi ${version}（${piPath}）${args.model ? "：模型冒烟" : "：隔离冒烟"}\n`);
  return args.model ? runModel(piPath) : runIsolated(piPath);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`SMOKE FAILED: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}

