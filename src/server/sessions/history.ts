import { isDeepStrictEqual } from "node:util";
import type { PiLine, RpcClient } from "../rpc/client.js";
import type { AssistantEnd, ChatEntry, ChatEntryType, PiEntry } from "../../shared/session.js";
import { selectBranch } from "../../shared/session.js";
import { readAssistantContent, readAssistantEnd, readImageBlocks } from "./content.js";
import { findToolEntry, warnToolConflict } from "./tools.js";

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

function assistantToChat(entry: PiEntry, message: UnknownRecord, toolIds: Set<string>): ChatEntry[] {
  const content = readAssistantContent(message.content);
  // 旧记录可能把正文放在 message.text 或条目级 content 上，不能因解析为空而丢掉正文。
  const text = content.text !== "" ? content.text : entryText(entry, message);
  const chat: ChatEntry = { id: entry.id, type: "assistant", text };
  if (content.thinking !== "") chat.thinking = content.thinking;
  if (message.details !== undefined) chat.details = message.details;
  const assistantEnd = readAssistantEnd(message.stopReason, message.content);
  if (assistantEnd !== undefined) chat.assistantEnd = assistantEnd;
  const tools = content.tools.map((call, index): ChatEntry => {
    const baseId = `tool-${call.id}`;
    const id = toolIds.has(baseId) ? `history-tool-${index}-${entry.id}` : baseId;
    toolIds.add(id);
    return {
      id, type: "tool", text: call.name, toolCallId: call.id, toolName: call.name, toolPhase: "unknown",
      details: call.arguments === undefined ? {} : { arguments: call.arguments },
    };
  });
  return [chat, ...tools];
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

  const chat = chatEntry(entry.id, type, entryText(entry, message), message);
  if (type === "user") {
    const images = readImageBlocks(message?.content ?? entryRecord(entry).content);
    if (images.length > 0) {
      chat.images = images;
      chat.imageRef = entry.id;
    }
  }
  return chat;
}

function customMessageToChat(entry: PiEntry): ChatEntry | null {
  const message = messageOf(entry);
  const display = message?.display ?? entryRecord(entry).display;
  if (display !== true) return null;
  const content = message?.content ?? entryRecord(entry).content;
  const chat: ChatEntry = { id: entry.id, type: "system", text: contentText(content) };
  const images = readImageBlocks(content);
  if (images.length > 0) {
    chat.images = images;
    chat.imageRef = entry.id;
  }
  return chat;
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

/** 内容等价后才计入同一角色及时间戳下的候选。 */
function startupMessage(message: UnknownRecord | null) {
  if (message?.role !== "user" && message?.role !== "assistant") return null;
  if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return null;
  const content = message.content ?? message.text;
  if (content === undefined) return null;
  return {
    key: `${message.role}:${message.timestamp}`,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  };
}

type MessageIdentity = NonNullable<ReturnType<typeof startupMessage>>;
type StartupGroup = { start: PiLine; messages: Array<{ line: PiLine; identity: MessageIdentity }>; toolCallIds: Set<string> };

/** 回执之后的消息不可能重叠。窗口中的事件以 agent_start 划分。 */
function collectStartupGroups(lines: readonly PiLine[], historyBoundary: number): StartupGroup[] {
  const groups: StartupGroup[] = [];
  let group: StartupGroup | undefined;
  for (const [index, line] of lines.entries()) {
    if (line.kind !== "event") continue;
    if (line.name === "agent_start") {
      group = { start: line, messages: [], toolCallIds: new Set() };
      groups.push(group);
    } else if (line.name === "agent_settled") {
      group = undefined;
    } else if (line.name === "tool_execution_start" || line.name === "tool_execution_update"
        || line.name === "tool_execution_end") {
      const id = line.data.toolCallId ?? line.data.id;
      if (typeof id === "string") group?.toolCallIds.add(id);
    } else if (line.name === "message_end" && index < historyBoundary) {
      const identity = startupMessage(record(line.data.message) ?? record(line.data.entry));
      if (identity !== null) group?.messages.push({ line, identity });
    }
  }
  return groups;
}

/**
 * 启动回放以消息为单位消重。pi 保留原始 message.timestamp，但事件不携带持久 ID。
 * 轮次认领只消费消息匹配的结果，不能反过来改变它。
 */
export function matchStartupMessages(
  lines: readonly PiLine[], historyBoundary: number, history: readonly PiEntry[],
  { entries: rebuilt, openTurnId }: RebuiltHistory,
): { messages: Map<PiLine, ChatEntry>; turns: Map<PiLine, ChatEntry> } {
  const persisted = new Map<string, Array<{ id: string; content: unknown }>>();
  for (const entry of history) {
    const identity = startupMessage(messageOf(entry));
    if (identity === null) continue;
    const bucket = persisted.get(identity.key) ?? [];
    bucket.push({ id: entry.id, content: identity.content });
    persisted.set(identity.key, bucket);
  }
  const byId = new Map(rebuilt.map((entry) => [entry.id, entry]));
  const messages = new Map<PiLine, ChatEntry>();
  const candidates = collectStartupGroups(lines, historyBoundary).map((group) => {
    const turnIds = new Set<string>();
    for (const { line, identity } of group.messages) {
      const same = (candidate: MessageIdentity) => candidate.key === identity.key
        && isDeepStrictEqual(candidate.content, identity.content);
      const observed = group.messages.filter((candidate) => same(candidate.identity));
      const saved = persisted.get(identity.key)?.filter((candidate) => isDeepStrictEqual(candidate.content, identity.content));
      if (observed.length !== 1 || saved?.length !== 1) continue;
      const entry = byId.get(saved[0]!.id);
      if (entry === undefined) continue;
      messages.set(line, entry);
      if (entry.turnId !== undefined) turnIds.add(entry.turnId);
    }
    return { group, turnIds };
  });
  const claims = new Map<string, number>();
  for (const { group, turnIds } of candidates) {
    // 调用 ID 本身不证明轮次。没有消息证据时，只能延续未收尾的历史末轮，
    // 且必须排除同轮多卡和跨轮复用 ID 的歧义。
    if (turnIds.size === 0 && openTurnId !== null && [...group.toolCallIds].some((callId) => {
      const matchingId = rebuilt.filter((entry) => entry.type === "tool" && entry.toolCallId === callId);
      return matchingId.length === 1 && findToolEntry(matchingId, openTurnId, callId).entry !== undefined;
    })) turnIds.add(openTurnId);
    for (const id of turnIds) claims.set(id, (claims.get(id) ?? 0) + 1);
  }
  const turns = new Map<PiLine, ChatEntry>();
  for (const { group, turnIds } of candidates) {
    const [id] = turnIds;
    if (turnIds.size !== 1 || id === undefined || claims.get(id) !== 1) continue;
    const turn = byId.get(id);
    if (turn?.type !== "turn") continue;
    // 历史尾部只有 toolUse 时没有终态证据。已认领的启动边界负责收束该轮。
    if (id === openTurnId) turn.turnState = "running";
    turns.set(group.start, turn);
  }
  return { messages, turns };
}

/** 重建历史时的一轮运行：条目 id 就是本轮 turnId，状态在最后按终止原因收束。 */
interface RebuiltTurn {
  entry: ChatEntry;
  end: AssistantEnd | undefined;
  calls: ChatEntry[];
  results: Array<{ entry: ChatEntry; message: UnknownRecord }>;
}

interface RebuiltHistory {
  entries: ChatEntry[];
  openTurnId: string | null;
}

export function entriesToChat(entries: PiEntry[]): ChatEntry[] {
  return rebuildHistory(entries).entries;
}

/**
 * 用户条目开启边界，助手终止原因决定该轮能否继续。工具结果只与同轮唯一调用关联，
 * 证据不足的旧条目保持独立展示。尾部尚无终态证据的轮次交给启动回放确认。
 */
export function rebuildHistory(entries: PiEntry[]): RebuiltHistory {
  const toolIds = new Set(entries.map((entry) => entry.id));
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
    turns.set(id, { entry: turn, end: undefined, calls: [], results: [] });
    chat.push(turn);
    return id;
  };

  for (const entry of entries) {
    const message = messageOf(entry);
    const role = message === null ? null : roleOf(entry);
    if (message !== null && role === "assistant") {
      const converted = assistantToChat(entry, message, toolIds);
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
      turn.calls.push(...converted.slice(1));
      // 最终答复、中止与错误都结束本轮；工具调用之后同一轮还会继续。
      if (end !== "tool") openTurnId = null;
      continue;
    }
    if (message !== null && role === "toolResult") {
      const result = toolResultToChat(entry, message);
      chat.push(result);
      if (openTurnId !== null && result.toolCallId !== undefined) {
        const turn = turns.get(openTurnId)!;
        result.turnId = openTurnId;
        turn.results.push({ entry: result, message });
      }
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

  const merged = new Set<ChatEntry>();
  for (const turn of turns.values()) {
    turn.entry.turnState = turn.end === "aborted" ? "stopped"
      : turn.end === "error" ? "error"
      : "completed";
    const results = turn.results.map(({ entry }) => entry);
    for (const { entry, message } of turn.results) {
      const id = entry.toolCallId!;
      const call = findToolEntry(turn.calls, turn.entry.id, id);
      const result = findToolEntry(results, turn.entry.id, id);
      if (call.entry === undefined || result.entry === undefined) {
        delete entry.turnId;
        if (call.conflict || result.conflict) warnToolConflict(turn.entry.id, id);
        continue;
      }
      call.entry.toolPhase = "finished";
      call.entry.details = {
        ...record(message.details), ...record(call.entry.details),
        result: { content: message.content, details: message.details },
        ...(typeof message.isError === "boolean" ? { isError: message.isError } : {}),
      };
      merged.add(entry);
    }
  }
  return { entries: chat.filter((entry) => !merged.has(entry)), openTurnId };
}
