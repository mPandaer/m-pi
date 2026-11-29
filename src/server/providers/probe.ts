import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config.js";
import { closePi, spawnPi, type PiProcess } from "../rpc/process.js";
import type { ProviderProbe } from "./service.js";

/** 探针进程启动参数：不加载会话、工具与扩展，只回答一次模型查询。 */
export const PROBE_SESSION_ARGS = ["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions"];
/** 探针总超时；超时后杀掉子进程并抛错，由调用方决定是否回滚。 */
export const PROBE_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * 从 `get_available_models` 的响应里取 `provider/modelId`。
 * 结构不对是协议解析失败（抛错）；单条模型缺字段则跳过。
 */
export function parseAvailableModels(data: unknown): Set<string> {
  if (!isRecord(data) || !Array.isArray(data.models)) {
    throw new Error("pi 的 get_available_models 响应缺少 models 数组");
  }
  const models = new Set<string>();
  for (const raw of data.models) {
    if (!isRecord(raw)) continue;
    const { provider, id } = raw;
    if (!nonEmptyString(provider) || !nonEmptyString(id)) continue;
    models.add(`${provider}/${id}`);
  }
  return models;
}

/** 结束进程组：探针进程是一次性的，无需优雅收尾；失败只可能是不存在。 */
function terminate(proc: PiProcess): void {
  if (proc.exited || proc.child.pid === undefined) return;
  try {
    process.kill(-proc.child.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/**
 * 创建 pi 可用模型探针。
 *
 * 在全新的临时目录（无项目配置与信任）里启动 `pi --mode rpc ...`，查询一次
 * `get_available_models`。成功应答时返回 `provider/modelId` 集合（可以为空集）；
 * 启动失败、RPC 报错、响应解析失败或超时都会抛错——空集合是真实答案，失败不是。
 */
export function createModelProbe(config: Config): ProviderProbe {
  return {
    async probeAvailableModels(): Promise<Set<string>> {
      const dir = mkdtempSync(join(tmpdir(), "m-pi-probe-"));
      const logPath = join(dir, "probe.log");
      let proc: PiProcess | undefined;
      let timer: NodeJS.Timeout | undefined;

      try {
        proc = spawnPi({
          launcher: { path: config.piPath, args: [] },
          cwd: dir,
          sessionArgs: PROBE_SESSION_ARGS,
          logPath,
          agentDir: config.piAgentDir,
          onLine: () => {},
          onExit: () => {},
        });

        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`pi 可用模型回读超时（${PROBE_TIMEOUT_MS}ms）`));
          }, PROBE_TIMEOUT_MS);
        });
        const data = await Promise.race([
          proc.client.send<unknown>("get_available_models"),
          timeout,
        ]);
        return parseAvailableModels(data);
      } catch (error) {
        // 启动失败时 RPC 客户端只会报告「已关闭」；换成能指明 pi 路径的错误。
        if (proc?.error !== undefined) {
          throw new Error(
            `无法启动 pi 探针（${config.piPath}）：${proc.error.message}`,
            { cause: proc.error },
          );
        }
        throw error instanceof Error ? error : new Error(String(error));
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (proc !== undefined) {
          try {
            terminate(proc);
          } catch {
            // 清理阶段的信号错误不应覆盖原始结果。
          }
          await closePi(proc).catch(() => {});
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
