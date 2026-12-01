/**
 * 同源对话夹具：一份内容同时产出 pi 的实时事件流与 `get_entries` 持久条目。
 *
 * 场景是一轮多步回复：两段思考、两段正文、两个工具调用（bash 失败、read 没有结果），
 * 最后是独立的助手正文。实时与历史两侧都用这里的常量，断言才能证明归约结果一致。
 */
import type { PiEntry } from "../../src/shared/session.js";
import type { PiLine } from "../../src/server/rpc/client.js";

export const STOP_LATE_EVENT_DELAY_MS = 8_000;

export const CHAT_PROCESS = {
  user: "帮我修复登录问题。",
  firstThinking: "先确认问题。",
  firstText: "先读。",
  secondThinking: "再确认影响。",
  secondText: "再查。",
  finalText: "登录问题已修复。",
} as const;

export const BASH_CALL_ID = "call-bash";
export const READ_CALL_ID = "call-read";

const BASH_ARGUMENTS = { command: "npm test" };
const READ_ARGUMENTS = { path: "src/login.ts" };
const BASH_RESULT_DETAILS = { command: "npm test", exitCode: 1 };
const BASH_RESULT_TEXT = "tests failed";

/** 断言用的期望值：多块正文与思考按 contentIndex 顺序拼接。 */
export const CHAT_PROCESS_EXPECTED = {
  text: `${CHAT_PROCESS.firstText}${CHAT_PROCESS.secondText}`,
  thinking: `${CHAT_PROCESS.firstThinking}${CHAT_PROCESS.secondThinking}`,
  bashArguments: BASH_ARGUMENTS,
  readArguments: READ_ARGUMENTS,
  bashResultText: BASH_RESULT_TEXT,
} as const;

type ContentBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

/** 第一条助手消息的块顺序就是 pi 的 contentIndex。 */
export const CHAT_PROCESS_CONTENT: ContentBlock[] = [
  { type: "thinking", thinking: CHAT_PROCESS.firstThinking },
  { type: "text", text: CHAT_PROCESS.firstText },
  { type: "thinking", thinking: CHAT_PROCESS.secondThinking },
  { type: "text", text: CHAT_PROCESS.secondText },
  { type: "toolCall", id: BASH_CALL_ID, name: "bash", arguments: BASH_ARGUMENTS },
  { type: "toolCall", id: READ_CALL_ID, name: "read", arguments: READ_ARGUMENTS },
];

/** 逐块流式：先给去掉收尾标点的增量，再给权威内容，模拟真实 provider 的差异。 */
function draftOf(value: string): string {
  return value.slice(0, -1);
}

function event(name: string, data: Record<string, unknown>): PiLine {
  return { kind: "event", name, data };
}

function blockEvents(blocks: ContentBlock[]): PiLine[] {
  const events: PiLine[] = [];
  blocks.forEach((block, contentIndex) => {
    if (block.type === "thinking") {
      events.push(event("message_update", { assistantMessageEvent: { type: "thinking_start", contentIndex } }));
      events.push(event("message_update", { assistantMessageEvent: {
        type: "thinking_delta", contentIndex, delta: draftOf(block.thinking),
      } }));
      events.push(event("message_update", { assistantMessageEvent: {
        type: "thinking_end", contentIndex, content: block.thinking,
      } }));
      return;
    }
    if (block.type === "text") {
      events.push(event("message_update", { assistantMessageEvent: { type: "text_start", contentIndex } }));
      events.push(event("message_update", { assistantMessageEvent: {
        type: "text_delta", contentIndex, delta: draftOf(block.text),
      } }));
      events.push(event("message_update", { assistantMessageEvent: {
        type: "text_end", contentIndex, content: block.text,
      } }));
      return;
    }
    events.push(event("message_update", { assistantMessageEvent: {
      type: "toolcall_start", contentIndex, id: block.id, toolName: block.name,
    } }));
    events.push(event("message_update", { assistantMessageEvent: {
      type: "toolcall_end", contentIndex, toolCall: block,
    } }));
  });
  return events;
}

/** 同一条助手消息的权威内容（message_end 携带）。 */
function assistantMessage(): Record<string, unknown> {
  return { role: "assistant", content: CHAT_PROCESS_CONTENT, stopReason: "toolUse" };
}

/** 实时事件流：流式内容 → 工具执行（bash 失败、read 无结果）→ 最终正文。 */
export function chatProcessEvents(): PiLine[] {
  return [
    event("agent_start", {}),
    event("message_start", { message: { role: "assistant", content: [] } }),
    ...blockEvents(CHAT_PROCESS_CONTENT),
    event("message_end", { message: assistantMessage() }),
    event("tool_execution_start", { toolCallId: BASH_CALL_ID, toolName: "bash", args: BASH_ARGUMENTS }),
    event("tool_execution_end", {
      toolCallId: BASH_CALL_ID,
      toolName: "bash",
      durationMs: 12,
      isError: true,
      result: {
        content: [{ type: "text", text: BASH_RESULT_TEXT }],
        details: BASH_RESULT_DETAILS,
      },
    }),
    event("message_start", { message: { role: "assistant", content: [] } }),
    event("message_update", { assistantMessageEvent: {
      type: "text_delta", contentIndex: 0, delta: CHAT_PROCESS.finalText,
    } }),
    event("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: CHAT_PROCESS.finalText }],
        stopReason: "stop",
      },
    }),
    // read 工具始终没有执行结果：运行结束后只能确认结果未知。
    event("agent_settled", { aborted: false }),
  ];
}

/** pi 持久化的同一段对话；bash 有 toolResult，read 只有调用块。 */
export function chatProcessEntries(user: string = CHAT_PROCESS.user): PiEntry[] {
  return [
    {
      id: "user-1",
      parentId: null,
      type: "message",
      message: { role: "user", content: user },
    },
    {
      id: "assistant-1",
      parentId: "user-1",
      type: "message",
      message: assistantMessage(),
    },
    {
      id: "tool-result-bash",
      parentId: "assistant-1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: BASH_CALL_ID,
        toolName: "bash",
        content: [{ type: "text", text: BASH_RESULT_TEXT }],
        details: BASH_RESULT_DETAILS,
        isError: true,
      },
    },
    {
      id: "assistant-2",
      parentId: "tool-result-bash",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: CHAT_PROCESS.finalText }],
        stopReason: "stop",
      },
    },
  ];
}

/** handled 扩展不落用户消息，调用块、结果与正文共同描述独立的部署过程。 */
export function deployChatProcess() {
  const call = { type: "toolCall", id: "deploy-check", name: "bash", arguments: { command: "git status" } };
  const assistantCall = {
    role: "assistant",
    content: [{ type: "text", text: "先检查工作区。" }, call],
    stopReason: "toolUse",
  };
  const result = {
    content: [{ type: "text", text: "工作区干净" }],
    details: { command: call.arguments.command, exitCode: 0 },
  };
  const toolResult = { role: "toolResult", toolCallId: call.id, toolName: call.name, ...result, isError: false };
  const reply = { role: "assistant", content: [{ type: "text", text: "部署命令已收到" }], stopReason: "stop" };
  const entries: PiEntry[] = [
    { id: "deploy-call", parentId: null, type: "message", message: assistantCall },
    { id: "deploy-result", parentId: "deploy-call", type: "message", message: toolResult },
    { id: "deploy-reply", parentId: "deploy-result", type: "message", message: reply },
  ];
  const events = [
    event("agent_start", {}),
    event("message_end", { message: assistantCall }),
    event("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.arguments }),
    event("tool_execution_end", { toolCallId: call.id, toolName: call.name, result, isError: toolResult.isError }),
    event("message_end", { message: reply }),
    event("agent_settled", { aborted: false }),
  ];
  return { entries, events };
}

export const EDIT_CALL_ID = "call-edit";
export const EDIT_DIFF = "--- a/src/login.ts\n+++ b/src/login.ts\n-before\n+after";
const EDIT_ARGUMENTS = { path: "src/login.ts", oldText: "before", newText: "after" };
const EDIT_RESULT_DETAILS = { path: "src/login.ts", diff: EDIT_DIFF };

/** 带 diff 的 edit 工具：重新打开后卡片仍应从历史里读到 diff 与参数。 */
export function chatProcessEditEntries(): PiEntry[] {
  return [
    {
      id: "user-edit",
      parentId: null,
      type: "message",
      message: { role: "user", content: "把登录跳转改掉。" },
    },
    {
      id: "assistant-edit",
      parentId: "user-edit",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "改。" },
          { type: "toolCall", id: EDIT_CALL_ID, name: "edit", arguments: EDIT_ARGUMENTS },
        ],
        stopReason: "toolUse",
      },
    },
    {
      id: "tool-result-edit",
      parentId: "assistant-edit",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: EDIT_CALL_ID,
        toolName: "edit",
        content: [{ type: "text", text: "已修改" }],
        details: EDIT_RESULT_DETAILS,
        isError: false,
      },
    },
  ];
}

/** 旧记录：正文没有终止原因，也没有任何工具关联。 */
export function legacyAssistantEntries(): PiEntry[] {
  return [{
    id: "legacy-assistant",
    parentId: null,
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "旧正文。" }] },
  }];
}
