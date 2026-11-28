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
  // 已收到 message_start 的草稿 id：整条消息在 message_end 前保留在 draft，不进批处理窗口。
  liveDraftIds: Set<string>;
}

type UnknownRecord = Record<string, unknown>;

export function createViewState(): SessionViewState {
  return {
    entries: [], draft: [], pendingExtensions: [], commands: [],
    sawAgentStart: false, sawAgentSettled: false, error: null, cursor: null,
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

function authoritativeText(data: UnknownRecord): string {
  const message = record(data.message);
  return text(data.content ?? data.text ?? message?.content ?? message?.text);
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

function draftId(messageId: string, contentIndex: number): string {
  return contentIndex === 0 ? messageId : `${messageId}#${contentIndex}`;
}

function ensureDraft(state: SessionViewState, messageId: string, contentIndex: number, type: ChatEntryType): ChatEntry {
  const id = draftId(messageId, contentIndex);
  const existingIndex = state.draft.findIndex((entry) => entry.id === id);
  if (existingIndex !== -1) return state.draft[existingIndex]!;
  const completed = state.entries.find((entry) => entry.id === id);
  if (completed !== undefined) {
    // 上一批 flush 已把草稿写入 entries；后续 delta 必须在此基础上继续累积。
    const draft = { ...completed };
    state.draft.push(draft);
    return draft;
  }
  const entry: ChatEntry = { id, type, text: "" };
  if (contentIndex !== 0) entry.contentIndex = contentIndex;
  state.draft.push(entry);
  return entry;
}

function removeDraft(state: SessionViewState, messageId: string): void {
  state.draft = state.draft.filter(
    (entry) => entry.id !== messageId && !entry.id.startsWith(`${messageId}#`),
  );
  for (const id of state.liveDraftIds) {
    if (id === messageId || id.startsWith(`${messageId}#`)) state.liveDraftIds.delete(id);
  }
}

function removeDraftBlock(state: SessionViewState, id: string): void {
  state.draft = state.draft.filter((entry) => entry.id !== id);
  state.liveDraftIds.delete(id);
}

function finalizeDraftBlock(
  state: SessionViewState,
  id: string,
  field: "text" | "thinking",
  content: string,
): void {
  const draft = state.draft.find((entry) => entry.id === id);
  const entry: ChatEntry = {
    id,
    type: draft?.type ?? "assistant",
    text: field === "text" ? content : draft?.text ?? "",
    ...(field === "thinking" ? { thinking: content } : {}),
  };
  if (draft?.contentIndex !== undefined) entry.contentIndex = draft.contentIndex;
  removeDraftBlock(state, id);
  state.entries = upsert(state.entries, entry);
}

function messageEntry(message: UnknownRecord, fallbackId: string): ChatEntry | null {
  const id = typeof message.id === "string" ? message.id : fallbackId;
  if (id === "") return null;
  const role = typeof message.role === "string" ? message.role : "assistant";
  const type: ChatEntryType =
    role === "user" ? "user"
    : role === "toolResult" || role === "bashExecution" ? "tool"
    : role === "custom" ? "system"
    : "assistant";
  const entry: ChatEntry = { id, type, text: text(message.content ?? message.text) };
  if (typeof message.details !== "undefined") entry.details = message.details;
  return entry;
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
      const messageId = text(data.messageId ?? data.id);
      if (messageId !== "") {
        ensureDraft(state, messageId, 0, "assistant");
        state.liveDraftIds.add(draftId(messageId, 0));
      }
      return;
    }
    case "message_update": {
      const messageId = text(data.messageId ?? data.id);
      if (messageId === "") return;
      const index = typeof data.contentIndex === "number" ? data.contentIndex : 0;
      const delta = text(data.delta ?? data.content);
      if (delta === "") return;
      const entry = ensureDraft(state, messageId, index, "assistant");
      if (data.type === "thinking") {
        entry.thinking = (entry.thinking ?? "") + delta;
      } else {
        entry.text += delta;
      }
      return;
    }
    case "text_end":
    case "thinking_end": {
      const messageId = text(data.messageId ?? data.id);
      if (messageId === "") return;
      const index = typeof data.contentIndex === "number" ? data.contentIndex : 0;
      finalizeDraftBlock(
        state, draftId(messageId, index), name === "thinking_end" ? "thinking" : "text",
        authoritativeText(data),
      );
      return;
    }
    case "toolcall_end": {
      const messageId = text(data.messageId ?? data.id);
      const index = typeof data.contentIndex === "number" ? data.contentIndex : 0;
      if (messageId !== "") removeDraftBlock(state, draftId(messageId, index));
      const call = record(data.toolCall) ?? record(data.toolcall);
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
      return;
    }
    case "message_end": {
      const message = record(data.message) ?? record(data.entry);
      if (message === null) return;
      const entry = messageEntry(message, text(data.messageId ?? data.id));
      if (entry === null) return;
      removeDraft(state, entry.id);
      state.entries = upsert(state.entries, entry);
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
