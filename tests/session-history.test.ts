import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";
import { entriesToChat, readHistory, readState } from "../src/server/sessions/history.js";

function clientResponding(handler: (method: string, params: any) => unknown) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  stdin.on("data", (chunk) => {
    const req = JSON.parse(String(chunk));
    stdout.write(encodeJsonl({
      id: req.id,
      type: "response",
      command: req.type,
      success: true,
      data: handler(req.type, req),
    }));
  });
  return client;
}

it("沿 leafId 只重建当前分支，记录游标", async () => {
  const entries = [
    { id: "a", parentId: null, type: "message", role: "user", message: { content: "hi" } },
    { id: "b", parentId: "a", type: "message", role: "assistant", message: { content: "yo" } },
    { id: "c", parentId: "b", type: "message", role: "assistant", message: { content: "discarded" } },
  ];
  const client = clientResponding(() => ({ entries, leafId: "b" }));
  const result = await readHistory(client);
  expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  expect(result.cursor).toBe("b");
});

it("since 游标传给 get_entries", async () => {
  let seen: any;
  const client = clientResponding((_method, params) => {
    seen = params;
    return { entries: [], leafId: null };
  });
  await readHistory(client, "last-id");
  expect(seen).toMatchObject({ since: "last-id" });
});

it("get_entries 缺少 leafId 时用 get_state 的 leafId 回溯当前分支", async () => {
  const entries = [
    { id: "a", parentId: null, type: "message", role: "user", message: { content: "hi" } },
    { id: "b", parentId: "a", type: "message", role: "assistant", message: { content: "current" } },
    { id: "c", parentId: "b", type: "message", role: "assistant", message: { content: "discarded" } },
  ];
  const client = clientResponding(() => ({ entries, leafId: null }));
  const result = await readHistory(client, undefined, "b");
  expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  expect(result.cursor).toBe("b");
});

it("树形 entries 的 leafId 无法解析时退化为平面顺序", async () => {
  const entries = [
    { id: "a", parentId: null, type: "message", role: "user", message: { content: "hi" } },
    { id: "b", parentId: "a", type: "message", role: "assistant", message: { content: "yo" } },
  ];
  const client = clientResponding(() => ({ entries, leafId: "missing" }));
  const result = await readHistory(client);
  expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  expect(result.cursor).toBe("missing");
});

it("compaction 与 display custom 映射为系统行，未知 role 降级为纯文本", () => {
  const chat = entriesToChat([
    { id: "1", parentId: null, type: "compaction" },
    { id: "2", parentId: "1", type: "custom_message", message: { display: true, content: "note" } },
    { id: "3", parentId: "2", type: "message", role: "weird", message: { content: "raw" } },
  ]);
  expect(chat.map((e) => e.type)).toEqual(["compaction", "system", "assistant"]);
  expect(chat[1]!.text).toBe("note");
  expect(chat[2]!.text).toBe("raw");
});

it("readState 保留 sessionFile 与 leafId 的 null，并归一化状态字段", async () => {
  const client = clientResponding(() => ({ sessionFile: null, leafId: null }));
  await expect(readState(client)).resolves.toEqual({
    sessionFile: null,
    sessionId: null,
    sessionName: null,
    model: null,
    thinkingLevel: null,
    isStreaming: false,
    isCompacting: false,
    leafId: null,
  });
});

it("readState 暴露真实 pi 的 model 与 thinkingLevel", async () => {
  const client = clientResponding(() => ({
    sessionFile: "/tmp/s.jsonl",
    sessionId: "s1",
    sessionName: "命名",
    model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" },
    thinkingLevel: "high",
    isStreaming: true,
    isCompacting: false,
  }));
  await expect(readState(client)).resolves.toEqual({
    sessionFile: "/tmp/s.jsonl",
    sessionId: "s1",
    sessionName: "命名",
    model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" },
    thinkingLevel: "high",
    isStreaming: true,
    isCompacting: false,
    leafId: null,
  });
});

it("get_entries 返回平面当前分支时按 id 顺序使用", async () => {
  const client = clientResponding(() => ({
    entries: [
      { id: "a", type: "message", role: "user", message: { content: "hi" } },
      { id: "b", type: "message", role: "assistant", message: { content: "yo" } },
    ],
    leafId: "b",
  }));
  const result = await readHistory(client);
  expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  expect(result.cursor).toBe("b");
});

it("assistant content 块中的 thinking 在 reopen 后保留", () => {
  const chat = entriesToChat([
    {
      id: "a",
      parentId: null,
      type: "message",
      role: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "先想" },
          { type: "text", text: "回答" },
        ],
      },
    },
  ]);
  expect(chat[0]).toMatchObject({ type: "assistant", text: "回答", thinking: "先想" });
});

it("role 映射覆盖工具、bash、custom 与 system，系统提示不渲染", () => {
  const chat = entriesToChat([
    { id: "u", parentId: null, type: "message", role: "user", message: { content: "u" } },
    { id: "a", parentId: "u", type: "message", role: "assistant", message: { content: "a" } },
    { id: "t", parentId: "a", type: "message", role: "toolResult", message: { content: "t" } },
    { id: "b", parentId: "t", type: "message", role: "bashExecution", message: { content: "b" } },
    { id: "c", parentId: "b", type: "message", role: "custom", message: { content: "c", display: true } },
    { id: "s", parentId: "c", type: "message", role: "system", message: { content: "prompt" } },
    { id: "h", parentId: "s", type: "custom_message", content: "hidden", display: false },
    { id: "cm", parentId: "h", type: "custom_message", content: "top-level", display: true },
  ]);
  expect(chat.map((e) => [e.id, e.type])).toEqual([
    ["u", "user"],
    ["a", "assistant"],
    ["t", "tool"],
    ["b", "tool"],
    ["c", "system"],
    ["cm", "system"],
  ]);
  expect(chat[5]!.text).toBe("top-level");
});
