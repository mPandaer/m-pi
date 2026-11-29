import { expect, it } from "vitest";
import type { ServerMessage } from "@shared/ws.js";
import { OutboundQueue } from "../src/server/ws/outbound.js";

function createQueue(options: Parameters<typeof OutboundQueue>[1] = {}, buffered = 0) {
  const sent: ServerMessage[] = [];
  const invalid: string[] = [];
  const queue = new OutboundQueue(
    {
      send: (message) => sent.push(message),
      bufferedAmount: () => buffered,
      onInvalidate: (sessionId) => invalid.push(sessionId),
    },
    options,
  );
  return { queue, sent, invalid };
}

it("同一 (id, field) 的 append 合并，offset 取第一次", () => {
  const { queue, sent } = createQueue();
  queue.setVisible("s");
  queue.push("s", [{ op: "entry.append", id: "a", field: "text", offset: 0, text: "你" }], 1);
  queue.push("s", [{ op: "entry.append", id: "a", field: "text", offset: 1, text: "好" }], 2);
  queue.flush();

  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    type: "patch",
    sessionId: "s",
    baseRevision: 1,
    revision: 2,
    ops: [{ op: "entry.append", id: "a", field: "text", offset: 0, text: "你好" }],
  });
});

it("高水位不发送，低水位恢复；可见会话优先", () => {
  let buffered = 2 * 1024 * 1024;
  const sent: ServerMessage[] = [];
  const queue = new OutboundQueue({
    send: (message) => sent.push(message),
    bufferedAmount: () => buffered,
    onInvalidate: () => {},
  }, { highWatermark: 1024 * 1024, lowWatermark: 256 * 1024 });
  queue.setVisible("v");
  queue.setHot(["h"]);
  queue.push("v", [{ op: "state.patch", state: { title: "v" } }], 1);
  queue.push("h", [{ op: "state.patch", state: { title: "h" } }], 1);
  queue.flush();
  expect(sent).toEqual([]);

  buffered = 0;
  queue.flush();
  expect(sent.map((message) => message.type === "patch" ? message.sessionId : message.type))
    .toEqual(["v", "h"]);
});

it("单会话超过 cap 时失效并清空", () => {
  const { queue, invalid } = createQueue({ sessionQueueCap: 10 });
  queue.setVisible("s");
  queue.push("s", [{ op: "state.patch", state: { title: "x".repeat(100) } }], 1);
  queue.flush();
  expect(invalid).toEqual(["s"]);
  expect(queue.pendingBytes()).toBe(0);
});

it("单条 entry 超过 maxEntryBytes 时截断文本并标记 truncated", () => {
  const { queue, sent } = createQueue({ maxEntryBytes: 32 });
  queue.setVisible("s");
  queue.push("s", [{
    op: "entry.upsert",
    entry: { id: "t", type: "tool", text: "x".repeat(100) },
  }], 1);
  queue.flush();

  const patch = sent[0];
  if (patch?.type !== "patch" || patch.ops[0]?.op !== "entry.upsert") throw new Error("未发送 entry.upsert");
  expect(patch.ops[0].entry.truncated).toBe(true);
  expect(patch.ops[0].entry.text.length).toBeLessThanOrEqual(32);
});

it("noteSnapshot 设置 baseRevision，后续 patch 从该 revision 续接", () => {
  const { queue, sent } = createQueue();
  queue.setVisible("s");
  queue.noteSnapshot("s", 5);
  queue.push("s", [{ op: "state.patch", state: { title: "t" } }], 6);
  queue.flush();
  expect(sent[0]).toMatchObject({ baseRevision: 5, revision: 6 });
  expect(queue.lastSentRevision("s")).toBe(6);
});
