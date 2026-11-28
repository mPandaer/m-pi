import { expect, it } from "vitest";
import { createViewState, flushDraft, reducePiLine } from "../src/server/sessions/events.js";

it("handled 系统行不进入运行态，随后 agent_start 进入运行态", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "response", id: 1, command: "prompt", success: true, data: { disposition: "handled" } });
  expect(state.sawAgentStart).toBe(false);
  expect(state.entries.some((e) => e.type === "system")).toBe(true);
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  expect(state.sawAgentStart).toBe(true);
});

it("按 contentIndex 合并 delta，end 事件用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { messageId: "m1" } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 0, delta: "你" } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 0, delta: "好" } });
  expect(state.draft[0]!.text).toBe("你好");
  reducePiLine(state, { kind: "event", name: "message_end", data: { message: { id: "m1", role: "assistant", content: "你好！" } } });
  flushDraft(state);
  expect(state.entries.find((e) => e.id === "m1")!.text).toBe("你好！");
  expect(state.draft).toEqual([]);
});

it("工具调用与结果按 toolCallId 配对", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: { toolCallId: "t1", toolName: "bash" } });
  reducePiLine(state, { kind: "event", name: "tool_execution_end", data: { toolCallId: "t1", result: { output: "ok" } } });
  flushDraft(state);
  expect(state.entries.find((e) => e.toolCallId === "t1")).toMatchObject({ toolName: "bash" });
});

it("多个扩展弹窗按到达顺序排队，回答后移除对应项", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "extension", request: { id: "r1", method: "confirm", message: "A?" } });
  reducePiLine(state, { kind: "extension", request: { id: "r2", method: "input", placeholder: "B?" } });
  expect(state.pendingExtensions).toEqual([
    { requestId: "r1", kind: "confirm", message: "A?" },
    { requestId: "r2", kind: "input", placeholder: "B?" },
  ]);
  state.pendingExtensions = state.pendingExtensions.filter((r) => r.requestId !== "r1");
  expect(state.pendingExtensions.map((r) => r.requestId)).toEqual(["r2"]);
});

it("select/editor 请求保留选项与预填内容", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "extension", request: {
    id: "s1", method: "select", title: "选择", options: ["A", 1, "B"],
  } });
  reducePiLine(state, { kind: "extension", request: {
    id: "e1", method: "editor", title: "编辑", prefill: "第一行",
  } });
  expect(state.pendingExtensions).toEqual([
    { requestId: "s1", kind: "select", title: "选择", options: ["A", "B"] },
    { requestId: "e1", kind: "editor", title: "编辑", prefill: "第一行" },
  ]);
});

it("extension_ui_request notify 生成临时系统行，其余火并忘方法被忽略", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "extension", request: {
    id: "n1", method: "notify", message: "注意", notifyType: "warning",
  } });
  reducePiLine(state, { kind: "extension", request: { id: "st", method: "setStatus", statusText: "运行中" } });
  reducePiLine(state, { kind: "extension", request: { id: "wd", method: "setWidget", widgetLines: ["x"] } });
  reducePiLine(state, { kind: "extension", request: { id: "tt", method: "setTitle", title: "t" } });
  reducePiLine(state, { kind: "extension", request: { id: "ed", method: "set_editor_text", text: "x" } });
  expect(state.entries).toHaveLength(1);
  expect(state.entries[0]).toMatchObject({ type: "system", text: "注意", temporary: true });
  expect(state.pendingExtensions).toEqual([]);
});

it("事件与增量重叠时按 id 去重", () => {
  const state = createViewState();
  const e: any = { id: "m1", type: "assistant", text: "A" };
  reducePiLine(state, { kind: "event", name: "entry_appended", data: { entry: e } });
  reducePiLine(state, { kind: "event", name: "entry_appended", data: { entry: e } });
  expect(state.entries.filter((x) => x.id === "m1")).toHaveLength(1);
});

it("agent_settled 结束运行态", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  reducePiLine(state, { kind: "event", name: "agent_settled", data: {} });
  expect(state.sawAgentSettled).toBe(true);
});

it("text_end 用权威内容替换草稿并写入 entries", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 0, delta: "草" } });
  reducePiLine(state, { kind: "event", name: "text_end", data: { messageId: "m1", contentIndex: 0, content: "草稿正文" } });
  expect(state.entries.find((entry) => entry.id === "m1")?.text).toBe("草稿正文");
  expect(state.draft).toEqual([]);
});

it("thinking delta 按 contentIndex 进入 thinking 字段，thinking_end 用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 1, type: "thinking", delta: "思考" } });
  expect(state.draft[0]).toMatchObject({ contentIndex: 1, thinking: "思考" });
  reducePiLine(state, { kind: "event", name: "thinking_end", data: { messageId: "m1", contentIndex: 1, content: "完整思考" } });
  expect(state.entries.find((entry) => entry.id === "m1#1")?.thinking).toBe("完整思考");
});

it("toolcall delta 与 toolcall_end 生成工具卡片", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 2, type: "toolcall", delta: "bash" } });
  reducePiLine(state, { kind: "event", name: "toolcall_end", data: {
    messageId: "m1", contentIndex: 2,
    toolCall: { id: "t2", name: "bash", arguments: { command: "ls" } },
  } });
  expect(state.entries.find((entry) => entry.toolCallId === "t2")).toMatchObject({ toolName: "bash" });
});

it("tool_execution_update 按 toolCallId 更新已有工具卡片", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: { toolCallId: "t3", toolName: "read" } });
  reducePiLine(state, { kind: "event", name: "tool_execution_update", data: { toolCallId: "t3", partialResult: "读取中" } });
  expect(state.entries).toHaveLength(1);
  expect(state.entries[0]?.details).toMatchObject({ partialResult: "读取中" });
});

it("extension_error 与 notify 生成临时系统行，不写回 pi", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "extension_error", data: { message: "扩展加载失败" } });
  reducePiLine(state, { kind: "event", name: "notify", data: { message: "资源已重载" } });
  expect(state.entries.filter((entry) => entry.type === "system").map((entry) => entry.text))
    .toEqual(["扩展加载失败", "资源已重载"]);
  expect(state.entries.every((entry) => entry.temporary === true)).toBe(true);
});

it("compaction 事件生成压缩分隔行", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "compaction", data: {} });
  expect(state.entries.some((entry) => entry.type === "compaction" && entry.text === "上下文已压缩")).toBe(true);
});

it("flushDraft 按 id 覆盖同 id 条目且不重复", () => {
  const state = createViewState();
  state.entries = [{ id: "m1", type: "assistant", text: "旧内容" }];
  state.draft = [{ id: "m1", type: "assistant", text: "累积内容" }];
  flushDraft(state);
  expect(state.entries).toEqual([{ id: "m1", type: "assistant", text: "累积内容" }]);
  expect(state.draft).toEqual([]);
});

it("message_end 覆盖同 id 的旧条目", () => {
  const state = createViewState();
  state.entries = [{ id: "m1", type: "assistant", text: "旧内容" }];
  reducePiLine(state, { kind: "event", name: "message_end", data: { message: { id: "m1", role: "assistant", content: "新内容" } } });
  expect(state.entries.find((entry) => entry.id === "m1")?.text).toBe("新内容");
});

it("未知事件与解析错误不改变视图", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "queue_update", data: { size: 2 } });
  reducePiLine(state, { kind: "parse-error", raw: "坏行" });
  expect(state.entries).toEqual([]);
  expect(state.sawAgentStart).toBe(false);
  expect(state.pendingExtensions).toEqual([]);
});

it("text_end 从嵌套 message 中取权威内容", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    messageId: "m2", contentIndex: 0, content: { type: "text", text: "片段" },
  } });
  expect(state.draft[0]?.text).toBe("片段");
  reducePiLine(state, { kind: "event", name: "text_end", data: {
    messageId: "m2", contentIndex: 0, message: { content: "完整内容" },
  } });
  expect(state.entries.find((entry) => entry.id === "m2")?.text).toBe("完整内容");
});

it("跨两次 flush 的 delta 累积到同一条目", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m3", contentIndex: 0, delta: "你" } });
  flushDraft(state);
  expect(state.entries.find((entry) => entry.id === "m3")?.text).toBe("你");
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m3", contentIndex: 0, delta: "好" } });
  expect(state.draft[0]?.text).toBe("你好");
  flushDraft(state);
  expect(state.entries.filter((entry) => entry.id === "m3")).toHaveLength(1);
  expect(state.entries.find((entry) => entry.id === "m3")?.text).toBe("你好");
});
