import { expect, it, vi } from "vitest";
import { beginTurnCandidate, createViewState, finalizePending, reducePiLine } from "../src/server/sessions/events.js";
import type { ChatEntry } from "../src/shared/session.js";

it("handled 系统行不进入运行态，随后 agent_start 进入运行态", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "response", id: 1, command: "prompt", success: true, data: { disposition: "handled" } });
  expect(state.sawAgentStart).toBe(false);
  expect(state.entries.some((e) => e.type === "system")).toBe(true);
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  expect(state.sawAgentStart).toBe(true);
});

it("真实 message_update 增量合并，message_end 用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "好" } } });
  expect(state.entries[0]!.text).toBe("你好");
  expect(state.entries[0]!.pending).toBe(true);
  expect(state.sawAssistantDelta).toBe(true);
  reducePiLine(state, { kind: "event", name: "message_end", data: { message: { role: "assistant", content: [{ type: "text", text: "你好！" }] } } });
  expect(state.entries.find((entry) => entry.type === "assistant")!.text).toBe("你好！");
  expect(state.entries.find((entry) => entry.type === "assistant")!.pending).not.toBe(true);
});

it("工具调用与结果按 toolCallId 配对", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: { toolCallId: "t1", toolName: "bash" } });
  reducePiLine(state, { kind: "event", name: "tool_execution_end", data: { toolCallId: "t1", result: { output: "ok" } } });
  expect(state.entries.find((entry) => entry.toolCallId === "t1")).toMatchObject({ toolName: "bash" });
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

it("嵌套 text_end 用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "草" } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "草稿正文" } } });
  expect(state.entries.find((entry) => entry.type === "assistant")?.text).toBe("草稿正文");
});

it("嵌套 thinking_delta 进入 thinking 字段，thinking_end 用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "思考" },
  } });
  expect(state.entries[0]).toMatchObject({ thinking: "思考" });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "thinking_end", contentIndex: 1, content: "完整思考" },
  } });
  expect(state.entries.find((entry) => entry.thinking === "完整思考")).toBeDefined();
});

it("嵌套 toolcall_end 生成工具卡片", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 2 },
  } });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 2,
      toolCall: { id: "t2", name: "bash", arguments: { command: "ls" } },
    },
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

it("message_end 用权威内容替换流式条目且不产生重复条目", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "旧内容" },
  } });
  expect(state.entries[0]?.text).toBe("旧内容");
  reducePiLine(state, { kind: "event", name: "message_end", data: {
    message: { role: "assistant", content: [{ type: "text", text: "新内容" }] },
  } });
  expect(state.entries.find((entry) => entry.type === "assistant")?.text).toBe("新内容");
  expect(state.entries.filter((entry) => entry.type === "assistant")).toHaveLength(1);
});

it("assistant 错误消息生成临时系统行并记录错误", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_end", data: {
    message: {
      role: "assistant", content: [], stopReason: "error",
      errorMessage: "auth_unavailable: Invalid API key",
    },
  } });
  expect(state.error).toBe("auth_unavailable: Invalid API key");
  expect(state.entries.find((entry) => entry.type === "system")?.text)
    .toBe("模型调用失败：auth_unavailable: Invalid API key");
  expect(state.entries.some((entry) => entry.type === "assistant")).toBe(false);
});

it("未知事件与解析错误不改变视图", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "queue_update", data: { size: 2 } });
  reducePiLine(state, { kind: "parse-error", raw: "坏行" });
  expect(state.entries).toEqual([]);
  expect(state.sawAgentStart).toBe(false);
  expect(state.pendingExtensions).toEqual([]);
});

it("message_end 从 content 块重建 assistant 文本与思考", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "片段" },
  } });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先想" },
  } });
  reducePiLine(state, { kind: "event", name: "message_end", data: {
    message: { role: "assistant", content: [
      { type: "thinking", thinking: "先想完整" },
      { type: "text", text: "完整内容" },
    ] },
  } });
  const entry = state.entries.find((item) => item.type === "assistant")!;
  expect(entry.text).toBe("完整内容");
  expect(entry.thinking).toBe("先想完整");
});

it("跨多个 delta 累积到同一条目", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" } } });
  expect(state.entries.find((entry) => entry.type === "assistant")?.text).toBe("你");
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "好" } } });
  expect(state.entries[0]?.text).toBe("你好");
  expect(state.entries.filter((entry) => entry.type === "assistant")).toHaveLength(1);
  expect(state.entries.find((entry) => entry.type === "assistant")?.text).toBe("你好");
});

it("流式文本进入 entries 的 pending 条目，message_end 原地转正", () => {
  const state = createViewState();
  const begin = reducePiLine(state, {
    kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } },
  });
  expect(begin).toEqual([
    { op: "entry.begin", entry: expect.objectContaining({ type: "assistant", text: "", pending: true }) },
  ]);
  const id = state.currentAssistantId!;
  const append = reducePiLine(state, {
    kind: "event", name: "message_update",
    data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" } },
  });
  expect(append).toEqual([{ op: "entry.append", id, field: "text", offset: 0, text: "你" }]);
  const finalize = reducePiLine(state, {
    kind: "event", name: "message_end",
    data: { message: { role: "assistant", content: [{ type: "text", text: "你好！" }] } },
  });
  expect(finalize).toEqual([
    { op: "entry.finalize", entry: expect.objectContaining({ id, text: "你好！" }) },
  ]);
  expect(state.entries).toHaveLength(1);
  expect(state.entries[0]).toMatchObject({ id, text: "你好！" });
  expect(state.entries[0].pending).not.toBe(true);
});

it("工具结束合并 arguments 与 result，命令在完成后仍可读", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: {
    toolCallId: "t1", toolName: "bash", args: { command: "npm test" },
  } });
  reducePiLine(state, { kind: "event", name: "tool_execution_end", data: {
    toolCallId: "t1", durationMs: 1200, isError: false,
    result: { content: [{ type: "text", text: "ok" }], details: {} },
  } });
  const tool = state.entries.find((entry) => entry.toolCallId === "t1")!;
  expect(tool.details).toMatchObject({
    arguments: { command: "npm test" }, durationMs: 1200, isError: false,
  });
  expect(JSON.stringify(tool.details)).toContain("\"ok\"");
});

it("中止时保留 pending 的半截正文并标记 interrupted", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: {
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写到一半" },
  } });
  const ops = finalizePending(state, true);
  expect(ops).toEqual([
    { op: "entry.finalize", entry: expect.objectContaining({ text: "写到一半", interrupted: true }) },
  ]);
  expect(state.entries[0]).toMatchObject({ text: "写到一半", interrupted: true });
  expect(state.entries[0].pending).not.toBe(true);
});

it("工具卡排在 pending assistant 之后", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "t1", name: "bash", arguments: { command: "npm test" } } } } });
  expect(state.entries.map((e) => e.type)).toEqual(["assistant", "tool"]);
  expect(state.entries[0].pending).toBe(true);
});

function withCandidate(state: ReturnType<typeof createViewState>, text: string) {
  const userEntry: ChatEntry = { id: "user-1", type: "user", text };
  state.entries.push(userEntry);
  beginTurnCandidate(state, userEntry);
  return userEntry;
}

function matchingUserMessage(state: ReturnType<typeof createViewState>, userText: string): void {
  reducePiLine(state, { kind: "event", name: "message_start", data: {
    message: { role: "user", content: [{ type: "text", text: userText }] },
  } });
}

it("文本一致的 pi 用户消息要等 prompt 结果，handled 之后不发布归属", () => {
  const state = createViewState();
  withCandidate(state, "检查");
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  matchingUserMessage(state, "检查");
  // 结果未到：文本一致只是证据之一，扩展自己启动的运行也可能写出同样文字。
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBeUndefined();

  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "handled" } });
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBeUndefined();
});

it("started 结果把已匹配文本的运行回填到乐观气泡", () => {
  const state = createViewState();
  withCandidate(state, "检查");
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  matchingUserMessage(state, "检查");
  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "started" } });

  const turn = state.entries.find((entry) => entry.type === "turn")!;
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBe(turn.id);
});

it("started 先到达时第一条运行就是这次 prompt 的运行", () => {
  const state = createViewState();
  withCandidate(state, "问");
  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "started" } });
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });

  const turn = state.entries.find((entry) => entry.type === "turn")!;
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBe(turn.id);
});

it("响应前启动两个运行时不回填乐观气泡", () => {
  const state = createViewState();
  withCandidate(state, "问");
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  reducePiLine(state, { kind: "event", name: "agent_settled", data: {} });
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "started" } });

  expect(state.entries.filter((entry) => entry.type === "turn")).toHaveLength(2);
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBeUndefined();
});

it("两轮写出同样的用户文字时 started 无法唯一归属", () => {
  const state = createViewState();
  withCandidate(state, "检查");
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  matchingUserMessage(state, "检查");
  reducePiLine(state, { kind: "event", name: "agent_settled", data: {} });
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  matchingUserMessage(state, "检查");
  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "started" } });

  // 两条作品都写了同样的用户文字：无论哪条是 prompt 的运行，归属都不能确定。
  expect(state.entries.filter((entry) => entry.type === "turn")).toHaveLength(2);
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBeUndefined();
});

it("确认窗口之前的运行写出同样文字时仍归属窗口内的运行", () => {
  const state = createViewState();
  // A 在 prompt 之前就已经在跑。
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  withCandidate(state, "检查");
  // prompt 登记候选之后，A 才写出同样的用户文字。
  matchingUserMessage(state, "检查");
  reducePiLine(state, { kind: "event", name: "agent_settled", data: {} });
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  matchingUserMessage(state, "检查");
  reducePiLine(state, { kind: "response", command: "prompt", success: true, data: { disposition: "started" } });

  const turns = state.entries.filter((entry) => entry.type === "turn");
  expect(turns).toHaveLength(2);
  // 只有第二条运行在确认窗口内，气泡必须归给它。
  expect(state.entries.find((entry) => entry.id === "user-1")!.turnId).toBe(turns[1]!.id);
});

it("启动工具卡跨过重建边界接收实时声明、进度与结果，同 ID 历史卡保持原样", () => {
  const state = createViewState();
  const historical: ChatEntry = {
    id: "tool-reused", type: "tool", text: "旧工具", turnId: "historical", toolCallId: "reused",
    toolPhase: "finished", details: { output: "旧结果" },
  };
  state.entries.push(historical);
  const event = (name: string, data = {}) => reducePiLine(state, { kind: "event", name, data });
  const call = { type: "toolCall", id: "reused", name: "read", arguments: { path: "new" } };
  event("agent_start");
  const turnId = state.currentTurnId;
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: { toolCallId: call.id } }, {});
  const active = state.entries.find((entry) => entry.type === "tool" && entry.turnId === turnId)!;
  event("message_update", { assistantMessageEvent: { type: "toolcall_end", toolCall: call } });
  expect(state.entries.find(({ id }) => id === active.id)).toMatchObject({ details: { arguments: call.arguments } });
  event("message_end", { message: { role: "assistant", content: [{ ...call, arguments: { path: "final" } }] } });
  expect(state.entries.find(({ id }) => id === active.id)).toMatchObject({ details: { arguments: { path: "final" } } });
  event("tool_execution_update", { toolCallId: call.id, partialResult: "进度" });
  event("tool_execution_end", { toolCallId: call.id, result: { output: "新结果" } });
  event("agent_settled");
  expect(state.entries.filter(({ type }) => type === "tool")).toEqual([
    historical,
    expect.objectContaining({ id: active.id, turnId, toolPhase: "finished", details: {
      arguments: { path: "final" }, partialResult: "进度", output: "新结果",
    } }),
  ]);
});

it("同一轮的歧义卡保留，回放与收尾只更新隔离卡", () => {
  const state = createViewState();
  const event = (name: string, data = {}) => reducePiLine(state, { kind: "event", name, data });
  event("agent_start");
  const turnId = state.currentTurnId!;
  const ambiguous = ["a", "b"].map((id): ChatEntry => ({
    id, turnId, type: "tool", text: id, toolCallId: "duplicate", toolPhase: "unknown",
  }));
  state.entries.push(...ambiguous);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    event("tool_execution_start", { toolCallId: "duplicate" });
    event("tool_execution_update", { toolCallId: "duplicate", partialResult: "进度" });
    const isolated = state.entries.find((entry) => entry.type === "tool" && !ambiguous.includes(entry))!;
    expect(isolated).toMatchObject({ turnId, toolPhase: "running", details: { partialResult: "进度" } });
    expect(state.entries.filter(({ type }) => type === "tool")).toHaveLength(3);
    event("agent_settled");
    expect(state.entries.filter(({ type }) => type === "tool")).toEqual([
      ...ambiguous, expect.objectContaining({ id: isolated.id, toolPhase: "unknown" }),
    ]);
    expect(warnings).toHaveBeenCalledTimes(1);
  } finally {
    warnings.mockRestore();
  }
});

it("仅本轮执行证据能恢复未知工具，收尾不改其它轮次", () => {
  const state = createViewState();
  const event = (name: string, data = {}) => reducePiLine(state, { kind: "event", name, data });
  event("agent_start");
  const turnId = state.currentTurnId!;
  state.entries.push(
    { id: "other", type: "tool", text: "", turnId: "prior", toolCallId: "other", toolPhase: "running" },
    { id: "current", type: "tool", text: "", turnId, toolCallId: "current", toolPhase: "unknown" },
  );
  event("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "current", name: "read" }] } });
  expect(state.entries.find(({ id }) => id === "current")?.toolPhase).toBe("unknown");
  event("tool_execution_update", { toolCallId: "current", partialResult: "进度" });
  expect(state.entries.find(({ id }) => id === "current")?.toolPhase).toBe("running");
  event("agent_settled");
  expect(state.entries.find(({ id }) => id === "current")?.toolPhase).toBe("unknown");
  expect(state.entries.find(({ id }) => id === "other")?.toolPhase).toBe("running");
});
