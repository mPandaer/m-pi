import { expect, it } from "vitest";
import type { AssistantEnd, ChatEntry, ToolPhase, TurnState } from "../../src/shared/session.js";
import { projectPromptRows } from "../../client/src/core/chat-rows.js";
import type { ChatRow, ProcessRow } from "../../client/src/core/chat-rows.js";

function user(id: string, text: string, turnId?: string): ChatEntry {
  return { id, type: "user", text, ...(turnId === undefined ? {} : { turnId }) };
}

function turn(id: string, turnState: TurnState = "completed"): ChatEntry {
  return { id, type: "turn", text: "", turnState };
}

function assistant(id: string, text: string, assistantEnd: AssistantEnd): ChatEntry {
  return { id, type: "assistant", text, assistantEnd };
}

/** 中间过渡正文：确认以工具调用结束。 */
function aiTool(id: string, text: string): ChatEntry {
  return assistant(id, text, "tool");
}

function ai(id: string, text: string): ChatEntry {
  return assistant(id, text, "final");
}

function tool(
  id: string,
  toolName: string,
  turnId: string,
  details: unknown,
  toolPhase: ToolPhase = "finished",
): ChatEntry {
  return { id, type: "tool", text: toolName, toolCallId: `call-${id}`, toolName, turnId, toolPhase, details };
}

function system(id: string, text: string): ChatEntry {
  return { id, type: "system", text };
}

function compaction(id: string): ChatEntry {
  return { id, type: "compaction", text: "上下文已压缩" };
}

/** 把一行缩成便于整体比较的字符串：过程行写卡片，条目行写类型与 id。 */
function describeRow(row: ChatRow): string {
  if (row.kind === "process") return `card:${row.toolCount}`;
  if (row.kind === "interruption") return `interruption:${row.state}`;
  return `${row.entry.type}:${row.entry.id}${row.processId === undefined ? "" : ":in"}`;
}

function processRow(rows: readonly ChatRow[]): ProcessRow {
  const row = rows.find((item) => item.kind === "process");
  if (row === undefined || row.kind !== "process") throw new Error("没有执行过程卡");
  return row;
}

it("一次提问只有一张卡，卡紧跟提问，结论在卡后", () => {
  const rows = projectPromptRows(
    [user("u1", "加个按钮"), turn("t1"), tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }), turn("t2"), ai("a1", "好了")],
    new Set(),
  );
  expect(rows.map((r) => (r.kind === "process" ? `card:${r.toolCount}` : r.kind === "interruption" ? r.kind : r.entry.type)))
    .toEqual(["user", "card:1", "assistant"]);
});

it("中间过渡正文收进卡内，不占主对话", () => {
  const rows = projectPromptRows(
    [user("u1", "x"), turn("t1"), aiTool("a1", "先看看"), turn("t2"), ai("a2", "完成")],
    new Set(),
  );
  expect(rows.filter((r) => r.kind === "entry" && r.entry.type === "assistant").length).toBe(1);
  const expanded = projectPromptRows(
    [user("u1", "x"), turn("t1"), aiTool("a1", "先看看"), turn("t2"), ai("a2", "完成")],
    new Set(["process-prompt-t1"]),
  );
  expect(expanded.map(describeRow)).toEqual(["user:u1", "card:0", "assistant:a1:in", "assistant:a2"]);
});

it("展开后卡内按时间序包含所有步骤", () => {
  const entries = [
    user("u1", "查一下"),
    turn("t1"),
    tool("x1", "read", "t1", { arguments: { path: "src/login.ts" } }),
    aiTool("a1", "先看看"),
    turn("t2"),
    tool("x2", "bash", "t2", { arguments: { command: "pnpm test" } }, "running"),
    ai("a2", "完成"),
  ];
  const cardId = "process-prompt-t1";
  const rows = projectPromptRows(entries, new Set([cardId]));
  expect(rows.map(describeRow)).toEqual([
    "user:u1",
    "card:2",
    "tool:x1:in",
    "assistant:a1:in",
    "tool:x2:in",
    "assistant:a2",
  ]);
  for (const row of rows) {
    if (row.kind === "entry" && row.processId !== undefined) expect(row.processId).toBe(cardId);
  }
});

it("纯问答不产生卡", () => {
  const rows = projectPromptRows([user("u1", "你好"), turn("t1"), ai("a1", "你好，有什么可以帮你")], new Set());
  expect(rows.map(describeRow)).toEqual(["user:u1", "assistant:a1"]);
});

it("卡的 id 取段内第一个 turnId，turnIds 收集该段全部 turn", () => {
  const rows = projectPromptRows(
    [
      user("u1", "两步", "t1"),
      turn("t1"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
      turn("t2"),
      tool("x2", "edit", "t2", { arguments: { path: "client/src/mobile/Composer.tsx" } }),
      ai("a1", "完成"),
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.id).toBe("process-prompt-t1");
  expect(card.turnId).toBe("t1");
  expect(card.turnIds).toEqual(["t1", "t2"]);
  expect(card.state).toBe("completed");
});

it("运行中的卡取最后一个运行中工具的活动文案", () => {
  const rows = projectPromptRows(
    [
      user("u1", "跑测试"),
      turn("t1", "running"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }, "running"),
      tool("x2", "edit", "t1", { arguments: { path: "client/src/mobile/Composer.tsx" } }, "running"),
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.state).toBe("running");
  expect(card.progress).toBe("正在修改 Composer.tsx");
  expect(rows.map(describeRow)).toEqual(["user:u1", "card:2"]);
});

it("停止中的卡提示正在停止", () => {
  const rows = projectPromptRows(
    [
      user("u1", "跑测试"),
      turn("t1", "stopping"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.state).toBe("stopping");
  expect(card.progress).toBe("正在停止");
});

it("没有运行中工具但助手在思考时提示正在思考", () => {
  const rows = projectPromptRows(
    [
      user("u1", "想想"),
      turn("t1", "running"),
      { id: "a1", type: "assistant", text: "", thinking: "推理中", pending: true },
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.state).toBe("running");
  expect(card.progress).toBe("正在思考");
});

it("运行中但没有工具或思考证据时提示处理中", () => {
  const rows = projectPromptRows(
    [
      user("u1", "跑测试"),
      turn("t1", "running"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.state).toBe("running");
  expect(card.progress).toBe("处理中");
});

it("结束后的卡没有运行中活动", () => {
  const rows = projectPromptRows(
    [
      user("u1", "跑测试"),
      turn("t1"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" }, exitCode: 1 }),
      ai("a1", "失败"),
    ],
    new Set(),
  );
  const card = processRow(rows);
  expect(card.progress).toBeNull();
  expect(card.failedCount).toBe(1);
});

it("system / compaction / 中断行排在卡与结论之后", () => {
  const rows = projectPromptRows(
    [
      user("u1", "跑一下"),
      turn("t1"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
      turn("t2", "stopped"),
      assistant("a1", "被中止", "aborted"),
      system("s1", "系统消息"),
      compaction("c1"),
    ],
    new Set(),
  );
  expect(rows.map(describeRow)).toEqual(["user:u1", "card:1", "assistant:a1", "interruption:stopped", "system:s1", "compaction:c1"]);
  expect(processRow(rows).state).toBe("stopped");
});

it("卡之前没有提问的条目按时间序原样展示", () => {
  const rows = projectPromptRows(
    [compaction("c1"), system("s1", "系统消息"), ai("a1", "旧正文"), user("u1", "继续"), turn("t1"), ai("a2", "好")],
    new Set(),
  );
  expect(rows.map(describeRow)).toEqual(["compaction:c1", "system:s1", "assistant:a1", "user:u1", "assistant:a2"]);
});

it("连续两条提问各自成段，各出一张卡", () => {
  const rows = projectPromptRows(
    [
      user("u1", "第一问"),
      turn("t1"),
      tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
      ai("a1", "第一答"),
      user("u2", "第二问"),
      turn("t2"),
      tool("x2", "edit", "t2", { arguments: { path: "client/src/mobile/ChatFeed.tsx" } }),
      ai("a2", "第二答"),
    ],
    new Set(),
  );
  expect(rows.map(describeRow)).toEqual([
    "user:u1",
    "card:1",
    "assistant:a1",
    "user:u2",
    "card:1",
    "assistant:a2",
  ]);
  expect(rows.flatMap((row) => row.kind === "process" ? [row.id] : []))
    .toEqual(["process-prompt-t1", "process-prompt-t2"]);
});

it("结论带思考时，卡内只保留它的思考，正文不重复", () => {
  const entries: ChatEntry[] = [
    user("u1", "想清楚再动手"),
    turn("t1"),
    tool("x1", "bash", "t1", { arguments: { command: "pnpm test" } }),
    {
      id: "a1",
      type: "assistant",
      text: "结论正文",
      thinking: "先想清楚再回答",
      assistantEnd: "final",
      turnId: "t1",
    },
  ];
  const rows = projectPromptRows(entries, new Set(["process-prompt-t1"]));
  const mainRow = rows.find((row) => row.kind === "entry" && row.id === "a1");
  const cardRow = rows.find((row) => row.kind === "entry" && row.id === "process-prompt-t1:a1");
  expect(mainRow?.kind === "entry" ? mainRow.thinkingInProcess : undefined).toBe(true);
  expect(cardRow?.kind === "entry" ? cardRow.thinkingOnly : undefined).toBe(true);
  expect(cardRow?.kind === "entry" ? cardRow.entry.thinking : undefined).toBe("先想清楚再回答");
});

it("段内没有 turn 证据时退回逐条展示，不丢内容", () => {
  const rows = projectPromptRows(
    [
      user("u1", "继续"),
      ai("a1", "没有轮次的回答"),
      { id: "x1", type: "tool", text: "bash", toolCallId: "call-x1", toolName: "bash", details: { arguments: { command: "pnpm test" } } },
    ],
    new Set(),
  );
  expect(rows.map(describeRow)).toEqual(["user:u1", "assistant:a1", "tool:x1"]);
});
