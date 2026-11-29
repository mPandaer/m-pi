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

function measure(value: unknown): number {
  return JSON.stringify(value).length;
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
    if (this.hooks.bufferedAmount() >= this.high) return;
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
      if (this.hooks.bufferedAmount() >= this.high) return;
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
    if (measure(pending.ops) <= this.maxFrame) {
      const ops = pending.ops;
      pending.ops = [];
      return ops;
    }
    // 单条 entry 可以超过软上限；优先把它单独发出去。
    let largestIndex = 0;
    let largestSize = 0;
    for (let index = 0; index < pending.ops.length; index += 1) {
      const size = measure(pending.ops[index]);
      if (size > largestSize) {
        largestSize = size;
        largestIndex = index;
      }
    }
    if (largestSize > this.maxFrame) {
      const [largest] = pending.ops.splice(largestIndex, 1);
      return largest === undefined ? [] : [largest];
    }
    const taken: PatchOp[] = [];
    while (pending.ops.length > 0) {
      const next = pending.ops[0]!;
      if (taken.length > 0 && measure([...taken, next]) > this.maxFrame) break;
      taken.push(pending.ops.shift()!);
    }
    return taken;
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
        if (index >= 0) pending.ops[index] = normalized;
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
    return { ...entry, text: entry.text.slice(0, this.maxEntry), truncated: true };
  }
}
