import { randomUUID } from "node:crypto";
import {
  type ChatEntry,
  type ChatEntryType,
  type CommandInfo,
  type ExtensionRequest,
  type PatchOp,
} from "../../shared/session.js";
import type { PiLine } from "../rpc/client.js";

export interface SessionViewState {
  entries: ChatEntry[];
  pendingExtensions: ExtensionRequest[];
  commands: CommandInfo[];
  sawAgentStart: boolean;
  sawAgentSettled: boolean;
  error: string | null;
  cursor: string | null;
  // 真实 pi 的 message 事件不携带消息 id；为当前 assistant 消息生成稳定的合成 id。
  currentAssistantId: string | null;
  // 本轮是否收到过嵌套的 assistant 文本/思考增量（用于真实流式探测）。
  sawAssistantDelta: boolean;
}

type UnknownRecord = Record<string, unknown>;

export function createViewState(): SessionViewState {
  return {
    entries: [], pendingExtensions: [], commands: [],
    sawAgentStart: false, sawAgentSettled: false, error: null, cursor: null,
    currentAssistantId: null,
    sawAssistantDelta: false,
  };
}

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      const item = record(part);
      return item !== null && typeof item.text === "string" ? item.text : "";
    }).join("");
  }
  const item = record(value);
  if (item !== null) {
    if (typeof item.text === "string") return item.text;
    if (item.content !== undefined) return text(item.content);
  }
  return "";
}

function contentBlocks(value: unknown): UnknownRecord[] {
  return Array.isArray(value)
    ? value.map(record).filter((item): item is UnknownRecord => item !== null)
    : [];
}

/** 从完整消息的 content 块中取文本（忽略 thinking/toolCall 块）。 */
function messageText(message: UnknownRecord): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const block of contentBlocks(content)) {
      if (typeof block.text === "string") out += block.text;
    }
    return out;
  }
  return typeof message.text === "string" ? message.text : "";
}

/** 从完整消息的 content 块中取思考内容。 */
function messageThinking(message: UnknownRecord): string {
  let out = "";
  for (const block of contentBlocks(message.content)) {
    if (typeof block.thinking === "string") out += block.thinking;
  }
  return out;
}

/** 按 id 替换/追加，保持已有条目的位置。 */
function upsertEntry(state: SessionViewState, entry: ChatEntry): void {
  const index = state.entries.findIndex((item) => item.id === entry.id);
  if (index === -1) state.entries.push(entry);
  else state.entries[index] = entry;
}

function findEntry(state: SessionViewState, id: string): ChatEntry | undefined {
  return state.entries.find((entry) => entry.id === id);
}

function addToolCall(state: SessionViewState, value: unknown): ChatEntry | null {
  const call = record(value);
  if (call === null || typeof call.id !== "string") return null;
  const existing = state.entries.find((entry) => entry.toolCallId === call.id);
  const tool: ChatEntry = {
    id: existing?.id ?? `tool-${call.id}`,
    type: "tool",
    text: existing?.text ?? (typeof call.name === "string" ? call.name : ""),
    toolCallId: call.id,
  };
  if (typeof call.name === "string") tool.toolName = call.name;
  else if (existing?.toolName !== undefined) tool.toolName = existing.toolName;
  const argumentsValue = call.arguments;
  if (argumentsValue !== undefined) {
    const previous = record(existing?.details) ?? {};
    tool.details = { ...previous, arguments: argumentsValue };
  } else if (existing?.details !== undefined) {
    tool.details = existing.details;
  }
  upsertEntry(state, tool);
  return tool;
}

/** 取得当前 assistant 的 pending 条目；没有就新建一条。 */
function ensurePending(state: SessionViewState): { entry: ChatEntry; begin: PatchOp | null } {
  if (state.currentAssistantId !== null) {
    const existing = findEntry(state, state.currentAssistantId);
    if (existing !== undefined) return { entry: existing, begin: null };
  }
  const id = `assistant-${randomUUID()}`;
  const entry: ChatEntry = { id, type: "assistant", text: "", pending: true };
  state.entries.push(entry);
  state.currentAssistantId = id;
  return { entry, begin: { op: "entry.begin", entry: { ...entry } } };
}

/** 把当前 pending 条目转正；空条目直接移除。 */
function settlePending(state: SessionViewState): PatchOp[] {
  const id = state.currentAssistantId;
  if (id === null) return [];
  state.currentAssistantId = null;
  const entry = findEntry(state, id);
  if (entry === undefined) return [];
  if (entry.text === "" && (entry.thinking ?? "") === "") {
    state.entries = state.entries.filter((item) => item.id !== id);
    return [{ op: "entry.remove", id }];
  }
  delete entry.pending;
  return [{ op: "entry.finalize", entry: { ...entry } }];
}

/**
 * 关闭/退出时把 pending 条目转正但保留半截正文。
 */
export function settlePendingEntry(state: SessionViewState): void {
  const id = state.currentAssistantId;
  if (id === null) return;
  state.currentAssistantId = null;
  const entry = findEntry(state, id);
  if (entry !== undefined) delete entry.pending;
}

/** 中止/退出时把 pending 条目转正，保留半截正文并标记 interrupted。 */
export function finalizePending(state: SessionViewState, interrupted: boolean): PatchOp[] {
  const id = state.currentAssistantId;
  if (id === null) return [];
  state.currentAssistantId = null;
  const entry = findEntry(state, id);
  if (entry === undefined) return [];
  if (entry.text === "" && (entry.thinking ?? "") === "") {
    state.entries = state.entries.filter((item) => item.id !== id);
    return [{ op: "entry.remove", id }];
  }
  if (interrupted) entry.interrupted = true;
  delete entry.pending;
  return [{ op: "entry.finalize", entry: { ...entry } }];
}

function reduceEvent(state: SessionViewState, name: string, data: UnknownRecord): PatchOp[] {
  switch (name) {
    case "agent_start":
      state.sawAgentStart = true;
      state.sawAgentSettled = false;
      return [];
    case "agent_settled":
      state.sawAgentSettled = true;
      return [];
    case "message_start": {
      const message = record(data.message);
      if (message === null || message.role !== "assistant") return [];
      const ops = settlePending(state);
      const { begin } = ensurePending(state);
      return begin === null ? ops : [...ops, begin];
    }
    case "message_update": {
      // 真实 pi：{assistantMessageEvent:{type, contentIndex, delta|content|toolCall}}。
      const update = record(data.assistantMessageEvent);
      if (update === null) return [];
      const kind = typeof update.type === "string" ? update.type : "";
      if (kind === "toolcall_end") {
        const tool = addToolCall(state, update.toolCall);
        return tool === null ? [] : [{ op: "entry.upsert", entry: { ...tool } }];
      }
      if (kind !== "text_delta" && kind !== "thinking_delta" && kind !== "text_end" && kind !== "thinking_end") {
        return [];
      }
      const { entry, begin } = ensurePending(state);
      const ops: PatchOp[] = begin === null ? [] : [begin];
      const id = entry.id;
      if (kind === "text_delta") {
        state.sawAssistantDelta = true;
        const offset = entry.text.length;
        const delta = text(update.delta);
        entry.text += delta;
        ops.push({ op: "entry.append", id, field: "text", offset, text: delta });
        return ops;
      }
      if (kind === "thinking_delta") {
        state.sawAssistantDelta = true;
        const offset = (entry.thinking ?? "").length;
        const delta = text(update.delta);
        entry.thinking = (entry.thinking ?? "") + delta;
        ops.push({ op: "entry.append", id, field: "thinking", offset, text: delta });
        return ops;
      }
      const content = text(update.content);
      if (kind === "text_end") {
        if (content !== "") entry.text = content;
      } else if (content !== "") {
        entry.thinking = content;
      }
      ops.push({ op: "entry.replace", entry: { ...entry } });
      return ops;
    }
    case "message_end": {
      const message = record(data.message) ?? record(data.entry);
      if (message === null || message.role !== "assistant") return [];
      const ops: PatchOp[] = [];
      // 真实 pi 的失败 assistant 消息 content 为空，错误在 stopReason/errorMessage 上。
      const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
      const providerError = typeof message.errorMessage === "string" ? message.errorMessage : "";
      if (stopReason === "error" && providerError !== "") {
        state.error = providerError;
        const system: ChatEntry = {
          id: `temporary-${randomUUID()}`,
          type: "system",
          text: `模型调用失败：${providerError}`,
          temporary: true,
          details: { kind: "provider-error" },
        };
        upsertEntry(state, system);
        ops.push({ op: "entry.upsert", entry: { ...system } });
      }
      // 完整消息是权威来源：用各内容块重建文本/思考，并补上工具卡片。
      for (const block of contentBlocks(message.content)) {
        if (block.type === "toolCall") {
          const tool = addToolCall(state, block);
          if (tool !== null) ops.push({ op: "entry.upsert", entry: { ...tool } });
        }
      }
      const id = state.currentAssistantId ?? `assistant-${randomUUID()}`;
      const existing = findEntry(state, id);
      state.currentAssistantId = null;
      const entry: ChatEntry = { id, type: "assistant", text: messageText(message) };
      const thinking = messageThinking(message);
      if (thinking !== "") entry.thinking = thinking;
      if (message.details !== undefined) entry.details = message.details;
      // 只有工具调用、没有文本/思考的消息不生成空 assistant 行。
      if (entry.text !== "" || entry.thinking !== undefined) {
        if (existing !== undefined) {
          upsertEntry(state, entry);
          ops.push({ op: "entry.finalize", entry: { ...entry } });
        } else {
          upsertEntry(state, entry);
          ops.push({ op: "entry.upsert", entry: { ...entry } });
        }
      } else if (existing !== undefined) {
        state.entries = state.entries.filter((item) => item.id !== id);
        ops.push({ op: "entry.remove", id });
      }
      return ops;
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const toolCallId = text(data.toolCallId ?? data.id);
      if (toolCallId === "") return [];
      const existing = state.entries.find((entry) => entry.toolCallId === toolCallId);
      const tool: ChatEntry = {
        id: existing?.id ?? `tool-${toolCallId}`,
        type: "tool",
        text: existing?.text ?? "",
        toolCallId,
      };
      if (typeof data.toolName === "string") tool.toolName = data.toolName;
      else if (existing?.toolName !== undefined) tool.toolName = existing.toolName;
      if (name === "tool_execution_start") {
        const previous = record(existing?.details) ?? {};
        if (data.args !== undefined) tool.details = { ...previous, arguments: data.args };
        else if (existing?.details !== undefined) tool.details = existing.details;
      } else if (name === "tool_execution_update") {
        const previous = record(existing?.details) ?? {};
        tool.details = { ...previous, partialResult: data.partialResult };
      } else {
        // 结束事件只带结果；arguments 来自 start/toolcall_end，必须合并而不是覆盖。
        const previous = record(existing?.details) ?? {};
        const result = record(data.result);
        const wrapped = result !== null
          && (Array.isArray(result.content) || result.details !== undefined);
        tool.details = {
          ...previous,
          ...(data.result === undefined
            ? {}
            : wrapped || result === null ? { result: data.result } : result),
          ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
          ...(data.isError !== undefined ? { isError: data.isError } : {}),
        };
      }
      upsertEntry(state, tool);
      return [{ op: "entry.upsert", entry: { ...tool } }];
    }
    case "extension_error":
    case "notify": {
      const message = text(data.message ?? data.error ?? data.text);
      const system: ChatEntry = {
        id: `temporary-${randomUUID()}`,
        type: "system",
        text: message,
        temporary: true,
      };
      upsertEntry(state, system);
      return [{ op: "entry.upsert", entry: { ...system } }];
    }
    case "compaction": {
      const entry: ChatEntry = {
        id: typeof data.id === "string" ? data.id : `compaction-${randomUUID()}`,
        type: "compaction",
        text: "上下文已压缩",
      };
      upsertEntry(state, entry);
      return [{ op: "entry.upsert", entry: { ...entry } }];
    }
    case "entry_appended": {
      const appended = record(data.entry);
      if (appended === null || typeof appended.id !== "string") return [];
      const role = typeof record(appended.message)?.role === "string"
        ? record(appended.message)!.role as string
        : typeof appended.role === "string" ? appended.role : "";
      const type = typeof appended.type === "string"
        && ["user", "assistant", "tool", "system", "compaction"].includes(appended.type)
        ? appended.type as ChatEntryType
        : role === "user" ? "user"
        : role === "toolResult" || role === "bashExecution" ? "tool"
        : role === "custom" ? "system"
        : "assistant";
      const entry: ChatEntry = {
        id: appended.id,
        type,
        text: text(appended.text ?? appended.content ?? record(appended.message)?.content),
      };
      upsertEntry(state, entry);
      return [{ op: "entry.upsert", entry: { ...entry } }];
    }
    default:
      return [];
  }
}

function reduceExtension(state: SessionViewState, request: UnknownRecord): PatchOp[] {
  const method = typeof request.method === "string" ? request.method : "";

  // 火并忘的 notify → 临时系统行；其余 setStatus/setWidget/setTitle/set_editor_text
  // 在 V1 不展示、不排队、也不回答（真实 pi 不期待响应）。
  if (method === "notify") {
    const message = typeof request.message === "string" ? request.message : "";
    if (message === "") return [];
    const notifyType = request.notifyType === "warning" || request.notifyType === "error"
      ? request.notifyType
      : "info";
    const system: ChatEntry = {
      id: `temporary-${randomUUID()}`,
      type: "system",
      text: message,
      temporary: true,
      details: { notifyType },
    };
    upsertEntry(state, system);
    return [{ op: "entry.upsert", entry: { ...system } }];
  }
  if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
    return [];
  }
  if (typeof request.id !== "string") return [];

  const extension: ExtensionRequest = { requestId: request.id, kind: method };
  if (typeof request.title === "string") extension.title = request.title;
  if (method === "confirm" && typeof request.message === "string") {
    extension.message = request.message;
  }
  if (method === "select" && Array.isArray(request.options)) {
    extension.options = request.options.filter((item): item is string => typeof item === "string");
  }
  if (method === "input" && typeof request.placeholder === "string") {
    extension.placeholder = request.placeholder;
  }
  if (method === "editor" && typeof request.prefill === "string") {
    extension.prefill = request.prefill;
  }
  if (!state.pendingExtensions.some((item) => item.requestId === extension.requestId)) {
    state.pendingExtensions = [...state.pendingExtensions, extension];
    return [{ op: "extensions.replace", pendingExtensions: [...state.pendingExtensions] }];
  }
  return [];
}

export function reducePiLine(state: SessionViewState, line: PiLine): PatchOp[] {
  if (line.kind === "event") return reduceEvent(state, line.name, line.data);
  if (line.kind === "extension") {
    const request = record(line.request);
    if (request === null) return [];
    return reduceExtension(state, request);
  }
  if (line.kind === "response") {
    const data = record(line.data);
    if (data?.disposition !== "handled") return [];
    const system: ChatEntry = {
      id: `system-${randomUUID()}`,
      type: "system",
      text: "命令已处理",
    };
    upsertEntry(state, system);
    return [{ op: "entry.upsert", entry: { ...system } }];
  }
  return [];
}
