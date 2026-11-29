import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";
import { createViewState, reducePiLine } from "../src/server/sessions/events.js";
import { entriesToChat, readHistory, readState } from "../src/server/sessions/history.js";
import {
  BASH_CALL_ID,
  CHAT_PROCESS,
  CHAT_PROCESS_EXPECTED,
  chatProcessEntries,
  chatProcessEvents,
  legacyAssistantEntries,
  READ_CALL_ID,
} from "./fixtures/chat-process.js";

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

function detailsArguments(entry: { details?: unknown }): unknown {
  return (entry.details as { arguments?: unknown } | undefined)?.arguments;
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

it("同源夹具：历史重建的正文、思考与终止原因与实时一致", async () => {
  const client = clientResponding(() => ({ entries: chatProcessEntries(), leafId: "assistant-2" }));
  const history = await readHistory(client);
  const chat = entriesToChat(history.entries);

  expect(chat.map((entry) => entry.type)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
  expect(chat[1]).toMatchObject({
    text: CHAT_PROCESS_EXPECTED.text,
    thinking: CHAT_PROCESS_EXPECTED.thinking,
    assistantEnd: "tool",
  });
  expect(chat[4]).toMatchObject({ text: CHAT_PROCESS.finalText, assistantEnd: "final" });
});

it("历史工具按 toolCallId 关联参数与结果，无结果为 unknown", async () => {
  const client = clientResponding(() => ({ entries: chatProcessEntries(), leafId: "assistant-2" }));
  const history = await readHistory(client);
  const chat = entriesToChat(history.entries);

  const live = createViewState();
  for (const line of chatProcessEvents()) reducePiLine(live, line);
  const liveBash = live.entries.find((entry) => entry.toolCallId === BASH_CALL_ID)!;
  const liveRead = live.entries.find((entry) => entry.toolCallId === READ_CALL_ID)!;

  const bash = chat.find((entry) => entry.toolCallId === BASH_CALL_ID)!;
  const read = chat.find((entry) => entry.toolCallId === READ_CALL_ID)!;
  expect(bash).toMatchObject({ type: "tool", toolName: "bash", toolPhase: "finished", id: liveBash.id });
  expect(bash.details).toMatchObject({ arguments: CHAT_PROCESS_EXPECTED.bashArguments, isError: true });
  expect(read).toMatchObject({ type: "tool", toolName: "read", toolPhase: "unknown", id: liveRead.id });
  expect(read.details).toMatchObject({ arguments: CHAT_PROCESS_EXPECTED.readArguments });
  expect(detailsArguments(bash)).toEqual(detailsArguments(liveBash));
  expect(detailsArguments(read)).toEqual(detailsArguments(liveRead));
});

it("旧记录的 message.text 与条目级 content 仍显示为正文", () => {
  const chat = entriesToChat([
    { id: "legacy-text", parentId: null, type: "message", message: { role: "assistant", text: "旧正文。" } },
    {
      id: "legacy-content",
      parentId: "legacy-text",
      type: "message",
      role: "assistant",
      message: { role: "assistant" },
      content: [{ type: "text", text: "条目级正文。" }],
    },
    {
      id: "legacy-tool",
      parentId: "legacy-content",
      type: "message",
      message: { role: "assistant" },
      content: [
        { type: "text", text: "只读文字。" },
        { type: "toolCall", id: "call-orphan", name: "bash", arguments: { command: "ls" } },
      ],
    },
  ]);
  expect(chat.map((entry) => entry.text)).toEqual(["旧正文。", "条目级正文。", "只读文字。"]);
  // 没有终止原因的旧记录不足以证明工具关联，不能把正文归入执行过程。
  expect(chat.map((entry) => entry.assistantEnd)).toEqual([undefined, undefined, undefined]);
});

it("未关联调用块的失败结果保留 isError 且保持独立条目", () => {
  const chat = entriesToChat([
    {
      id: "orphan-result",
      parentId: null,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-gone",
        toolName: "bash",
        content: [{ type: "text", text: "boom" }],
        details: { command: "npm test", exitCode: 1 },
        isError: true,
      },
    },
  ]);
  expect(chat).toHaveLength(1);
  expect(chat[0]).toMatchObject({
    id: "orphan-result",
    type: "tool",
    toolName: "bash",
    toolCallId: "call-gone",
    text: "boom",
    toolPhase: "finished",
  });
  expect(chat[0]!.details).toMatchObject({ command: "npm test", exitCode: 1, isError: true });
});

it("没有工具关联的旧正文保持可见且不标记 assistantEnd", () => {
  const chat = entriesToChat(legacyAssistantEntries());
  expect(chat).toHaveLength(1);
  expect(chat[0]).toMatchObject({ type: "assistant", text: "旧正文。" });
  expect(chat[0]!.assistantEnd).toBeUndefined();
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
