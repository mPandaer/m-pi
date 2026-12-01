import { isDeepStrictEqual } from "node:util";
import type { PiLine, RpcClient } from "../rpc/client.js";
import type { AssistantEnd, ChatEntry, ChatEntryType, PiEntry } from "../../shared/session.js";
import { selectBranch } from "../../shared/session.js";
import { type AssistantToolCall, readAssistantContent, readAssistantEnd } from "./content.js";

/** pi `get_state` 中的当前模型（完整 Model 的子集）。 */
export interface SessionModel {
  id: string;
  provider: string;
  name?: string;
}

/** `get_state` 返回的会话状态，按真实 pi 协议归一化。 */
export interface SessionFiles {
  sessionFile: string | null;
  sessionId: string | null;
  sessionName: string | null;
  model: SessionModel | null;
  thinkingLevel: string | null;
  isStreaming: boolean;
  isCompacting: boolean;
  // get_state 本身不提供 leafId；保留字段以兼容旧流程，恒为 null。
  leafId: string | null;
}

export interface HistoryResult {
  entries: PiEntry[];
  cursor: string | null;
}

type UnknownRecord = Record<string, unknown>;

/** 已持久化的工具结果，按 toolCallId 关联到助手消息的调用块。 */
interface ToolResultRecord {
  message: UnknownRecord;
}

function record(value: unknown): UnknownRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as UnknownRecord;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function messageOf(entry: PiEntry): UnknownRecord | null {
  return record(entry.message);
}

/** pi 把 role 放在 message 上；旧记录可能只写在条目上。 */
function roleOf(entry: PiEntry): string | null {
  return stringOrNull(messageOf(entry)?.role) ?? stringOrNull(entry.role);
}

function entryRecord(entry: PiEntry): UnknownRecord {
  return record(entry) ?? {};
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        const item = record(part);
        const text = item !== null ? item.text : null;
        return typeof text === "string" ? text : "";
      })
      .join("");
  }
  return "";
}

function contentThinking(value: unknown): string {
  if (!Array.isArray(value)) return "";
  let thinking = "";
  for (const part of value) {
    const item = record(part);
    if (item !== null && typeof item.thinking === "string") thinking += item.thinking;
  }
  return thinking;
}

function entryText(entry: PiEntry, message: UnknownRecord | null): string {
  const content = message !== null ? message.content : undefined;
  const text = contentText(content);
  if (text !== "") return text;
  if (message !== null && typeof message.text === "string") return message.text;
  return contentText(entryRecord(entry).content);
}

function chatEntry(id: string, type: ChatEntryType, text: string, message: UnknownRecord | null): ChatEntry {
  const chat: ChatEntry = { id, type, text };
  if (message !== null) {
    if (typeof message.toolCallId === "string") chat.toolCallId = message.toolCallId;
    if (typeof message.toolName === "string") chat.toolName = message.toolName;
    if (message.details !== undefined) chat.details = message.details;
    const thinking = contentThinking(message.content);
    if (thinking !== "") chat.thinking = thinking;
  }
  return chat;
}

/** 助手消息的工具调用块；结果在后续 toolResult 条目里，需要按 toolCallId 关联。 */
function indexAssistantToolCalls(entries: PiEntry[]): Map<string, AssistantToolCall> {
  const calls = new Map<string, AssistantToolCall>();
  for (const entry of entries) {
    const message = messageOf(entry);
    if (message === null || roleOf(entry) !== "assistant") continue;
    for (const call of readAssistantContent(message.content).tools) calls.set(call.id, call);
  }
  return calls;
}

function indexToolResults(entries: PiEntry[]): Map<string, ToolResultRecord> {
  const results = new Map<string, ToolResultRecord>();
  for (const entry of entries) {
    const message = messageOf(entry);
    if (message === null || roleOf(entry) !== "toolResult") continue;
    const toolCallId = stringOrNull(message.toolCallId);
    if (toolCallId !== null) results.set(toolCallId, { message });
  }
  return results;
}

/**
 * 工具卡片：参数来自助手消息的调用块，结果与失败标志来自对应 toolResult。
 * 没有结果的调用只能标记 `unknown`。
 */
function toolToChat(call: AssistantToolCall, result: ToolResultRecord | undefined): ChatEntry {
  const tool: ChatEntry = {
    id: `tool-${call.id}`,
    type: "tool",
    text: call.name,
    toolCallId: call.id,
    toolName: call.name,
    toolPhase: result === undefined ? "unknown" : "finished",
  };
  // 现有工具卡直接从 details 读取 diff/patch/exitCode/stderr 等工具字段。
  const details: UnknownRecord = { ...(result === undefined ? {} : record(result.message.details) ?? {}) };
  if (call.arguments !== undefined) details.arguments = call.arguments;
  if (result !== undefined) {
    // 同时保留 pi 的原始结果形状（content + details），失败标志放在可直接读取的位置。
    details.result = { content: result.message.content, details: result.message.details };
    if (typeof result.message.isError === "boolean") details.isError = result.message.isError;
  }
  tool.details = details;
  return tool;
}

function assistantToChat(
  entry: PiEntry,
  message: UnknownRecord,
  results: Map<string, ToolResultRecord>,
): ChatEntry[] {
  const content = readAssistantContent(message.content);
  // 旧记录可能把正文放在 message.text 或条目级 content 上，不能因解析为空而丢掉正文。
  const text = content.text !== "" ? content.text : entryText(entry, message);
  const chat: ChatEntry = { id: entry.id, type: "assistant", text };
  if (content.thinking !== "") chat.thinking = content.thinking;
  if (message.details !== undefined) chat.details = message.details;
  const assistantEnd = readAssistantEnd(message.stopReason, message.content);
  if (assistantEnd !== undefined) chat.assistantEnd = assistantEnd;
  return [chat, ...content.tools.map((call) => toolToChat(call, results.get(call.id)))];
}

/** 未关联到调用块的 toolResult 仍按原条目展示，并保留可确认的失败标志。 */
function toolResultToChat(entry: PiEntry, message: UnknownRecord): ChatEntry {
  const chat = chatEntry(entry.id, "tool", entryText(entry, message), message);
  chat.toolPhase = "finished";
  if (typeof message.isError === "boolean") {
    chat.details = { ...(record(message.details) ?? {}), isError: message.isError };
  }
  return chat;
}

function messageToChat(entry: PiEntry): ChatEntry | null {
  const message = messageOf(entry);
  const role = roleOf(entry);
  if (role === "system") return null;
  if (role === "compactionSummary") {
    return chatEntry(entry.id, "compaction", "上下文已压缩", null);
  }
  if (role === "branchSummary") return null;

  const type: ChatEntryType =
    role === "user" ? "user"
    : role === "assistant" ? "assistant"
    : role === "toolResult" || role === "bashExecution" ? "tool"
    : role === "custom" ? "system"
    : "assistant";
  if (type === "system" && message !== null && message.display === false) return null;

  return chatEntry(entry.id, type, entryText(entry, message), message);
}

function customMessageToChat(entry: PiEntry): ChatEntry | null {
  const message = messageOf(entry);
  const display = message?.display ?? entryRecord(entry).display;
  if (display !== true) return null;
  const content = message?.content ?? entryRecord(entry).content;
  return { id: entry.id, type: "system", text: contentText(content) };
}

function entryToChat(entry: PiEntry): ChatEntry | null {
  if (entry.type === "message") return messageToChat(entry);
  if (entry.type === "compaction") {
    return { id: entry.id, type: "compaction", text: "上下文已压缩" };
  }
  if (entry.type === "custom_message") return customMessageToChat(entry);
  return null;
}

export async function readState(client: RpcClient): Promise<SessionFiles> {
  const state = record(await client.send<unknown>("get_state")) ?? {};
  const model = record(state.model);
  return {
    sessionFile: stringOrNull(state.sessionFile),
    sessionId: stringOrNull(state.sessionId),
    sessionName: stringOrNull(state.sessionName),
    model: model !== null && typeof model.id === "string" && typeof model.provider === "string"
      ? {
          id: model.id,
          provider: model.provider,
          ...(typeof model.name === "string" ? { name: model.name } : {}),
        }
      : null,
    thinkingLevel: stringOrNull(state.thinkingLevel),
    isStreaming: state.isStreaming === true,
    isCompacting: state.isCompacting === true,
    leafId: stringOrNull(state.leafId),
  };
}

export async function readHistory(
  client: RpcClient,
  since?: string | null,
  fallbackLeafId?: string | null,
): Promise<HistoryResult> {
  const result = await client.send<unknown>(
    "get_entries",
    since === undefined || since === null ? undefined : { since },
  );
  const payload = record(result);
  const raw = Array.isArray(result) ? result : payload !== null && Array.isArray(payload.entries) ? payload.entries : [];
  const entries = raw.filter(
    (item): item is PiEntry => {
      const entry = record(item);
      return entry !== null && typeof entry.id === "string";
    },
  );
  const reportedLeafId = payload !== null ? stringOrNull(payload.leafId) : null;
  const leafId = reportedLeafId ?? fallbackLeafId ?? null;
  const isTree = entries.some((entry) => "parentId" in entry);
  const selected = leafId === null ? [] : selectBranch(entries, leafId);
  // 树形结果但 leafId 无法解析时不能显示空对话，退回原始顺序。
  const branch = isTree ? (selected.length > 0 ? selected : entries) : entries;
  const last = branch.length > 0 ? branch[branch.length - 1]!.id : null;

  return { entries: branch, cursor: leafId ?? last };
}

/**
 * 按消息身份对齐启动窗口。pi 会把同一消息（含原始 timestamp）写入历史，
 * 但 message_end 没有持久 ID。同文、缺失或有歧义的时间戳都不足以去重。
 */
export function matchStartupMessages(
  lines: readonly PiLine[], historyBoundary: number, history: readonly PiEntry[], rebuilt: readonly ChatEntry[],
): { messages: Map<PiLine, ChatEntry>; turns: Map<PiLine, ChatEntry> } {
  const comparable = (message: UnknownRecord | null) => {
    if (message?.role !== "user" && message?.role !== "assistant") return null;
    if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return null;
    const content = message.content ?? message.text;
    return {
      key: `${message.role}:${message.timestamp}`,
      content: typeof content === "string" ? [{ type: "text", text: content }] : content,
      stopReason: message.stopReason,
    };
  };
  const persisted = new Map<string, { id: string; message: NonNullable<ReturnType<typeof comparable>> } | null>();
  for (const entry of history) {
    const message = comparable(messageOf(entry));
    if (message !== null) persisted.set(message.key, persisted.has(message.key) ? null : { id: entry.id, message });
  }
  type ObservedMessage = { line: PiLine; message: NonNullable<ReturnType<typeof comparable>> };
  const observed = new Map<string, number>();
  type StartupGroup = { messages: ObservedMessage[]; toolCallIds: Set<string> };
  const groups = new Map<PiLine, StartupGroup>();
  let group: StartupGroup | undefined;
  for (const [index, line] of lines.entries()) {
    if (line.kind !== "event") continue;
    if (line.name === "agent_start") {
      group = { messages: [], toolCallIds: new Set() };
      groups.set(line, group);
    } else if (line.name === "agent_settled") {
      group = undefined;
    } else if (line.name === "tool_execution_start" || line.name === "tool_execution_update"
        || line.name === "tool_execution_end") {
      const id = line.data.toolCallId ?? line.data.id;
      if (typeof id === "string") group?.toolCallIds.add(id);
    } else if (line.name === "message_end" && index < historyBoundary) {
      const message = comparable(record(line.data.message) ?? record(line.data.entry));
      if (message === null) continue;
      observed.set(message.key, (observed.get(message.key) ?? 0) + 1);
      group?.messages.push({ line, message });
    }
  }

  const byId = new Map(rebuilt.map((entry) => [entry.id, entry]));
  const tools = new Map<string, ChatEntry | null>();
  for (const entry of rebuilt) {
    if (entry.toolCallId !== undefined) {
      tools.set(entry.toolCallId, tools.has(entry.toolCallId) ? null : entry);
    }
  }
  const candidates = [...groups].map(([start, group]) => {
    const matches = group.messages.flatMap(({ line, message }) => {
      const saved = persisted.get(message.key);
      if (observed.get(message.key) !== 1 || saved == null || !isDeepStrictEqual(saved.message, message)) return [];
      const entry = byId.get(saved.id);
      return entry?.turnId === undefined ? [] : [{ line, entry }];
    });
    const turnIds = new Set(matches.map(({ entry }) => entry.turnId!));
    for (const id of group.toolCallIds) {
      const turnId = tools.get(id)?.turnId;
      if (turnId !== undefined) turnIds.add(turnId);
    }
    return { start, matches, turnIds };
  });
  // 同一启动边界只对应一条历史轮次，历史轮次也不能被两个启动边界认领。
  const claims = new Map<string, number>();
  for (const { turnIds } of candidates) {
    for (const id of turnIds) claims.set(id, (claims.get(id) ?? 0) + 1);
  }
  const messages = new Map<PiLine, ChatEntry>();
  const turns = new Map<PiLine, ChatEntry>();
  for (const { start, matches, turnIds } of candidates) {
    if (turnIds.size !== 1) continue;
    const [id] = turnIds;
    if (id === undefined) continue;
    const turn = byId.get(id);
    if (claims.get(id) !== 1 || turn === undefined) continue;
    turns.set(start, turn);
    for (const { line, entry } of matches) messages.set(line, entry);
  }
  return { messages, turns };
}

/** 重建历史时的一轮运行：条目 id 就是本轮 turnId，状态在最后按终止原因收束。 */
interface RebuiltTurn {
  entry: ChatEntry;
  end: AssistantEnd | undefined;
}

/**
 * 用 pi 已保存的条目重建聊天视图，并按可核实的证据把同一轮运行归到一起。
 *
 * 用户条目开启新的轮次边界；助手终止原因说明这条消息是继续调用工具还是结束回答；
 * 工具按 `toolCallId` 跟随发起它的调用块。终止原因缺失的旧条目与没有调用块的工具
 * 结果都无法证明归属，保持独立展示。
 */
export function entriesToChat(entries: PiEntry[]): ChatEntry[] {
  const calls = indexAssistantToolCalls(entries);
  const results = indexToolResults(entries);
  const chat: ChatEntry[] = [];
  const turns = new Map<string, RebuiltTurn>();
  // 仍在接受条目的轮次；最终回答后将关闭，后续运行只能独立成轮。
  let openTurnId: string | null = null;
  // 还没归入任何轮次的用户条目：下一条可确认归属的助手消息会挂到它下面。
  let pendingUserEntry: ChatEntry | null = null;

  const startTurn = (anchorId: string): string => {
    const user = pendingUserEntry;
    const id = user !== null ? `turn-${user.id}` : `turn-${anchorId}`;
    pendingUserEntry = null;
    openTurnId = id;
    if (user !== null) user.turnId = id;
    const turn: ChatEntry = { id, type: "turn", text: "", turnState: "running" };
    turns.set(id, { entry: turn, end: undefined });
    chat.push(turn);
    return id;
  };

  for (const entry of entries) {
    const message = messageOf(entry);
    const role = message === null ? null : roleOf(entry);
    if (message !== null && role === "assistant") {
      const converted = assistantToChat(entry, message, results);
      const end = converted[0]!.assistantEnd;
      if (end === undefined) {
        // 旧记录没有终止原因：不足以确定边界，正文与工具卡保持独立。
        chat.push(...converted);
        // 它可能已经结束了这一轮：之后的运行不能再挂回更早的用户条目。
        openTurnId = null;
        pendingUserEntry = null;
        continue;
      }
      const turnId = openTurnId ?? startTurn(entry.id);
      for (const item of converted) item.turnId = turnId;
      chat.push(...converted);
      const turn = turns.get(turnId)!;
      turn.end = end;
      // 最终答复、中止与错误都结束本轮；工具调用之后同一轮还会继续。
      if (end !== "tool") openTurnId = null;
      continue;
    }
    if (message !== null && role === "toolResult") {
      // 已关联到助手调用块的结果随调用块一起输出，同一工具只留一张卡片。
      const toolCallId = stringOrNull(message.toolCallId);
      if (toolCallId !== null && calls.has(toolCallId)) continue;
      // 没有调用块的片段无法确认归属，保持独立。
      chat.push(toolResultToChat(entry, message));
      continue;
    }
    const converted = entryToChat(entry);
    if (converted === null) continue;
    if (converted.type === "user") {
      // 用户条目开启新的轮次边界：之前的运行不再接受条目。
      openTurnId = null;
      pendingUserEntry = converted;
    }
    chat.push(converted);
  }

  for (const turn of turns.values()) {
    turn.entry.turnState = turn.end === "aborted" ? "stopped"
      : turn.end === "error" ? "error"
      : "completed";
  }
  return chat;
}
