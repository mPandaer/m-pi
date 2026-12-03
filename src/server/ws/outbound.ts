import type { ChatEntry, PatchOp } from "../../shared/session.js";
import { PROTOCOL_VERSION, type PatchFrame, type ServerMessage } from "../../shared/ws.js";

export interface OutboundHooks {
  send(message: ServerMessage): void;
  bufferedAmount(): number;
  onInvalidate(sessionId: string, reason: "queue-overflow"): void;
}

export interface OutboundOptions {
  highWatermark?: number;
  lowWatermark?: number;
  maxFrameBytes?: number;
  maxEntryBytes?: number;
  sessionQueueCap?: number;
  /** 仅供测试注入：覆盖真实 socket 的 bufferedAmount。 */
  bufferedAmount?(): number;
  now?(): number;
}

interface PendingSession {
  ops: PatchOp[];
  bytes: number;
  revision: number;
  baseRevision: number;
  needsSnapshot: boolean;
}

const DEFAULT_HIGH = 1024 * 1024;
const DEFAULT_LOW = 256 * 1024;
const DEFAULT_MAX_FRAME = 256 * 1024;
const DEFAULT_MAX_ENTRY = 2 * 1024 * 1024;
const DEFAULT_SESSION_CAP = 4 * 1024 * 1024;

function entryIdOf(op: PatchOp): string | null {
  switch (op.op) {
    case "entry.begin":
    case "entry.replace":
    case "entry.finalize":
    case "entry.upsert":
      return op.entry.id;
    case "entry.append":
    case "entry.remove":
      return op.id;
    default:
      return null;
  }
}

/** 投影 pi 图片块，保留其位置和 MIME，不发送数据。 */
export function stripImageBytes(_key: string, value: unknown): unknown {
  const block = record(value);
  if (block?.type === "image" && typeof block.data === "string") {
    return { type: "image", mimeType: block.mimeType };
  }
  return value;
}

function measure(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, stripImageBytes), "utf8");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * 每连接的出站补丁队列：按会话合并、受高低水位约束、按可见/热会话优先级发送。
 */
export class OutboundQueue {
  private readonly pending = new Map<string, PendingSession>();
  private readonly lastSent = new Map<string, number>();
  private readonly high: number;
  private readonly low: number;
  private readonly maxFrame: number;
  private readonly maxEntry: number;
  private readonly sessionCap: number;
  private visibleId: string | null = null;
  private hot: string[] = [];

  constructor(
    private readonly hooks: OutboundHooks,
    options: OutboundOptions = {},
  ) {
    this.high = options.highWatermark ?? DEFAULT_HIGH;
    this.low = options.lowWatermark ?? DEFAULT_LOW;
    this.maxFrame = options.maxFrameBytes ?? DEFAULT_MAX_FRAME;
    this.maxEntry = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY;
    this.sessionCap = options.sessionQueueCap ?? DEFAULT_SESSION_CAP;
  }

  setVisible(sessionId: string | null): void {
    this.visibleId = sessionId;
  }

  setHot(sessionIds: string[]): void {
    this.hot = [...sessionIds];
  }

  noteSnapshot(sessionId: string, revision: number): void {
    this.lastSent.set(sessionId, revision);
    const pending = this.pending.get(sessionId);
    if (pending !== undefined) {
      // 快照已经覆盖了此前排队的补丁。
      pending.ops = [];
      pending.bytes = 0;
      pending.baseRevision = revision;
      pending.needsSnapshot = false;
    }
  }

  lastSentRevision(sessionId: string): number | undefined {
    return this.lastSent.get(sessionId);
  }

  pendingBytes(): number {
    let total = 0;
    for (const pending of this.pending.values()) total += pending.bytes;
    return total;
  }

  /** 链路已积压到高水位：此时只能发失效，不能再推整份快照。 */
  isBackpressured(): boolean {
    return this.hooks.bufferedAmount() >= this.high;
  }

  push(sessionId: string, ops: PatchOp[], revision: number): void {
    const pending = this.pending.get(sessionId)
      ?? { ops: [], bytes: 0, revision, baseRevision: revision, needsSnapshot: false };
    this.pending.set(sessionId, pending);
    for (const op of ops) this.mergeOp(pending, op);
    pending.revision = revision;
    pending.bytes = measure(pending.ops);
    if (pending.bytes > this.sessionCap) {
      pending.ops = [];
      pending.bytes = 0;
      pending.needsSnapshot = true;
      this.hooks.onInvalidate(sessionId, "queue-overflow");
    }
  }

  drop(sessionId: string): void {
    this.pending.delete(sessionId);
    this.lastSent.delete(sessionId);
  }

  flush(): void {
    if (this.isBackpressured()) return;
    for (const sessionId of this.orderedSessions()) {
      const pending = this.pending.get(sessionId);
      if (pending === undefined) continue;
      if (pending.needsSnapshot) {
        if (pending.ops.length === 0) this.pending.delete(sessionId);
        continue;
      }
      if (pending.ops.length === 0) {
        this.pending.delete(sessionId);
        continue;
      }
      const ops = this.takeFrame(pending);
      if (ops.length === 0) continue;
      const frame: PatchFrame = {
        type: "patch",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        baseRevision: this.lastSent.get(sessionId) ?? pending.baseRevision,
        revision: pending.revision,
        ops,
      };
      this.hooks.send(frame);
      this.lastSent.set(sessionId, pending.revision);
      pending.bytes = measure(pending.ops);
      if (this.isBackpressured()) return;
    }
  }

  private orderedSessions(): string[] {
    const order: string[] = [];
    const seen = new Set<string>();
    const add = (id: string | null): void => {
      if (id === null || seen.has(id) || !this.pending.has(id)) return;
      seen.add(id);
      order.push(id);
    };
    add(this.visibleId);
    for (const id of this.hot) add(id);
    for (const id of this.pending.keys()) add(id);
    return order;
  }

  private takeFrame(pending: PendingSession): PatchOp[] {
    const ops: PatchOp[] = [];
    let bytes = 2;
    while (pending.ops.length > 0) {
      const next = pending.ops[0]!;
      const size = measure(next);
      if (size > this.maxFrame) {
        // 超大 op 只能单独发送，且必须等低水位；绝不把它挪到前面的 op 之前。
        if (ops.length > 0) break;
        if (this.hooks.bufferedAmount() >= this.low) return [];
        pending.ops.shift();
        return [next];
      }
      if (ops.length > 0 && bytes + size + 1 > this.maxFrame) break;
      pending.ops.shift();
      ops.push(next);
      bytes += size + 1;
    }
    return ops;
  }

  private mergeOp(pending: PendingSession, op: PatchOp): void {
    switch (op.op) {
      case "state.patch": {
        const index = pending.ops.findIndex((item) => item.op === "state.patch");
        if (index >= 0) {
          const previous = pending.ops[index] as Extract<PatchOp, { op: "state.patch" }>;
          pending.ops[index] = { op: "state.patch", state: { ...previous.state, ...op.state } };
          return;
        }
        pending.ops.push(op);
        return;
      }
      case "entry.append": {
        const index = pending.ops.findIndex(
          (item) => item.op === "entry.append" && item.id === op.id && item.field === op.field,
        );
        if (index >= 0) {
          const previous = pending.ops[index] as Extract<PatchOp, { op: "entry.append" }>;
          pending.ops[index] = { ...previous, text: previous.text + op.text };
          return;
        }
        pending.ops.push(op);
        return;
      }
      case "entry.remove": {
        const firstIndex = pending.ops.findIndex((item) => entryIdOf(item) === op.id);
        pending.ops = pending.ops.filter((item) => entryIdOf(item) !== op.id);
        const at = firstIndex < 0 ? pending.ops.length : Math.min(firstIndex, pending.ops.length);
        pending.ops.splice(at, 0, op);
        return;
      }
      case "entry.begin":
      case "entry.replace":
      case "entry.finalize":
      case "entry.upsert": {
        const entry = this.prepareEntry(op.entry);
        const normalized: PatchOp = { ...op, entry } as PatchOp;
        const id = op.entry.id;
        pending.ops = pending.ops.filter(
          (item) => !(item.op === "entry.append" && item.id === id),
        );
        const index = pending.ops.findIndex(
          (item) => item.op !== "entry.append" && entryIdOf(item) === id,
        );
        const prior = pending.ops[index];
        // 派发和回滚都会改变位置，合并时按移动发生的顺序发布。
        const moved = (op.op === "entry.upsert" && op.queueFront)
          || (prior !== undefined && "entry" in prior && prior.entry.queued && !entry.queued);
        if (index >= 0 && moved) {
          pending.ops.splice(index, 1);
          pending.ops.push(normalized);
        } else if (index >= 0) pending.ops[index] = normalized;
        else pending.ops.push(normalized);
        return;
      }
      case "commands.replace":
      case "extensions.replace": {
        const index = pending.ops.findIndex((item) => item.op === op.op);
        if (index >= 0) pending.ops[index] = op;
        else pending.ops.push(op);
        return;
      }
    }
  }

  private prepareEntry(entry: ChatEntry): ChatEntry {
    if (measure(entry) <= this.maxEntry) return entry;
    const details = record(entry.details);
    let boundedDetails: unknown = details;
    if (details !== null) {
      const copy: Record<string, unknown> = { ...details };
      const result = record(copy.result);
      if (result !== null) {
        const content = Array.isArray(result.content) ? result.content : [];
        let preview = "";
        for (const block of content) {
          const item = record(block);
          if (item !== null && typeof item.text === "string") preview += item.text;
        }
        const limit = Math.max(0, this.maxEntry);
        copy.result = {
          ...result,
          content: preview === ""
            ? []
            : [{ type: "text", text: `${preview.slice(0, limit)}${preview.length > limit ? "…" : ""}` }],
        };
      }
      for (const key of ["content", "stdout", "output", "text", "stderr"]) {
        const value = copy[key];
        if (typeof value === "string" && value.length > this.maxEntry) {
          copy[key] = value.slice(0, this.maxEntry);
        }
      }
      boundedDetails = copy;
    }
    const bounded: ChatEntry = {
      ...entry,
      text: entry.text.slice(0, Math.min(1024, this.maxEntry)),
      details: boundedDetails,
      truncated: true,
    };
    if (measure(bounded) <= this.maxEntry) return bounded;
    // 最坏情况：只保留工具参数（命令/路径）与截断标记。
    const args = details !== null && details.arguments !== undefined ? { arguments: details.arguments } : {};
    return {
      ...entry,
      text: entry.text.slice(0, Math.min(256, this.maxEntry)),
      details: { ...args, truncated: true },
      truncated: true,
    };
  }
}
