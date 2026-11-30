import type { ChatEntry, TurnState } from "@shared/session.js";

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
}

export interface ProcessRow {
  kind: "process";
  id: string;
  turnId: string;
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

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** 工具结果里的失败证据：显式错误标志或非零退出码。 */
function failedResult(value: UnknownRecord | null): boolean {
  if (value === null) return false;
  if (value.isError === true) return true;
  const exitCode = asNumber(value.exitCode ?? value.exit_code);
  return exitCode !== undefined && exitCode !== 0;
}

/** 只有收到结果的工具才能确认成功或失败。 */
function isFailedTool(entry: ChatEntry): boolean {
  if (entry.type !== "tool" || entry.toolPhase !== "finished") return false;
  const details = asRecord(entry.details);
  if (failedResult(details)) return true;
  const result = asRecord(details?.result);
  return failedResult(result) || failedResult(asRecord(result?.details));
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
    if (isFailedTool(entry)) failedCount += 1;
  }
  return { toolCount, failedCount };
}

/**
 * 运行中的进度提示只写可从事件确认的状态：
 * 执行中的工具名、思考中的助手消息，其余归为「处理中」。
 */
function progressOf(state: TurnState, members: readonly ChatEntry[]): string | null {
  if (state === "stopping") return "正在停止";
  if (state !== "running") return null;
  let runningTool: ChatEntry | undefined;
  let pendingAssistant: ChatEntry | undefined;
  for (const entry of members) {
    if (entry.type === "tool" && entry.toolPhase === "running") runningTool = entry;
    if (entry.type === "assistant" && entry.pending === true) pendingAssistant = entry;
  }
  if (runningTool !== undefined) return `正在运行 ${runningTool.toolName ?? "工具"}`;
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
