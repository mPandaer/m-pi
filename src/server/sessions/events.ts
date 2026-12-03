import { randomUUID } from "node:crypto";
import {
  type ChatEntry,
  type ChatEntryType,
  type CommandInfo,
  type ExtensionRequest,
  type PatchOp,
  type ToolPhase,
  type TurnState,
} from "../../shared/session.js";
import type { PiLine } from "../rpc/client.js";
import { readAssistantContent, readAssistantEnd, readImageBlocks } from "./content.js";
import { findToolEntry, warnToolConflict } from "./tools.js";

/** 活动 assistant 消息里的一个内容块，按 pi 的 contentIndex 存放。 */
interface ActiveBlock {
  kind: "text" | "thinking";
  value: string;
}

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
  // 当前 assistant 消息已收到的内容块；块结束用权威内容覆盖，正文按 contentIndex 拼接。
  activeBlocks: Map<number, ActiveBlock>;
  // 当前运行的轮次条目 id；运行结束后清空。
  currentTurnId: string | null;
  isolatedTools: Map<string | undefined, Map<string, string>>;
  // 停止请求：`aborted` 为 `null` 表示 pi 尚未确认本轮如何结束。
  stopRequest: StopRequest | null;
  // 乐观用户气泡对本次 prompt 的候选归属；确认前不写入用户条目。
  turnCandidate: TurnCandidate | null;
  // prompt 结果到达前启动的轮次；多于一条时响应无法唯一归属。
  candidateTurnIds: string[];
}

/** 一次停止请求：结果只在进程关闭后按 pi 的确认发布。 */
interface StopRequest {
  turnId: string;
  /** `agent_settled.aborted`；`null` 表示没等到确认。 */
  aborted: boolean | null;
}

/** 一次 prompt 发出的用户消息：只有 pi 的证据能确认它属于哪一轮运行。 */
interface TurnCandidate {
  userEntryId: string;
  text: string;
  /** 这次 prompt 带的图片数；空文字时用于图片-only 归属匹配。 */
  imageCount: number;
  /** 写出过同样用户文字的运行；多于一条时同样无法唯一归属。 */
  matchedTurnIds: string[];
  /** pi 已用 `started` 响应确认这次 prompt 启动了一轮运行。 */
  started: boolean;
}

type UnknownRecord = Record<string, unknown>;

export function createViewState(): SessionViewState {
  return {
    entries: [], pendingExtensions: [], commands: [],
    sawAgentStart: false, sawAgentSettled: false, error: null, cursor: null,
    currentAssistantId: null,
    sawAssistantDelta: false,
    activeBlocks: new Map(),
    currentTurnId: null,
    isolatedTools: new Map(),
    stopRequest: null,
    turnCandidate: null,
    candidateTurnIds: [],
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

/** 按 contentIndex 顺序拼接同类块：pi 的 contentIndex 就是完整消息里的块顺序。 */
function assembleBlocks(state: SessionViewState, kind: "text" | "thinking"): string {
  const indexes = [...state.activeBlocks.keys()].sort((a, b) => a - b);
  let out = "";
  for (const index of indexes) {
    const block = state.activeBlocks.get(index);
    if (block !== undefined && block.kind === kind) out += block.value;
  }
  return out;
}

/** 之后是否还有同类块；有则本次增量不能直接追加到已展示正文末尾。 */
function hasLaterBlock(state: SessionViewState, kind: "text" | "thinking", contentIndex: number): boolean {
  for (const [index, block] of state.activeBlocks) {
    if (index > contentIndex && block.kind === kind) return true;
  }
  return false;
}

/** 把拼接结果写回条目；空思考不加字段。 */
function writeBlocks(state: SessionViewState, entry: ChatEntry, kind: "text" | "thinking"): void {
  const assembled = assembleBlocks(state, kind);
  if (kind === "text") {
    entry.text = assembled;
    return;
  }
  if (assembled === "") delete entry.thinking;
  else entry.thinking = assembled;
}

/** 增量只写入对应 contentIndex；能直接在末尾追加时才发 `entry.append`。 */
function pushDelta(
  state: SessionViewState,
  entry: ChatEntry,
  kind: "text" | "thinking",
  contentIndex: number,
  delta: string,
): PatchOp[] {
  const prior = kind === "text" ? entry.text : entry.thinking ?? "";
  const block = state.activeBlocks.get(contentIndex);
  state.activeBlocks.set(contentIndex, { kind, value: (block?.value ?? "") + delta });
  const appendable = !hasLaterBlock(state, kind, contentIndex);
  writeBlocks(state, entry, kind);
  if (appendable) {
    return [{ op: "entry.append", id: entry.id, field: kind, offset: prior.length, text: delta }];
  }
  return [{ op: "entry.replace", entry: { ...entry } }];
}

/** 块结束用权威内容覆盖该块；拼接结果可能改动较早的正文，一律整条替换。 */
function endBlock(
  state: SessionViewState,
  entry: ChatEntry,
  kind: "text" | "thinking",
  contentIndex: number,
  content: unknown,
): PatchOp[] {
  const previous = state.activeBlocks.get(contentIndex);
  state.activeBlocks.set(contentIndex, {
    kind,
    value: typeof content === "string" ? content : previous?.value ?? "",
  });
  writeBlocks(state, entry, kind);
  return [{ op: "entry.replace", entry: { ...entry } }];
}

/** 只有同一轮的执行开始或进度能把结果未知的卡恢复为运行中。 */
function mergeToolPhase(current: ToolPhase | undefined, next: ToolPhase, turnId: string | undefined): ToolPhase {
  if (current === "finished" || next === "declared") return current ?? next;
  if (current === "unknown" && next === "running" && turnId === undefined) return current;
  return next;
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

/**
 * prompt 发出的乐观用户消息：先登记候选归属，等 pi 的证据确认后才写入 turnId。
 * 上一个 prompt 的确认窗口随之关闭。
 */
export function beginTurnCandidate(state: SessionViewState, userEntry: ChatEntry): void {
  state.turnCandidate = {
    userEntryId: userEntry.id,
    text: userEntry.text,
    imageCount: userEntry.images?.length ?? 0,
    matchedTurnIds: [],
    started: false,
  };
  state.candidateTurnIds = [];
}

/** pi 拒绝这次 prompt，或 `handled` 说明它没有启动运行：气泡不归属任何轮次。 */
export function dropTurnCandidate(state: SessionViewState): void {
  state.turnCandidate = null;
  state.candidateTurnIds = [];
}

/** 把候选气泡回填到已确认的轮次；用户条目只在这一刻拿到 turnId。 */
function attachCandidate(state: SessionViewState, turnId: string): PatchOp[] {
  const candidate = state.turnCandidate;
  state.turnCandidate = null;
  state.candidateTurnIds = [];
  if (candidate === null) return [];
  const user = findEntry(state, candidate.userEntryId);
  if (user === undefined) return [];
  user.turnId = turnId;
  return [{ op: "entry.upsert", entry: { ...user } }];
}

/** 运行开始：建立本轮条目，并在能唯一确认归属时挂到乐观用户气泡上。 */
function startTurn(state: SessionViewState, persistedTurn?: ChatEntry): PatchOp[] {
  // 还没确认的停止目标保持 stopping：结果由关闭流程按证据发布，不能被新运行改成 completed。
  const stopping = state.stopRequest !== null && state.stopRequest.turnId === state.currentTurnId;
  const ops = stopping ? [] : [...settleUnknownTools(state, state.currentTurnId), ...closeTurn(state)];
  if (stopping) state.currentTurnId = null;
  const turn: ChatEntry = persistedTurn ?? {
    id: `turn-${randomUUID()}`,
    type: "turn",
    text: "",
    turnState: "running",
  };
  state.currentTurnId = turn.id;
  // 用历史 id 归属回放事件，历史轮次状态仍是权威。
  if (persistedTurn === undefined) {
    state.entries.push(turn);
    ops.push({ op: "entry.begin", entry: { ...turn } });
  }
  const candidate = state.turnCandidate;
  if (candidate === null) return ops;
  state.candidateTurnIds.push(turn.id);
  // `started` 已经到达（真实 pi 先响应后事件）：第一条运行就是这次 prompt 的运行。
  if (candidate.started && state.candidateTurnIds.length === 1) {
    ops.push(...attachCandidate(state, turn.id));
  }
  return ops;
}

/** 运行结束：封口本轮状态条目。 */
function closeTurn(state: SessionViewState, turnState: TurnState = "completed"): PatchOp[] {
  const id = state.currentTurnId;
  if (id === null) return [];
  state.currentTurnId = null;
  return settleTurn(state, id, turnState);
}

/**
 * 停止请求：把运行中的轮次标成 stopping，并记录这次停止要等的确认。
 * 返回空数组表示没有可停止的轮次，不需要等 pi 的 `agent_settled`。
 */
export function beginStopTurn(state: SessionViewState): PatchOp[] {
  const id = state.currentTurnId;
  if (id === null) return [];
  const turn = findEntry(state, id);
  if (turn === undefined || turn.turnState !== "running") return [];
  state.stopRequest = { turnId: id, aborted: null };
  turn.turnState = "stopping";
  return [{ op: "entry.upsert", entry: { ...turn } }];
}

/** 只收束仍在运行或停止中的轮次；已经有结果的轮次保留原结果。 */
function settleTurn(state: SessionViewState, id: string, turnState: TurnState): PatchOp[] {
  const turn = findEntry(state, id);
  if (turn === undefined) return [];
  if (turn.turnState !== "running" && turn.turnState !== "stopping") return [];
  turn.turnState = turnState;
  return [{ op: "entry.upsert", entry: { ...turn } }];
}

/**
 * 关闭进程后发布轮次结果：pi 确认中止才是 stopped，确认自然完成才是 completed，
 * 没有确认（强制关闭、异常退出）只能记 interrupted。停止目标与之后独立启动的运行
 * 分别收束：后者在关闭期间不会再有收尾事件，只能记 interrupted。
 */
export function settleTurnAfterClose(state: SessionViewState): PatchOp[] {
  const stop = state.stopRequest;
  state.stopRequest = null;
  const active = state.currentTurnId;
  state.currentTurnId = null;
  const ops = settleUnknownTools(state, active);
  if (stop !== null && stop.turnId !== active) ops.push(...settleUnknownTools(state, stop.turnId));
  if (stop !== null) {
    const aborted = stop.aborted;
    ops.push(...settleTurn(
      state,
      stop.turnId,
      aborted === true ? "stopped" : aborted === false ? "completed" : "interrupted",
    ));
    if (active !== null && active !== stop.turnId) ops.push(...settleTurn(state, active, "interrupted"));
    return ops;
  }
  if (active !== null) ops.push(...settleTurn(state, active, "interrupted"));
  return ops;
}

/** pi 的 `started` 响应：这次 prompt 确定启动了一轮运行。 */
function confirmStartedPrompt(state: SessionViewState): PatchOp[] {
  const candidate = state.turnCandidate;
  if (candidate === null) return [];
  candidate.started = true;
  if (candidate.matchedTurnIds.length === 1) {
    // 只有一条运行写出过同样的用户文字：它才是这次 prompt 的运行。
    return attachCandidate(state, candidate.matchedTurnIds[0]!);
  }
  if (state.candidateTurnIds.length === 1) {
    return attachCandidate(state, state.candidateTurnIds[0]!);
  }
  // 0 条：运行还没开始，等 `agent_start` 归属；多于 1 条：RPC id 只标识 prompt，无法唯一归属。
  if (state.candidateTurnIds.length > 1) dropTurnCandidate(state);
  return [];
}

/**
 * pi 把用户消息写进对话：文本一致是证据之一，但 `handled` 的扩展命令也会写出同样文字，
 * 所以先暂存，等 prompt 结果到达再决定是否回填。图片-only 消息按「两边都只有图片」匹配。
 */
function confirmUserMessage(state: SessionViewState, message: UnknownRecord, entryId?: string): PatchOp[] {
  const candidate = state.turnCandidate;
  if (candidate === null) return [];
  const content = message.content ?? message.text;
  const incoming = text(content).trim();
  const incomingImages = readImageBlocks(content).length;
  const textMatches = incoming !== "" && incoming === candidate.text.trim();
  const imageOnlyMatches = incoming === "" && candidate.imageCount > 0 && incomingImages > 0;
  if (!textMatches && !imageOnlyMatches) return [];
  const turnId = state.currentTurnId;
  // 只统计本次 prompt 之后启动的运行：之前的运行即使写出同样文字也不参与归属。
  if (turnId === null || !state.candidateTurnIds.includes(turnId)) return [];
  if (!candidate.matchedTurnIds.includes(turnId)) candidate.matchedTurnIds.push(turnId);
  // pi 确认后把图片在会话文件里的条目 id 写回，供 HTTP 按需取字节。
  const ops: PatchOp[] = [];
  if (entryId !== undefined && candidate.imageCount > 0 && incomingImages > 0) {
    const user = findEntry(state, candidate.userEntryId);
    if (user !== undefined) {
      user.imageRef = entryId;
      ops.push({ op: "entry.upsert", entry: { ...user } });
    }
  }
  if (candidate.matchedTurnIds.length > 1) {
    // 两条运行写出同样的用户文字：这条气泡的归属永远无法确定。
    dropTurnCandidate(state);
  }
  return ops;
}

function resolveToolEntry(state: SessionViewState, toolCallId: string): ChatEntry {
  const turnId = state.currentTurnId ?? undefined;
  const isolated = state.isolatedTools.get(turnId);
  const lookup = findToolEntry(state.entries, turnId, toolCallId, isolated?.get(toolCallId));
  if (lookup.entry !== undefined) return lookup.entry;
  const baseId = `tool-${toolCallId}`;
  const id = lookup.conflict || findEntry(state, baseId) !== undefined ? `tool-${randomUUID()}` : baseId;
  if (lookup.conflict) {
    const owners = isolated ?? new Map<string, string>();
    owners.set(toolCallId, id);
    state.isolatedTools.set(turnId, owners);
    warnToolConflict(turnId, toolCallId);
  }
  return { id, type: "tool", text: "", toolCallId, ...(turnId === undefined ? {} : { turnId }) };
}

function addToolCall(state: SessionViewState, value: unknown): PatchOp[] {
  const call = record(value);
  if (call === null || typeof call.id !== "string") return [];
  const existing = resolveToolEntry(state, call.id);
  if (existing.toolPhase === "finished") return [];
  const tool: ChatEntry = { ...existing, toolPhase: mergeToolPhase(existing.toolPhase, "declared", existing.turnId) };
  if (typeof call.name === "string") {
    if (tool.text === "") tool.text = call.name;
    tool.toolName = call.name;
  }
  if (call.arguments !== undefined) tool.details = { ...record(existing.details), arguments: call.arguments };
  upsertEntry(state, tool);
  return [{ op: "entry.upsert", entry: { ...tool } }];
}

/** 运行结束时仍未收到结果的本轮工具，只能确认结果未知。 */
function settleUnknownTools(state: SessionViewState, turn: string | null): PatchOp[] {
  const turnId = turn ?? undefined;
  const isolated = state.isolatedTools.get(turnId);
  const callIds = new Set(state.entries.flatMap((entry) => entry.type === "tool" && entry.turnId === turnId
    && (entry.toolPhase === "declared" || entry.toolPhase === "running") && entry.toolCallId !== undefined
    ? [entry.toolCallId] : []));
  const ops: PatchOp[] = [];
  for (const id of callIds) {
    const { entry } = findToolEntry(state.entries, turnId, id, isolated?.get(id));
    if (entry?.toolPhase !== "declared" && entry?.toolPhase !== "running") continue;
    entry.toolPhase = "unknown";
    ops.push({ op: "entry.upsert", entry: { ...entry } });
  }
  state.isolatedTools.delete(turnId);
  return ops;
}

/** 取得当前 assistant 的 pending 条目；没有就新建一条。 */
function ensurePending(state: SessionViewState): { entry: ChatEntry; begin: PatchOp | null } {
  if (state.currentAssistantId !== null) {
    const existing = findEntry(state, state.currentAssistantId);
    if (existing !== undefined) return { entry: existing, begin: null };
  }
  // 新消息从头累积内容块，不复用上一条消息的拼接结果。
  state.activeBlocks.clear();
  const id = `assistant-${randomUUID()}`;
  const entry: ChatEntry = { id, type: "assistant", text: "", pending: true };
  if (state.currentTurnId !== null) entry.turnId = state.currentTurnId;
  state.entries.push(entry);
  state.currentAssistantId = id;
  return { entry, begin: { op: "entry.begin", entry: { ...entry } } };
}

/** 把当前 pending 条目转正；空条目直接移除。 */
function settlePending(state: SessionViewState): PatchOp[] {
  const id = state.currentAssistantId;
  if (id === null) return [];
  state.currentAssistantId = null;
  state.activeBlocks.clear();
  const entry = findEntry(state, id);
  if (entry === undefined) return [];
  if (entry.text === "" && (entry.thinking ?? "") === "") {
    state.entries = state.entries.filter((item) => item.id !== id);
    return [{ op: "entry.remove", id }];
  }
  delete entry.pending;
  return [{ op: "entry.finalize", entry: { ...entry } }];
}

/** 中止/退出时把 pending 条目转正，保留半截正文并标记 interrupted。 */
export function finalizePending(state: SessionViewState, interrupted: boolean): PatchOp[] {
  const id = state.currentAssistantId;
  if (id === null) return [];
  state.currentAssistantId = null;
  state.activeBlocks.clear();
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

export interface StartupMatch {
  persistedTurn?: ChatEntry;
  persistedMessage?: ChatEntry;
}

function reduceEvent(state: SessionViewState, name: string, data: UnknownRecord, startup?: StartupMatch): PatchOp[] {
  switch (name) {
    case "agent_start":
      state.sawAgentStart = true;
      state.sawAgentSettled = false;
      return startTurn(state, startup?.persistedTurn);
    case "agent_settled": {
      state.sawAgentSettled = true;
      const stop = state.stopRequest;
      if (stop !== null && stop.turnId === state.currentTurnId) {
        // 停止目标已确认：先脱离活动运行指针，结果等进程关闭后再发布。
        // 之后 pi 若独立启动新一轮，也改不到这条已确认的轮次上。
        stop.aborted = data.aborted === true;
        const ops = settleUnknownTools(state, stop.turnId);
        state.currentTurnId = null;
        return ops;
      }
      return [
        ...settleUnknownTools(state, state.currentTurnId),
        ...closeTurn(state, data.aborted === true ? "stopped" : "completed"),
      ];
    }
    case "message_start": {
      const message = record(data.message);
      if (message === null) return [];
      if (message.role === "user") return confirmUserMessage(state, message);
      if (message.role !== "assistant") return [];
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
        return addToolCall(state, update.toolCall);
      }
      const field = kind === "text_delta" || kind === "text_end" ? "text"
        : kind === "thinking_delta" || kind === "thinking_end" ? "thinking"
        : null;
      if (field === null) return [];
      const contentIndex = typeof update.contentIndex === "number" ? update.contentIndex : 0;
      const { entry, begin } = ensurePending(state);
      const ops: PatchOp[] = begin === null ? [] : [begin];
      if (kind === "text_delta" || kind === "thinking_delta") {
        state.sawAssistantDelta = true;
        return [...ops, ...pushDelta(state, entry, field, contentIndex, text(update.delta))];
      }
      return [...ops, ...endBlock(state, entry, field, contentIndex, update.content)];
    }
    case "message_end": {
      const message = record(data.message) ?? record(data.entry);
      if (message === null) return [];
      if (message.role === "user") {
        if (startup === undefined) {
          const persistedEntry = record(data.entry);
          return confirmUserMessage(
            state,
            message,
            typeof persistedEntry?.id === "string" ? persistedEntry.id : undefined,
          );
        }
        if (startup.persistedMessage !== undefined) return [];
        // 重建时没有 Web prompt，无法确认归属的用户消息独立保留。
        const entry: ChatEntry = {
          id: `user-${randomUUID()}`, type: "user", text: text(message.content ?? message.text),
        };
        upsertEntry(state, entry);
        return [{ op: "entry.upsert", entry: { ...entry } }];
      }
      if (message.role !== "assistant") return [];
      if (startup?.persistedMessage !== undefined) {
        // 历史消息已在视图中，丢弃回放草稿与重复声明。
        const pending = state.currentAssistantId;
        state.currentAssistantId = null;
        state.activeBlocks.clear();
        if (pending !== null) state.entries = state.entries.filter((item) => item.id !== pending);
        return [];
      }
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
      // 完整消息是权威来源：用同一份解析重建正文、思考，并补上工具卡片。
      const content = message.content === undefined ? message.text : message.content;
      const parsed = readAssistantContent(content);
      for (const call of parsed.tools) ops.push(...addToolCall(state, call));
      const id = state.currentAssistantId ?? `assistant-${randomUUID()}`;
      const existing = findEntry(state, id);
      state.currentAssistantId = null;
      state.activeBlocks.clear();
      const entry: ChatEntry = { id, type: "assistant", text: parsed.text };
      if (state.currentTurnId !== null) entry.turnId = state.currentTurnId;
      if (parsed.thinking !== "") entry.thinking = parsed.thinking;
      if (message.details !== undefined) entry.details = message.details;
      const assistantEnd = readAssistantEnd(message.stopReason, content);
      if (assistantEnd !== undefined) entry.assistantEnd = assistantEnd;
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
      const existing = resolveToolEntry(state, toolCallId);
      if (existing.toolPhase === "finished") return [];
      const phase = name === "tool_execution_end" ? "finished" : "running";
      const tool: ChatEntry = { ...existing, toolPhase: mergeToolPhase(existing.toolPhase, phase, existing.turnId) };
      if (typeof data.toolName === "string") tool.toolName = data.toolName;
      if (name === "tool_execution_start") {
        const previous = record(existing.details) ?? {};
        if (data.args !== undefined) tool.details = { ...previous, arguments: data.args };
        else if (existing.details !== undefined) tool.details = existing.details;
      } else if (name === "tool_execution_update") {
        const previous = record(existing.details) ?? {};
        tool.details = { ...previous, partialResult: data.partialResult };
      } else {
        // 结束事件只带结果；arguments 来自 start/toolcall_end，必须合并而不是覆盖。
        const previous = record(existing.details) ?? {};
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

export function reducePiLine(state: SessionViewState, line: PiLine, startup?: StartupMatch): PatchOp[] {
  if (line.kind === "event") return reduceEvent(state, line.name, line.data, startup);
  if (line.kind === "extension") {
    const request = record(line.request);
    if (request === null) return [];
    return reduceExtension(state, request);
  }
  if (line.kind === "response") {
    if (!line.success) {
      // pi 拒绝这次 prompt：它没有启动任何运行。
      dropTurnCandidate(state);
      return [];
    }
    const data = record(line.data);
    const disposition = typeof data?.disposition === "string" ? data.disposition : "";
    if (disposition === "handled") {
      // 扩展命令自己处理了 prompt：没有运行属于这条乐观气泡。
      dropTurnCandidate(state);
      const system: ChatEntry = {
        id: `system-${randomUUID()}`,
        type: "system",
        text: "命令已处理",
      };
      upsertEntry(state, system);
      return [{ op: "entry.upsert", entry: { ...system } }];
    }
    if (disposition === "started") return confirmStartedPrompt(state);
    return [];
  }
  return [];
}
