import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PiLauncher } from "./rpc/process.js";

const execFileAsync = promisify(execFile);

const MIN_PI_MAJOR = 1;
const MIN_PI_MINOR = 6;

/** 版本探测上限：卡死的 piPath 不能阻塞服务启动。 */
export const DEFAULT_PI_CHECK_TIMEOUT_MS = 5000;

export interface PiStatus {
  ok: boolean;
  version?: string;
  message?: string;
}

export interface CheckPiOptions {
  timeoutMs?: number;
}

export interface StartupContext {
  host: string;
  staticRoot: string;
  distClient: string;
  pi: PiStatus | null;
}

function firstVersion(text: string): string | null {
  return text.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null;
}

function isSupported(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  if ((major ?? 0) > MIN_PI_MAJOR) return true;
  return (major ?? 0) === MIN_PI_MAJOR && (minor ?? 0) >= MIN_PI_MINOR;
}

/** 检测 pi 可执行文件是否可用且版本不低于 1.6；失败只返回状态，不抛错。 */
export async function checkPi(launcher: PiLauncher, options: CheckPiOptions = {}): Promise<PiStatus> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(launcher.path, [...launcher.args, "--version"], {
      timeout: options.timeoutMs ?? DEFAULT_PI_CHECK_TIMEOUT_MS,
      // SIGTERM 可被 piPath 指向的进程忽略，SIGKILL 保证超时后一定能返回。
      killSignal: "SIGKILL",
    }));
  } catch (error) {
    if ((error as { killed?: boolean }).killed === true) {
      return { ok: false, message: `pi 版本检查超时：${launcher.path}；请检查 piPath` };
    }
    return { ok: false, message: `未找到 pi：${launcher.path}；请安装或在配置中设置 piPath` };
  }

  const version = firstVersion(stdout);
  if (version === null) {
    return { ok: false, message: `无法解析 pi 版本：${stdout.trim() || "无输出"}；请确认 piPath 指向 pi 可执行文件` };
  }
  if (!isSupported(version)) {
    return { ok: false, version, message: `pi 版本过低：${version}；请升级到 1.6 或更高` };
  }
  return { ok: true, version };
}

function piWarning(pi: PiStatus): string {
  const detail = pi.message ?? (pi.version === undefined ? "未检测到可用 pi" : `pi 版本 ${pi.version} 不可用`);
  if (detail.includes("请安装") || detail.includes("请升级")) return detail;
  return pi.version === undefined
    ? `${detail}；请安装 pi 或在配置中设置 piPath`
    : `${detail}；请升级到 1.6 或更高`;
}

/** 按顺序给出启动诊断的中文警告；只提示，不改变启动流程。 */
export function startupWarnings(context: StartupContext): string[] {
  const warnings: string[] = [];

  if (context.host === "0.0.0.0" || context.host === "::") {
    warnings.push(`监听 ${context.host}，口令是唯一防线；请确保仅通过 VPN 访问`);
  }

  if (context.staticRoot !== context.distClient) {
    warnings.push("未找到 dist/client，正在使用 public 占位页；请运行 npm run build");
  }

  if (context.pi !== null && !context.pi.ok) {
    warnings.push(piWarning(context.pi));
  }

  return warnings;
}
