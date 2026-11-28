import { randomUUID } from "node:crypto";
import {
  mergeEntries,
  type ChatEntry,
  type ChatEntryType,
  type CommandInfo,
  type ExtensionRequest,
} from "../../shared/session.js";
import type { PiLine } from "../rpc/client.js";

export interface SessionViewState {
  entries: ChatEntry[];
  draft: ChatEntry[];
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
  // 已收到 message_start 的草稿 id：整条消息在 message_end 前保留在 draft，不进批处理窗口。
  liveDraftIds: Set<string>;
}

type UnknownRecord = Record<string, unknown>;

export function createViewState(): SessionViewState {
  return {
    entries: [], draft: [], pendingExtensions: [], commands: [],
    sawAgentStart: false, sawAgentSettled: false, error: null, cursor: null,
    currentAssistantId: null,
    sawAssistantDelta: false,
    liveDraftIds: new Set(),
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

function upsert(entries: ChatEntry[], entry: ChatEntry): ChatEntry[] {
  const index = entries.findIndex((item) => item.id === entry.id);
  if (index === -1) return [...entries, entry];
  return entries.map((item, at) => at === index ? entry : item);
}

function upsertBy(entries: ChatEntry[], match: (entry: ChatEntry) => boolean, entry: ChatEntry): ChatEntry[] {
  const index = entries.findIndex(match);
  if (index === -1) return [...entries, entry];
  return entries.map((item, at) => at === index ? { ...item, ...entry, id: item.id } : item);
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

function removeDraft(state: SessionViewState, messageId: string): void {
  state.draft = state.draft.filter(
    (entry) => entry.id !== messageId && !entry.id.startsWith(`${messageId}#`),
  );
  for (const id of state.liveDraftIds) {
    if (id === messageId || id.startsWith(`${messageId}#`)) state.liveDraftIds.delete(id);
  }
}

/** 取当前 assistant 消息的草稿；真实事件没有消息 id，因此按消息生成一个合成 id。 */
function ensureAssistantDraft(state: SessionViewState): ChatEntry {
  if (state.currentAssistantId === null) {
    state.currentAssistantId = `assistant-${randomUUID()}`;
  }
  const id = state.currentAssistantId;
  const existing = state.draft.find((entry) => entry.id === id);
  if (existing !== undefined) return existing;
  // 上一批 flush 已把草稿写入 entries；后续 delta 在该条目基础上继续累积。
  const completed = state.entries.find((entry) => entry.id === id);
  const entry: ChatEntry = completed !== undefined ? { ...completed } : { id, type: "assistant", text: "" };
  state.draft.push(entry);
  return entry;
}

/** 没有 message_end 就切换到下一条消息时，把上一段草稿落入 entries。 */
function settleAssistantDraft(state: SessionViewState): void {
  const id = state.currentAssistantId;
  if (id === null) return;
  const draft = state.draft.find((entry) => entry.id === id);
  if (draft !== undefined) state.entries = upsert(state.entries, draft);
  removeDraft(state, id);
  state.currentAssistantId = null;
}

function addToolCall(state: SessionViewState, value: unknown): void {
  const call = record(value);
  if (call === null || typeof call.id !== "string") return;
  const tool: ChatEntry = {
    id: `tool-${call.id}`,
    type: "tool",
    text: typeof call.name === "string" ? call.name : "",
    toolCallId: call.id,
  };
  if (typeof call.name === "string") tool.toolName = call.name;
  if (call.arguments !== undefined) tool.details = { arguments: call.arguments };
  state.entries = upsertBy(
    state.entries,
    (entry) => entry.toolCallId === call.id,
    tool,
  );
}

function reduceEvent(state: SessionViewState, name: string, data: UnknownRecord): void {
  switch (name) {
    case "agent_start":
      state.sawAgentStart = true;
      state.sawAgentSettled = false;
      return;
    case "agent_settled":
      state.sawAgentSettled = true;
      state.liveDraftIds.clear();
      return;
    case "message_start": {
      const message = record(data.message);
      if (message === null || message.role !== "assistant") return;
      settleAssistantDraft(state);
      state.currentAssistantId = `assistant-${randomUUID()}`;
      // 消息未结束前整条流式内容留在 draft，不进入 16ms 批处理窗口。
      state.liveDraftIds.add(state.currentAssistantId);
      return;
    }
    case "message_update": {
      // 真实 pi：{assistantMessageEvent:{type, contentIndex, delta|content|toolCall}}。
      const update = record(data.assistantMessageEvent);
      if (update === null) return;
      const kind = typeof update.type === "string" ? update.type : "";
      const entry = ensureAssistantDraft(state);
      switch (kind) {
        case "text_delta":
          state.sawAssistantDelta = true;
          entry.text += text(update.delta);
          return;
        case "thinking_delta":
          state.sawAssistantDelta = true;
          entry.thinking = (entry.thinking ?? "") + text(update.delta);
          return;
        case "text_end": {
          const content = text(update.content);
          if (content !== "") entry.text = content;
          return;
        }
        case "thinking_end": {
          const content = text(update.content);
          if (content !== "") entry.thinking = content;
          return;
        }
        case "toolcall_end":
          addToolCall(state, update.toolCall);
          return;
        default:
          // start/done/error/toolcall_start/toolcall_delta 对文本渲染无影响。
          return;
      }
    }
    case "message_end": {
      const message = record(data.message) ?? record(data.entry);
      if (message === null || message.role !== "assistant") return;
      // 真实 pi 的失败 assistant 消息 content 为空，错误在 stopReason/errorMessage 上。
      const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
      const providerError = typeof message.errorMessage === "string" ? message.errorMessage : "";
      if (stopReason === "error" && providerError !== "") {
        state.error = providerError;
        state.entries = mergeEntries(state.entries, [{
          id: `temporary-${randomUUID()}`,
          type: "system",
          text: `模型调用失败：${providerError}`,
          temporary: true,
          details: { kind: "provider-error" },
        }]);
      }
      // 完整消息是权威来源：用各内容块重建文本/思考，并补上工具卡片。
      for (const block of contentBlocks(message.content)) {
        if (block.type === "toolCall") addToolCall(state, block);
      }
      const id = state.currentAssistantId ?? `assistant-${randomUUID()}`;
      const entry: ChatEntry = { id, type: "assistant", text: messageText(message) };
      const thinking = messageThinking(message);
      if (thinking !== "") entry.thinking = thinking;
      if (message.details !== undefined) entry.details = message.details;
      removeDraft(state, id);
      state.currentAssistantId = null;
      // 只有工具调用、没有文本/思考的消息不生成空 assistant 行。
      if (entry.text !== "" || entry.thinking !== undefined) {
        state.entries = upsert(state.entries, entry);
      }
      return;
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const toolCallId = text(data.toolCallId ?? data.id);
      if (toolCallId === "") return;
      const existing = state.entries.find((entry) => entry.toolCallId === toolCallId);
      const tool: ChatEntry = {
        id: existing?.id ?? `tool-${toolCallId}`,
        type: "tool",
        text: existing?.text ?? "",
        toolCallId,
      };
      if (typeof data.toolName === "string") tool.toolName = data.toolName;
      else if (existing?.toolName !== undefined) tool.toolName = existing.toolName;
      if (name !== "tool_execution_start") {
        const detail = name === "tool_execution_end" ? data.result : data;
        if (detail !== undefined) tool.details = detail;
      }
      state.entries = upsertBy(
        state.entries,
        (entry) => entry.toolCallId === toolCallId || entry.id === tool.id,
        tool,
      );
      return;
    }
    case "extension_error":
    case "notify": {
      const message = text(data.message ?? data.error ?? data.text);
      state.entries = mergeEntries(state.entries, [{
        id: `temporary-${randomUUID()}`,
        type: "system",
        text: message,
        temporary: true,
      }]);
      return;
    }
    case "compaction":
      state.entries = mergeEntries(state.entries, [{
        id: typeof data.id === "string" ? data.id : `compaction-${randomUUID()}`,
        type: "compaction",
        text: "上下文已压缩",
      }]);
      return;
    case "entry_appended": {
      const appended = record(data.entry);
      if (appended === null || typeof appended.id !== "string") return;
      const type = typeof appended.type === "string"
        && ["user", "assistant", "tool", "system", "compaction"].includes(appended.type)
        ? appended.type as ChatEntryType
        : "assistant";
      const entry: ChatEntry = {
        id: appended.id,
        type,
        text: text(appended.text ?? appended.content ?? record(appended.message)?.content),
      };
      state.entries = mergeEntries(state.entries, [entry]);
      return;
    }
    default:
      return;
  }
}

export function reducePiLine(state: SessionViewState, line: PiLine): void {
  if (line.kind === "event") {
    reduceEvent(state, line.name, line.data);
    return;
  }
  if (line.kind === "extension") {
    const request = record(line.request);
    if (request === null || typeof request.id !== "string") return;
    const method = typeof request.method === "string" ? request.method : "";

    // 火并忘的 notify → 临时系统行；其余 setStatus/setWidget/setTitle/set_editor_text
    // 在 V1 不展示、不排队、也不回答（真实 pi 不期待响应）。
    if (method === "notify") {
      const message = typeof request.message === "string" ? request.message : "";
      if (message === "") return;
      const notifyType = request.notifyType === "warning" || request.notifyType === "error"
        ? request.notifyType
        : "info";
      state.entries = mergeEntries(state.entries, [{
        id: `temporary-${randomUUID()}`,
        type: "system",
        text: message,
        temporary: true,
        details: { notifyType },
      }]);
      return;
    }
    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
      return;
    }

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
      state.pendingExtensions.push(extension);
    }
    return;
  }
  if (line.kind === "response") {
    const data = record(line.data);
    if (data?.disposition !== "handled") return;
    state.entries = mergeEntries(state.entries, [{
      id: `system-${randomUUID()}`,
      type: "system",
      text: "命令已处理",
    }]);
  }
}

export function flushDraft(state: SessionViewState): void {
  const flushed = new Set<string>();
  for (const entry of state.draft) {
    // 整条流式消息（message_start → message_end）由 message_end 权威替换，批处理窗口不动它。
    if (state.liveDraftIds.has(entry.id)) continue;
    state.entries = upsert(state.entries, entry);
    flushed.add(entry.id);
  }
  if (flushed.size > 0) state.draft = state.draft.filter((entry) => !flushed.has(entry.id));
}
