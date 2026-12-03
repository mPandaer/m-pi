import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import type { PiEntry } from "../src/shared/session.js";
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

  expect(chat.map((entry) => entry.type)).toEqual([
    "user", "turn", "assistant", "tool", "tool", "assistant",
  ]);
  expect(chat[2]).toMatchObject({
    text: CHAT_PROCESS_EXPECTED.text,
    thinking: CHAT_PROCESS_EXPECTED.thinking,
    assistantEnd: "tool",
    turnId: chat[1]!.id,
  });
  expect(chat[5]).toMatchObject({ text: CHAT_PROCESS.finalText, assistantEnd: "final" });
  expect(chat[5]!.turnId).toBe(chat[1]!.id);
  expect(chat[0]!.turnId).toBe(chat[1]!.id);
  expect(chat[1]).toMatchObject({ type: "turn", turnState: "completed" });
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

/** 持久记录：一轮普通运行、一次扩展独立运行，以及下一次发送。 */
function turnHistoryEntries(): PiEntry[] {
  return [
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: "修复登录。" } },
    {
      id: "a1",
      parentId: "u1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先查。" },
          { type: "text", text: "先跑测试。" },
          { type: "toolCall", id: "call-login", name: "bash", arguments: { command: "npm test" } },
        ],
        stopReason: "toolUse",
      },
    },
    {
      id: "r1",
      parentId: "a1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-login",
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        details: { command: "npm test", exitCode: 0 },
        isError: false,
      },
    },
    {
      id: "a2",
      parentId: "r1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "登录已修复。" }],
        stopReason: "stop",
      },
    },
    // 扩展命令返回 handled 后独立启动的全项目检查：没有用户条目。
    {
      id: "a3",
      parentId: "a2",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-check", name: "bash",
          arguments: { command: "npm run check" } }],
        stopReason: "toolUse",
      },
    },
    {
      id: "r3",
      parentId: "a3",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-check",
        toolName: "bash",
        content: [{ type: "text", text: "failed" }],
        details: { command: "npm run check", exitCode: 1 },
        isError: true,
      },
    },
    {
      id: "a4",
      parentId: "r3",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "全项目检查失败。" }],
        stopReason: "stop",
      },
    },
    { id: "u2", parentId: "a4", type: "message", message: { role: "user", content: "下一个问题。" } },
    {
      id: "a5",
      parentId: "u2",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "按计划继续。" }],
        stopReason: "stop",
      },
    },
  ];
}

it("历史按用户条目、助手终止原因与工具关联重建轮次", () => {
  const chat = entriesToChat(turnHistoryEntries());

  expect(chat.map((entry) => entry.type)).toEqual([
    "user", "turn", "assistant", "tool", "assistant",
    "turn", "assistant", "tool", "assistant",
    "user", "turn", "assistant",
  ]);
  const turns = chat.filter((entry) => entry.type === "turn");
  expect(turns.map((turn) => turn.id)).toEqual(["turn-u1", "turn-a3", "turn-u2"]);
  expect(turns.map((turn) => turn.turnState)).toEqual(["completed", "completed", "completed"]);

  // 普通运行的进度文字、工具与最终正文同属第一轮。
  expect(chat.find((entry) => entry.text === "先跑测试。")!.turnId).toBe("turn-u1");
  expect(chat.find((entry) => entry.toolCallId === "call-login")!.turnId).toBe("turn-u1");
  expect(chat.find((entry) => entry.text === "登录已修复。")!.turnId).toBe("turn-u1");
  expect(chat.find((entry) => entry.type === "user" && entry.text === "修复登录。")!.turnId)
    .toBe("turn-u1");

  // 扩展独立运行的失败工具只属于它自己的轮次，没有用户条目指向它。
  expect(chat.find((entry) => entry.toolCallId === "call-check")!).toMatchObject({
    turnId: "turn-a3",
    details: { isError: true },
  });
  expect(chat.find((entry) => entry.text === "全项目检查失败。")!.turnId).toBe("turn-a3");
  expect(chat.filter((entry) => entry.type === "user").some((entry) => entry.turnId === "turn-a3"))
    .toBe(false);

  // 已完成的回复之后，下一条用户消息开始新的轮次。
  expect(chat.find((entry) => entry.type === "user" && entry.text === "下一个问题。")!.turnId)
    .toBe("turn-u2");
  expect(chat.find((entry) => entry.text === "按计划继续。")!.turnId).toBe("turn-u2");
});

it("历史中不足以确定边界的片段保持独立", () => {
  const chat = entriesToChat([
    { id: "u", parentId: null, type: "message", message: { role: "user", content: "问。" } },
    // 没有终止原因：既证明不了它是这轮的答复，也证明不了之后的运行属于这轮。
    { id: "old", parentId: "u", type: "message", message: { role: "assistant", content: [{ type: "text", text: "旧正文。" }] } },
    { id: "a", parentId: "old", type: "message", message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-x", name: "bash", arguments: { command: "npm test" } }],
      stopReason: "toolUse",
    } },
    { id: "t", parentId: "a", type: "message", message: {
      role: "toolResult", toolCallId: "call-x", toolName: "bash", content: [{ type: "text", text: "ok" }],
    } },
    { id: "f", parentId: "t", type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "完成。" }], stopReason: "stop",
    } },
  ]);

  expect(chat.map((entry) => entry.type)).toEqual([
    "user", "assistant", "turn", "assistant", "tool", "assistant",
  ]);
  expect(chat[0]!.turnId).toBeUndefined();
  expect(chat[1]!.turnId).toBeUndefined();
  const turn = chat[2]!;
  expect(turn).toMatchObject({ id: "turn-a", turnState: "completed" });
  expect(chat.slice(3).map((entry) => entry.turnId)).toEqual([turn.id, turn.id, turn.id]);
});

it("历史按助手终止原因标记中止与错误的轮次状态", () => {
  const chat = entriesToChat([
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: "写一半。" } },
    { id: "a1", parentId: "u1", type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "写到一半" }], stopReason: "aborted",
    } },
    { id: "u2", parentId: "a1", type: "message", message: { role: "user", content: "再试。" } },
    { id: "a2", parentId: "u2", type: "message", message: {
      role: "assistant", content: [], stopReason: "error",
    } },
  ]);

  expect(chat.filter((entry) => entry.type === "turn").map((entry) => entry.turnState))
    .toEqual(["stopped", "error"]);
});

it("无法确认边界的旧答复结束本轮，后续运行单独展示", () => {
  const chat = entriesToChat([
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: "修复登录。" } },
    { id: "a1", parentId: "u1", type: "message", message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-login", name: "bash", arguments: { command: "npm test" } }],
      stopReason: "toolUse",
    } },
    { id: "r1", parentId: "a1", type: "message", message: {
      role: "toolResult", toolCallId: "call-login", toolName: "bash",
      content: [{ type: "text", text: "ok" }],
    } },
    // 没有终止原因的旧助手消息：它可能已经结束了这一轮。
    { id: "old", parentId: "r1", type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "旧说明。" }],
    } },
    { id: "a2", parentId: "old", type: "message", message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-check", name: "bash", arguments: { command: "npm run check" } }],
      stopReason: "toolUse",
    } },
    { id: "r2", parentId: "a2", type: "message", message: {
      role: "toolResult", toolCallId: "call-check", toolName: "bash",
      content: [{ type: "text", text: "failed" }], isError: true,
    } },
    { id: "a3", parentId: "r2", type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "检查失败。" }], stopReason: "stop",
    } },
  ]);

  expect(chat.map((entry) => entry.type)).toEqual([
    "user", "turn", "assistant", "tool", "assistant",
    "turn", "assistant", "tool", "assistant",
  ]);
  const turns = chat.filter((entry) => entry.type === "turn");
  expect(turns.map((turn) => turn.id)).toEqual(["turn-u1", "turn-a2"]);
  // 旧正文保持可见，但不归属任何一轮。
  expect(chat.find((entry) => entry.text === "旧说明。")!.turnId).toBeUndefined();
  // 旧答复之后的运行自成一轮，失败工具不会再挂回最早的用户消息。
  expect(chat.find((entry) => entry.type === "user")!.turnId).toBe("turn-u1");
  expect(chat.find((entry) => entry.toolCallId === "call-check")!.turnId).toBe("turn-a2");
  expect(chat.find((entry) => entry.text === "检查失败。")!.turnId).toBe("turn-a2");
});

it("历史重建按轮次隔离同 ID 工具，各自保留参数、结果与行 ID", () => {
  const entries = ["first", "second"].flatMap((id) => [
    { id: `${id}-call`, type: "message", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id: "reused", name: "read", arguments: { path: id } }] } },
    { id: `${id}-result`, type: "message", message: { role: "toolResult", toolCallId: "reused", details: { output: id } } },
    { id: `${id}-end`, type: "message", message: { role: "assistant", stopReason: "stop", content: id } },
  ]);
  const tools = entriesToChat(entries).filter(({ type }) => type === "tool");
  expect(tools).toEqual(["first", "second"].map((id) => expect.objectContaining({
    turnId: `turn-${id}-call`, toolPhase: "finished", details: expect.objectContaining({ output: id, arguments: { path: id } }),
  })));
  expect(new Set(tools.map(({ id }) => id)).size).toBe(2);
});

it("用户消息里的图片块抽成元数据，文字只保留文本块", () => {
  const chat = entriesToChat([
    {
      id: "u1",
      parentId: null,
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看下这个报错" },
          { type: "image", mimeType: "image/png", data: "AAAA" },
        ],
      },
    },
  ]);
  expect(chat[0]).toMatchObject({
    id: "u1",
    type: "user",
    text: "看下这个报错",
    images: [{ mimeType: "image/png", bytes: 3 }],
    imageRef: "u1",
  });
  expect(chat[0]?.imageRef).toBe("u1");
});

it("只有图片的用户消息 text 为空字符串", () => {
  const chat = entriesToChat([
    {
      id: "u2",
      parentId: null,
      type: "message",
      message: { role: "user", content: [{ type: "image", mimeType: "image/jpeg", data: "AAAA" }] },
    },
  ]);
  expect(chat[0]?.text).toBe("");
  expect(chat[0]?.images).toEqual([{ mimeType: "image/jpeg", bytes: 3 }]);
});

it("custom_message 的图片块同样抽出，但 edit 类工具结果不受影响", () => {
  const chat = entriesToChat([
    {
      id: "c1",
      parentId: null,
      type: "custom_message",
      customType: "m-pi:note",
      display: true,
      content: [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/webp", data: "AAAA" }],
    },
  ]);
  expect(chat[0]?.images).toEqual([{ mimeType: "image/webp", bytes: 3 }]);
});
