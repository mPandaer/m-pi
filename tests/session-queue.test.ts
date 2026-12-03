import { describe, expect, it } from "vitest";
import { PromptQueue } from "../src/server/sessions/queue.js";

const item = (entryId: string) => ({ entryId, text: entryId });

describe("PromptQueue", () => {
  it("按入队顺序取出", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    queue.enqueue(item("b"));
    expect(queue.take()?.entryId).toBe("a");
    expect(queue.take()?.entryId).toBe("b");
    expect(queue.take()).toBeUndefined();
  });

  it("按 entryId 定向取出，其余保持顺序", () => {
    const queue = new PromptQueue();
    for (const id of ["a", "b", "c"]) queue.enqueue(item(id));
    expect(queue.take("b")?.entryId).toBe("b");
    expect(queue.list().map((entry) => entry.entryId)).toEqual(["a", "c"]);
  });

  it("第 6 条被拒绝", () => {
    const queue = new PromptQueue();
    for (const id of ["1", "2", "3", "4", "5"]) expect(queue.enqueue(item(id)).ok).toBe(true);
    expect(queue.enqueue(item("6"))).toEqual({ ok: false, reason: "full" });
    expect(queue.size).toBe(5);
  });

  it("重复 entryId 被拒绝", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    expect(queue.enqueue(item("a"))).toEqual({ ok: false, reason: "duplicate" });
  });

  it("remove 与 requeueFront 不改动其他条目", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    queue.enqueue(item("b"));
    expect(queue.remove("b")?.entryId).toBe("b");
    queue.requeueFront(item("z"));
    expect(queue.list().map((entry) => entry.entryId)).toEqual(["z", "a"]);
  });
});
