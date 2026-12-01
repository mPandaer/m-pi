import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RpcClient } from "./client.js";
import { createJsonlDecoder } from "./jsonl.js";
import { PiLiveness } from "./liveness.js";

/** 关闭进程时等待退出的宽限期；停止请求也复用它等 pi 的 `agent_settled`。 */
export const EXIT_GRACE_MS = 5000;
/** 进程退出后等待在途命令回执的窗口：`abort` 的失败回执可能还缓冲在管道里。 */
const REPLY_DRAIN_MS = 250;
const LOG_FLUSH_TIMEOUT_MS = 1000;
export const DEFAULT_PI_CHECK_TIMEOUT_MS = 5000;
const execFileAsync = promisify(execFile);

export interface PiLauncher {
  path: string;
  args: string[];
  // 仅供测试注入：让假 pi 能在虚拟项目路径下启动；生产环境始终使用项目目录。
  cwd?: string;
}

export interface SpawnPiOptions {
  launcher: PiLauncher;
  cwd: string;
  sessionArgs: string[];
  logPath: string;
  // 子进程环境；默认继承当前进程。隔离冒烟用它注入临时 HOME。
  env?: NodeJS.ProcessEnv;
  // pi agent 目录；用于注入 PI_CODING_AGENT_DIR，避免会话与设置页读写不同文件。
  agentDir?: string;
  livenessClock?: () => number;
  onLine: (line: string) => void;
  onRequest?: (id: number, type: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface PiProcess {
  child: ChildProcessWithoutNullStreams;
  client: RpcClient;
  liveness?: PiLiveness;
  exited: boolean;
  error?: Error;
}

const logs = new WeakMap<PiProcess, ReturnType<typeof createWriteStream>>();

export class PiExitTimeoutError extends Error {
  constructor(message = "仍在等待 pi 进程退出") {
    super(message);
    this.name = "PiExitTimeoutError";
  }
}

export class UnsupportedPiError extends Error {
  readonly found: string;

  constructor(found: string) {
    super(`pi 版本 ${found} 不受支持，需要至少 1.6.0`);
    this.name = "UnsupportedPiError";
    this.found = found;
  }
}

export function piEnv(env: NodeJS.ProcessEnv, agentDir: string | undefined): NodeJS.ProcessEnv {
  if (agentDir === undefined) return env;
  return { ...env, PI_CODING_AGENT_DIR: agentDir };
}

export function spawnPi(options: SpawnPiOptions): PiProcess {
  const env = piEnv(options.env ?? process.env, options.agentDir);
  const livenessClock = options.livenessClock;
  const child = spawn(
    options.launcher.path,
    [...options.launcher.args, ...options.sessionArgs],
    {
      cwd: options.cwd,
      env: livenessClock === undefined ? env : { ...env, M_PI_LIVENESS_FD: "3" },
      stdio: livenessClock === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );

  const logStream = createWriteStream(options.logPath, { flags: "a" });
  logStream.on("error", (error: Error) => {
    process.stderr.write(`pi 会话日志写入失败（${options.logPath}）：${error.message}\n`);
  });
  child.stderr.pipe(logStream);

  const proc: PiProcess = {
    child,
    client: new RpcClient(
      { stdin: child.stdin, stdout: child.stdout },
      {
        onRequest: options.onRequest,
        onEvent: (line) => {
          if (line.kind === "parse-error") logStream.write(`协议解析失败：${line.raw}\n`);
        },
      },
    ),
    exited: false,
  };

  if (livenessClock !== undefined) {
    proc.liveness = new PiLiveness(child.stdio[3] as Duplex, livenessClock);
  }

  let exitReported = false;
  const reportExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitReported) return;
    exitReported = true;
    proc.exited = true;
    proc.liveness?.close();
    options.onExit(code, signal);
  };
  child.once("exit", reportExit);
  child.on("error", (error: Error) => {
    proc.error = error;
    process.stderr.write(`pi 子进程错误：${error.message}\n`);
    void proc.client.close();
    // 启动失败没有进程。已分配 PID 的实例必须等实际 exit。
    if (child.pid === undefined) reportExit(null, null);
  });
  child.stdin.on("error", (error: Error) => {
    proc.error = error;
    process.stderr.write(`pi 子进程 stdin 错误：${error.message}\n`);
    void proc.client.close();
  });

  const decode = createJsonlDecoder(options.onLine);
  const onData = (chunk: Buffer | string) => decode(chunk);
  child.stdout.on("data", onData);

  logs.set(proc, logStream);
  return proc;
}

function waitForExit(proc: PiProcess, timeoutMs: number): Promise<void> {
  if (proc.exited) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      proc.child.off("exit", onExit);
      resolve();
    }, timeoutMs);
    proc.child.once("exit", onExit);
  });
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function closeLog(logStream: ReturnType<typeof createWriteStream>): Promise<void> {
  if (!logStream.destroyed && !logStream.writableEnded) logStream.end();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      finished(logStream).catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, LOG_FLUSH_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (!logStream.closed) logStream.destroy();
  }
}

export interface ClosePiOptions {
  /** 等待退出的宽限期；默认 `EXIT_GRACE_MS`（仅供测试调小）。 */
  exitGraceMs?: number;
}

export async function closePi(
  proc: PiProcess,
  abortCommand?: () => Promise<void>,
  options: ClosePiOptions = {},
): Promise<void> {
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  let abortError: unknown;
  if (abortCommand !== undefined) {
    try {
      await abortCommand();
    } catch (error) {
      abortError = error;
    }
  }

  try {
    // 不再接受新命令，但开始优雅关闭后仍继续解析在途回执：
    // pi 可能在 stdin EOF（而不是 abort 命令）之后才写下 `abort` 的失败回执。
    proc.client.beginClose();
    proc.liveness?.close();
    if (!proc.exited) {
      if (proc.child.stdin.writable) proc.child.stdin.end();
      await waitForExit(proc, exitGraceMs);
      if (!proc.exited) {
        killProcessGroup(proc.child.pid, "SIGTERM");
        await waitForExit(proc, exitGraceMs);
        if (!proc.exited) {
          killProcessGroup(proc.child.pid, "SIGKILL");
          await waitForExit(proc, exitGraceMs);
        }
      }
    }
    // 退出后管道里可能还有缓冲的回执：有界等它到达再收尾。
    await proc.client.drainPending(REPLY_DRAIN_MS);
  } finally {
    proc.client.finishClose();
    const logStream = logs.get(proc);
    try {
      if (logStream !== undefined) await closeLog(logStream);
    } finally {
      logs.delete(proc);
    }
  }
  if (!proc.exited) throw new PiExitTimeoutError();
  if (abortError !== undefined) throw abortError;
}

export function helperExtensionPath(): string {
  return fileURLToPath(new URL("../../../extensions/m-pi-helper.js", import.meta.url));
}

function firstVersion(text: string): string | null {
  return text.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null;
}

export async function assertPiVersion(launcher: PiLauncher): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(launcher.path, [...launcher.args, "--version"], {
      timeout: DEFAULT_PI_CHECK_TIMEOUT_MS,
      killSignal: "SIGKILL",
    }));
  } catch (error) {
    if ((error as { killed?: boolean }).killed === true) {
      throw new Error(`pi 版本检查超时：${launcher.path}`, { cause: error });
    }
    throw error;
  }
  const found = firstVersion(stdout);
  if (found === null) throw new Error(`无法解析 pi 版本：${stdout.trim()}`);
  const [major, minor] = found.split(".").map(Number);
  if ((major ?? 0) < 1 || ((major ?? 0) === 1 && (minor ?? 0) < 6)) {
    throw new UnsupportedPiError(found);
  }
  return found;
}
