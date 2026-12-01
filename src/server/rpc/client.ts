import { once } from "node:events";
import { createJsonlDecoder, encodeJsonl } from "./jsonl.js";

export type PiLine =
  | {
      kind: "response";
      id?: string | number;
      command: string;
      success: boolean;
      data?: unknown;
      error?: string;
    }
  | { kind: "event"; name: string; data: Record<string, unknown> }
  | { kind: "extension"; request: Record<string, unknown> }
  | { kind: "parse-error"; raw: string };

function rawLine(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 按真实 pi 协议（1.7.0）分类一行输出：
 * - `{type:"response", id?, command, success, data?, error?}` → response
 * - `{type:"extension_ui_request", ...}` → extension
 * - 其他带字符串 `type` 的记录 → event
 * - 非法或字段不完整的 response → parse-error
 */
export function classifyRpcLine(value: unknown): PiLine {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.type === "response") {
      if (typeof record.success !== "boolean") return { kind: "parse-error", raw: rawLine(value) };
      const line: PiLine = {
        kind: "response",
        command: typeof record.command === "string" ? record.command : "",
        success: record.success,
      };
      if (typeof record.id === "string" || typeof record.id === "number") line.id = record.id;
      if (record.data !== undefined) line.data = record.data;
      if (typeof record.error === "string") line.error = record.error;
      return line;
    }

    const { type, ...rest } = record;
    if (type === "extension_ui_request") return { kind: "extension", request: rest };
    if (typeof type === "string") return { kind: "event", name: type, data: rest };
  }
  return { kind: "parse-error", raw: rawLine(value) };
}

/**
 * 优雅关闭期间仍要继续接收回执的命令：`abort` 决定停止结果，`get_state` 是首条 prompt
 * 已被接受后回查会话文件、把会话落库的依据。其余在途命令（如尚未应答的 `prompt`）
 * 立即按本地取消收尾。
 */
const REPLY_ON_GRACEFUL_CLOSE = new Set(["abort", "get_state"]);

/** 本端关闭客户端：挂在命令上的拒绝都带这个类型，可与 pi 的 `success:false` 区分。 */
export class RpcClientClosedError extends Error {
  constructor() {
    super("RPC 客户端已关闭");
    this.name = "RpcClientClosedError";
  }
}

export interface RpcTransport {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
}

export interface RpcClientOptions {
  commandTimeoutMs?: number;
  onEvent?: (line: PiLine) => void;
  onRequest?: (id: number, type: string) => void;
}

interface PendingCommand {
  /** 命令类型；优雅关闭时只有需要回执的命令才允许晚到。 */
  type: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class RpcClient {
  private readonly stdin: NodeJS.WritableStream;
  private readonly stdout: NodeJS.ReadableStream;
  private readonly commandTimeoutMs: number;
  private readonly onEvent?: (line: PiLine) => void;
  private readonly onRequest?: (id: number, type: string) => void;
  private readonly onData: (chunk: Buffer | string) => void;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly pendingDrained: Array<() => void> = [];
  private nextId = 1;
  private closed = false;

  constructor(transport: RpcTransport, options: RpcClientOptions = {}) {
    this.stdin = transport.stdin;
    this.stdout = transport.stdout;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10000;
    this.onEvent = options.onEvent;
    this.onRequest = options.onRequest;
    const decode = createJsonlDecoder((line) => this.consumeLine(line));
    this.onData = (chunk: Buffer | string) => decode(chunk);
    this.stdout.on("data", this.onData);
  }

  /**
   * 发送命令 `{ id, type, ...params }`。
   * 成功（`success:true`）时 resolve `data`，失败时以 `error` reject。
   * `prompt` 接受后事件仍会继续流式到达，因此不设命令超时。
   */
  async send<T>(type: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new RpcClientClosedError();
    const id = this.nextId++;
    this.onRequest?.(id, type);
    const payload = encodeJsonl({ id, type, ...(params ?? {}) });

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = { type, resolve: resolve as (value: unknown) => void, reject };
      if (type !== "prompt") {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`命令 ${type} 超时（${this.commandTimeoutMs}ms）`));
          this.notifyDrained();
        }, this.commandTimeoutMs);
      }
      this.pending.set(id, entry);

      if (!this.stdin.write(payload)) {
        once(this.stdin, "drain").catch((error: unknown) => {
          this.failPending(id, error instanceof Error ? error : new Error(String(error)));
        });
      }
    });
  }

  /**
   * 写入一条不期待命令响应的记录，例如 `extension_ui_response`。
   * 真实 pi 对扩展 UI 回答只更新挂起的请求，不产生 `response`。
   */
  async sendNoReply(payload: Record<string, unknown>): Promise<void> {
    if (this.closed) throw new RpcClientClosedError();
    if (this.stdin.write(encodeJsonl(payload))) return;
    await once(this.stdin, "drain");
  }

  get hasPendingCommands(): boolean {
    return this.pending.size > 0;
  }

  /** 关闭客户端：不再接收，并立即把在途命令按本地取消收尾。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.beginClose();
    this.finishClose();
  }

  /**
   * 停止接受新命令，并取消与优雅关闭无关的在途命令（例如还在等回执的 prompt）：
   * 只有 `abort` 与 `get_state` 的回执可能在 stdin EOF 之后才到达。
   */
  beginClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of [...this.pending]) {
      if (REPLY_ON_GRACEFUL_CLOSE.has(entry.type)) continue;
      this.failPending(id, new RpcClientClosedError());
    }
  }

  /** 结束接收：摘掉 stdout，并把仍未回执的命令按本地取消收尾。 */
  finishClose(): void {
    this.stdout.off("data", this.onData);
    this.rejectAll(new RpcClientClosedError());
  }

  /** 等在途命令回执；`timeoutMs` 到点就放弃，关闭流程照常继续。 */
  async drainPending(timeoutMs: number): Promise<void> {
    if (this.pending.size === 0) return;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        const index = this.pendingDrained.indexOf(done);
        if (index !== -1) this.pendingDrained.splice(index, 1);
        resolve();
      };
      timer = setTimeout(done, timeoutMs);
      this.pendingDrained.push(done);
    });
  }

  /** 在途命令全部收到回执时唤醒 drainPending。 */
  private notifyDrained(): void {
    if (this.pending.size > 0) return;
    for (const notify of [...this.pendingDrained]) notify();
  }

  private consumeLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.onEvent?.({ kind: "parse-error", raw: line });
      return;
    }

    const decoded = classifyRpcLine(value);
    if (decoded.kind !== "response") {
      this.onEvent?.(decoded);
      return;
    }

    // 没有 id 的 response 是 pi 对非法输入的解析错误（command: "parse"），
    // 不属于任何挂起命令，交给 onEvent 观察。
    if (typeof decoded.id !== "number") {
      this.onEvent?.(decoded);
      return;
    }

    const entry = this.pending.get(decoded.id);
    if (entry === undefined) return;
    this.pending.delete(decoded.id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (!decoded.success) {
      entry.reject(new Error(decoded.error ?? `命令 ${decoded.command || "unknown"} 失败`));
    } else {
      entry.resolve(decoded.data);
    }
    this.notifyDrained();
  }

  private failPending(id: number, error: Error): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.reject(error);
    this.notifyDrained();
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) this.failPending(id, error);
  }
}
