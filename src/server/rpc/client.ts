import { once } from "node:events";
import { createJsonlDecoder, encodeJsonl } from "./jsonl.js";

export type PiLine =
  | { kind: "response"; id: number; result?: unknown; error?: string }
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

export function classifyRpcLine(value: unknown): PiLine {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.id === "number" && (record.type === undefined || record.type === "response")) {
      const line: PiLine = { kind: "response", id: record.id };
      if (record.result !== undefined) line.result = record.result;
      if (typeof record.error === "string") line.error = record.error;
      return line;
    }

    const { type, ...rest } = record;
    if (type === "extension_ui_request") return { kind: "extension", request: rest };
    if (typeof type === "string") return { kind: "event", name: type, data: rest };
  }
  return { kind: "parse-error", raw: rawLine(value) };
}

export interface RpcTransport {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
}

export interface RpcClientOptions {
  commandTimeoutMs?: number;
  onEvent?: (line: PiLine) => void;
  onRequest?: (id: number, method: string) => void;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class RpcClient {
  private readonly stdin: NodeJS.WritableStream;
  private readonly stdout: NodeJS.ReadableStream;
  private readonly commandTimeoutMs: number;
  private readonly onEvent?: (line: PiLine) => void;
  private readonly onRequest?: (id: number, method: string) => void;
  private readonly onData: (chunk: Buffer | string) => void;
  private readonly pending = new Map<number, PendingCommand>();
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

  async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new Error("RPC 客户端已关闭");
    const id = this.nextId++;
    this.onRequest?.(id, method);
    const payload = encodeJsonl({ id, method, ...(params === undefined ? {} : { params }) });

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = { resolve: resolve as (value: unknown) => void, reject };
      if (method !== "prompt") {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`命令 ${method} 超时（${this.commandTimeoutMs}ms）`));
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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stdout.off("data", this.onData);
    this.rejectAll(new Error("RPC 客户端已关闭"));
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

    const entry = this.pending.get(decoded.id);
    if (entry === undefined) return;
    this.pending.delete(decoded.id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (decoded.error !== undefined) entry.reject(new Error(decoded.error));
    else entry.resolve(decoded.result);
  }

  private failPending(id: number, error: Error): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.reject(error);
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) this.failPending(id, error);
  }
}
