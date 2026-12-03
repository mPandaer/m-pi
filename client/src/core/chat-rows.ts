import type { ChatEntry, TurnState } from "@shared/session.js";
import { readToolResult } from "@shared/tool-result.js";
import { toolActivity } from "./process-activity.js";

/** 主对话里的一行：普通条目、执行过程摘要，或一轮运行的状态记录。 */
export type ChatRow = EntryRow | ProcessRow | InterruptionRow;

export interface EntryRow {
  kind: "entry";
  /** 稳定行 id：普通条目用条目 id，过程子行带上所属摘要的前缀。 */
  id: string;
  entry: ChatEntry;
  /** 属于某段执行过程的子行；摘要收起时不会出现。 */
  processId?: string;
  /** 思考已归入执行过程，正文行不再重复展示。 */
  thinkingInProcess?: boolean;
  /** 卡内只展示这条消息的思考：正文留在主对话，两边各出现一次。 */
  thinkingOnly?: boolean;
}

export interface ProcessRow {
  kind: "process";
  id: string;
  turnId: string;
  /** 按提问合并的卡片：该提问覆盖的全部轮次；单轮卡片省略。 */
  turnIds?: string[];
  state: TurnState;
  /** 按 `toolCallId` 合并后的工具次数。 */
  toolCount: number;
  /** 收到明确结果且带失败证据的工具次数。 */
  failedCount: number;
  /** 可从事件确认的运行中提示；结束后为 `null`。 */
  progress: string | null;
  expanded: boolean;
}

export interface InterruptionRow {
  kind: "interruption";
  id: string;
  turnId: string;
  state: "stopped" | "interrupted";
}

/** 正文归入执行过程：同一条助手消息确认以工具调用结束时才移动。 */
export function assistantTextInProcess(entry: ChatEntry): boolean {
  return entry.type === "assistant" && entry.assistantEnd === "tool";
}

/** 需要放进执行过程展示的条目：思考、调用工具前的进度文字与工具本身。 */
function hasProcessDetail(entry: ChatEntry): boolean {
  if (entry.type === "tool") return true;
  if (entry.type !== "assistant") return false;
  return (entry.thinking ?? "") !== "" || assistantTextInProcess(entry);
}

function countTools(members: readonly ChatEntry[]): { toolCount: number; failedCount: number } {
  const seen = new Set<string>();
  let toolCount = 0;
  let failedCount = 0;
  for (const entry of members) {
    if (entry.type !== "tool") continue;
    const callId = entry.toolCallId ?? entry.id;
    if (seen.has(callId)) continue;
    seen.add(callId);
    toolCount += 1;
    if (readToolResult(entry).failed) failedCount += 1;
  }
  return { toolCount, failedCount };
}

/** 逐轮卡片只用工具名；按提问合并的卡片换成能读出动作与对象的 toolActivity。 */
function toolNameProgress(entry: ChatEntry): string {
  return `正在运行 ${entry.toolName ?? "工具"}`;
}

/**
 * 运行中的进度提示只写可从事件确认的状态：
 * 执行中的工具名、思考中的助手消息，其余归为「处理中」。
 */
function progressOf(
  state: TurnState,
  members: readonly ChatEntry[],
  toolProgress: (entry: ChatEntry) => string = toolNameProgress,
): string | null {
  if (state === "stopping") return "正在停止";
  if (state !== "running") return null;
  let runningTool: ChatEntry | undefined;
  let pendingAssistant: ChatEntry | undefined;
  for (const entry of members) {
    if (entry.type === "tool" && entry.toolPhase === "running") runningTool = entry;
    if (entry.type === "assistant" && entry.pending === true) pendingAssistant = entry;
  }
  if (runningTool !== undefined) return toolProgress(runningTool);
  // 只有收到思考内容才算「正在思考」：message_start 建出的空 pending 助手不代表思考。
  if (
    pendingAssistant !== undefined
    && pendingAssistant.text === ""
    && (pendingAssistant.thinking ?? "") !== ""
  ) {
    return "正在思考";
  }
  return "处理中";
}

function processRowId(turnId: string): string {
  return `process-${turnId}`;
}

interface TurnProjection {
  members: readonly ChatEntry[];
  expanded: boolean;
  rows: ChatRow[];
}

/**
 * 投影缓存挂在轮次条目对象上：补丁替换条目后旧投影自然失效，没有条数上限，
 * 也不会因为历史变长而互相驱逐。流式补丁只让受影响的轮次换新行对象。
 */
const projections = new WeakMap<ChatEntry, TurnProjection>();

function sameEntries(left: readonly ChatEntry[], right: readonly ChatEntry[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function projectTurn(
  turn: ChatEntry,
  members: readonly ChatEntry[],
  expanded: ReadonlySet<string>,
): { rows: ChatRow[]; interruption: InterruptionRow | null } {
  const id = processRowId(turn.id);
  const isExpanded = expanded.has(id);
  const cached = projections.get(turn);
  if (
    cached !== undefined
    && cached.expanded === isExpanded
    && sameEntries(cached.members, members)
  ) {
    return {
      rows: cached.rows,
      interruption: interruptionOf(turn),
    };
  }

  const details = members.filter(hasProcessDetail);
  const state = turn.turnState ?? "completed";
  const rows: ChatRow[] = [];
  if (details.length > 0) {
    rows.push({
      kind: "process",
      id,
      turnId: turn.id,
      state,
      ...countTools(details),
      progress: progressOf(state, members),
      expanded: isExpanded,
    });
    if (isExpanded) {
      for (const entry of details) {
        rows.push({
          kind: "entry",
          id: `${id}:${entry.id}`,
          entry,
          processId: id,
          thinkingInProcess: true,
        });
      }
    }
  }

  projections.set(turn, { members, expanded: isExpanded, rows });
  return { rows, interruption: interruptionOf(turn) };
}

/** 停止或异常退出留下状态记录；它排在本轮正文之后。 */
function interruptionOf(turn: ChatEntry): InterruptionRow | null {
  const state = turn.turnState;
  if (state !== "stopped" && state !== "interrupted") return null;
  return {
    kind: "interruption",
    id: `interruption-${turn.id}`,
    turnId: turn.id,
    state,
  };
}

/**
 * 把权威条目投影成聊天行：每轮一个默认收起的执行过程，工具、思考与进度文字
 * 收在里面；正文按助手消息的终止方式留在主对话。没有归属证据的条目原样展示。
 */
export function projectChatRows(
  entries: readonly ChatEntry[],
  expanded: ReadonlySet<string>,
): ChatRow[] {
  const turns = new Set<string>();
  const members = new Map<string, ChatEntry[]>();
  for (const entry of entries) {
    if (entry.type === "turn") {
      turns.add(entry.id);
      continue;
    }
    if (entry.turnId === undefined) continue;
    const list = members.get(entry.turnId);
    if (list === undefined) members.set(entry.turnId, [entry]);
    else list.push(entry);
  }

  // 每轮最后一个成员的位置：状态行要在它之后、下一条不属于该轮的内容之前输出。
  // 只看归属，不看条目类型：系统行、压缩分隔符和没有 turnId 的独立回复都不能
  // 被状态行越过，也不能把状态行提前挤到本轮正文之前。
  const lastMemberIndex = new Map<string, number>();
  for (let index = 0; index < entries.length; index += 1) {
    const turnId = entries[index].turnId;
    if (turnId === undefined) continue;
    lastMemberIndex.set(turnId, index);
  }

  const rows: ChatRow[] = [];
  let pendingInterruption: InterruptionRow | null = null;
  let flushAfter = -1;
  const flushInterruption = (): void => {
    if (pendingInterruption === null) return;
    rows.push(pendingInterruption);
    pendingInterruption = null;
    flushAfter = -1;
  };

  const pushEntryRow = (entry: ChatEntry): void => {
    const inTurn = entry.turnId !== undefined && turns.has(entry.turnId);
    // 工具是过程子行，已随摘要输出。
    if (inTurn && entry.type === "tool") return;
    if (inTurn && entry.type === "assistant") {
      // 过程子行随摘要输出；没有移入过程的正文仍在主对话。
      if (assistantTextInProcess(entry) || entry.text === "") return;
      rows.push({ kind: "entry", id: entry.id, entry, thinkingInProcess: true });
      return;
    }
    rows.push({ kind: "entry", id: entry.id, entry });
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.type === "turn") {
      flushInterruption();
      const projection = projectTurn(entry, members.get(entry.id) ?? [], expanded);
      rows.push(...projection.rows);
      pendingInterruption = projection.interruption;
      // 没有成员的轮次把状态行排在轮次行之后。
      if (pendingInterruption !== null) {
        flushAfter = Math.max(index, lastMemberIndex.get(entry.id) ?? -1);
      }
      continue;
    }
    // 本轮最后一个成员已经输出：先收束状态行，再输出下一条不属于它的内容。
    if (pendingInterruption !== null && index > flushAfter) flushInterruption();
    pushEntryRow(entry);
  }
  flushInterruption();
  return rows;
}

/** 段内收进卡内的条目：工具、思考，以及最后一条结论之前的过渡正文。 */
function promptDetail(entry: ChatEntry, finalAssistant: ChatEntry | undefined): boolean {
  if (hasProcessDetail(entry)) return true;
  return entry !== finalAssistant && entry.type === "assistant" && entry.text !== "";
}

/** 一段提问的结论：最后一条不以工具调用结束的助手正文。 */
function finalAssistantOf(members: readonly ChatEntry[]): ChatEntry | undefined {
  let final: ChatEntry | undefined;
  for (const entry of members) {
    if (entry.type !== "assistant" || entry.text === "") continue;
    if (entry.assistantEnd === "tool") continue;
    final = entry;
  }
  return final;
}

/** 该段涉及的全部轮次，按出现顺序去重；用户条目确认归属后也带 turnId。 */
function segmentTurnIds(user: ChatEntry, members: readonly ChatEntry[]): string[] {
  const ids: string[] = [];
  const add = (turnId: string | undefined): void => {
    if (turnId !== undefined && !ids.includes(turnId)) ids.push(turnId);
  };
  add(user.turnId);
  for (const entry of members) add(entry.type === "turn" ? entry.id : entry.turnId);
  return ids;
}

/** 卡的状态跟随段内最后一轮：一次提问结束后不残留更早轮次的状态。 */
function segmentState(members: readonly ChatEntry[]): TurnState {
  let state: TurnState = "completed";
  for (const entry of members) {
    if (entry.type === "turn") state = entry.turnState ?? "completed";
  }
  return state;
}

/** 没有轮次归属证据时原样展示；空助手占位（message_start）跳过。 */
function pushPlainRow(rows: ChatRow[], entry: ChatEntry): void {
  if (entry.type === "turn") {
    const interruption = interruptionOf(entry);
    if (interruption !== null) rows.push(interruption);
    return;
  }
  if (entry.type === "assistant" && entry.text === "" && (entry.thinking ?? "") === "") return;
  rows.push({ kind: "entry", id: entry.id, entry });
}

/**
 * 一段提问的执行过程：卡紧跟提问，结论在卡后，其余系统/压缩/中断行按时间序跟上。
 * 没有 turn 证据时无法确定卡的 id，退回逐条展示而不是丢弃内容。
 */
function projectPromptSegment(
  user: ChatEntry,
  members: readonly ChatEntry[],
  expanded: ReadonlySet<string>,
): ChatRow[] {
  const rows: ChatRow[] = [{ kind: "entry", id: user.id, entry: user }];
  const turnIds = segmentTurnIds(user, members);
  const firstTurnId = turnIds[0];
  if (firstTurnId === undefined) {
    for (const entry of members) pushPlainRow(rows, entry);
    return rows;
  }

  const state = segmentState(members);
  const finalAssistant = finalAssistantOf(members);
  const details = members.filter((entry) => promptDetail(entry, finalAssistant));
  const id = `process-prompt-${firstTurnId}`;
  const isExpanded = expanded.has(id);
  // 没有过程明细的提问（纯问答）不产生卡。
  if (details.length > 0) {
    rows.push({
      kind: "process",
      id,
      turnId: firstTurnId,
      turnIds,
      state,
      ...countTools(details),
      progress: progressOf(state, members, toolActivity),
      expanded: isExpanded,
    });
    if (isExpanded) {
      for (const entry of details) {
        rows.push({
          kind: "entry",
          id: `${id}:${entry.id}`,
          entry,
          processId: id,
          thinkingInProcess: true,
          // 结论的正文留在主对话；卡内只需要它的思考。
          ...(entry === finalAssistant ? { thinkingOnly: true } : {}),
        });
      }
    }
  }
  if (finalAssistant !== undefined) {
    rows.push({ kind: "entry", id: finalAssistant.id, entry: finalAssistant, thinkingInProcess: true });
  }
  for (const entry of members) {
    if (entry.type === "turn") {
      const interruption = interruptionOf(entry);
      if (interruption !== null) rows.push(interruption);
    } else if (entry.type === "system" || entry.type === "compaction") {
      rows.push({ kind: "entry", id: entry.id, entry });
    }
  }
  return rows;
}

/**
 * 按提问合并的投影：一次提问一张执行过程卡，跨该段全部轮次合并工具与过渡正文；
 * 桌面 ChatView 仍用逐轮展开的 projectChatRows。
 */
export function projectPromptRows(
  entries: readonly ChatEntry[],
  expanded: ReadonlySet<string>,
): ChatRow[] {
  const rows: ChatRow[] = [];
  let index = 0;
  // 第一条提问之前的内容没有卡可归属，按时间序原样展示。
  while (index < entries.length && entries[index]?.type !== "user") {
    const entry = entries[index];
    if (entry === undefined) break;
    pushPlainRow(rows, entry);
    index += 1;
  }
  while (index < entries.length) {
    const user = entries[index];
    if (user === undefined) break;
    index += 1;
    const start = index;
    while (index < entries.length && entries[index]?.type !== "user") index += 1;
    rows.push(...projectPromptSegment(user, entries.slice(start, index), expanded));
  }
  return rows;
}
