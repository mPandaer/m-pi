import type { ChatEntry } from "../../shared/session.js";

export type ToolLookup = { entry: ChatEntry; conflict?: never } | {
  entry?: undefined;
  conflict: boolean;
};

/** 唯一归属来自轮次和调用 ID。隔离卡是本次事件流明确建立的归属。 */
export function findToolEntry(
  entries: readonly ChatEntry[], turnId: string | undefined, toolCallId: string, isolatedId?: string,
): ToolLookup {
  let match: ChatEntry | undefined;
  let conflict = false;
  let ambiguous = false;
  for (const entry of entries) {
    if (entry.type !== "tool" || entry.toolCallId !== toolCallId) continue;
    if (entry.turnId !== turnId) {
      conflict = true;
      continue;
    }
    if (entry.id === isolatedId) return { entry };
    if (match !== undefined) ambiguous = true;
    match = entry;
  }
  return match !== undefined && !ambiguous ? { entry: match } : { conflict: conflict || ambiguous };
}

export function warnToolConflict(turnId: string | undefined, toolCallId: string): void {
  console.warn(`[m-pi] 工具归属冲突，保留独立卡片（轮次 ${turnId ?? "未归属"}，调用 ${toolCallId}）`);
}
