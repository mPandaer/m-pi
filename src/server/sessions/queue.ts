import type { ImageInput } from "../../shared/session.js";

export const MAX_QUEUED_PROMPTS = 5;

/** 一条等待发出的消息；entryId 由客户端生成，用于撤回或定向发送。 */
export interface QueuedPrompt {
  entryId: string;
  text: string;
  images?: ImageInput[];
}

/**
 * 会话运行中排队的消息。只做数据持有，不负责何时发出。
 * 入队拒绝重复 entryId，避免定向操作命中两条；`requeueFront` 是发送失败后的回滚，因此不做校验。
 */
export class PromptQueue {
  private items: QueuedPrompt[] = [];

  get size(): number {
    return this.items.length;
  }

  enqueue(item: QueuedPrompt): { ok: true } | { ok: false; reason: "full" | "duplicate" } {
    if (this.items.some((entry) => entry.entryId === item.entryId)) {
      return { ok: false, reason: "duplicate" };
    }
    if (this.items.length >= MAX_QUEUED_PROMPTS) {
      return { ok: false, reason: "full" };
    }
    this.items.push(item);
    return { ok: true };
  }

  list(): QueuedPrompt[] {
    return [...this.items];
  }

  get(entryId: string): QueuedPrompt | undefined {
    return this.items.find((entry) => entry.entryId === entryId);
  }

  remove(entryId: string): QueuedPrompt | undefined {
    const index = this.items.findIndex((entry) => entry.entryId === entryId);
    if (index === -1) return undefined;
    return this.items.splice(index, 1)[0];
  }

  /** 不传 entryId 时取队首；传了就定向取出，其余条目保持相对顺序。 */
  take(entryId?: string): QueuedPrompt | undefined {
    if (entryId === undefined) return this.items.shift();
    return this.remove(entryId);
  }

  requeueFront(item: QueuedPrompt): void {
    this.items.unshift(item);
  }
}
