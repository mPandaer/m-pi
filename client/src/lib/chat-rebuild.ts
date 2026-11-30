import type { ChatEntry } from "@shared/session.js";
import { chatDisclosureFor, replaceChatDisclosure } from "./chat-disclosure.js";
import { projectChatRows } from "./chat-rows.js";

function uniqueBy(entries: readonly ChatEntry[], keyOf: (entry: ChatEntry) => string | undefined) {
  const unique = new Map<string, ChatEntry | null>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (key !== undefined && key !== "") unique.set(key, unique.has(key) ? null : entry);
  }
  return unique;
}

function indexTurns(entries: readonly ChatEntry[]) {
  const turns = new Map(entries.filter((entry) => entry.type === "turn").map((entry) => [entry.id, [] as ChatEntry[]]));
  for (const entry of entries) {
    if (entry.turnId !== undefined) turns.get(entry.turnId)?.push(entry);
  }
  return turns;
}

function messageKey(entry: ChatEntry): string | undefined {
  if (entry.type !== "assistant" && entry.type !== "user") return undefined;
  if (entry.pending || (entry.text === "" && !entry.thinking)) return undefined;
  return JSON.stringify([entry.type, entry.text, entry.thinking ?? "", entry.assistantEnd ?? null]);
}

/** 仅在两边的轮次能用该会话内唯一的工具调用互相印证时迁移。 */
export function migrateChatRebuild(
  sessionId: string, before: readonly ChatEntry[], after: readonly ChatEntry[],
): ReadonlyMap<string, string> | undefined {
  const beforeTurns = indexTurns(before);
  const afterTurns = indexTurns(after);
  const toolKey = (entry: ChatEntry) => entry.type === "tool" ? entry.toolCallId : undefined;
  const beforeTools = uniqueBy(before, toolKey);
  const afterTools = uniqueBy(after, toolKey);
  const forward = new Map<string, Set<string>>();
  const backward = new Map<string, Set<string>>();
  const entryPairs = new Map<string, ChatEntry>();
  function link(edges: Map<string, Set<string>>, from: string, to: string) {
    const targets = edges.get(from) ?? new Set<string>();
    targets.add(to);
    edges.set(from, targets);
  }
  for (const [callId, oldTool] of beforeTools) {
    const newTool = afterTools.get(callId);
    if (oldTool?.turnId === undefined || newTool?.turnId === undefined) continue;
    if (!beforeTurns.has(oldTool.turnId) || !afterTurns.has(newTool.turnId)) continue;
    link(forward, oldTool.turnId, newTool.turnId);
    link(backward, newTool.turnId, oldTool.turnId);
    entryPairs.set(oldTool.id, newTool);
  }

  const previous = chatDisclosureFor(sessionId);
  const expanded = new Set(previous);
  const aliases = new Map<string, string>();
  for (const [oldTurn, targets] of forward) {
    if (targets.size !== 1) continue;
    const newTurn = targets.values().next().value!;
    if (backward.get(newTurn)?.size !== 1) continue;
    const oldProcess = `process-${oldTurn}`;
    const newProcess = `process-${newTurn}`;
    if (oldProcess === newProcess) continue;
    aliases.set(oldProcess, newProcess);
    if (previous.has(oldProcess)) expanded.add(newProcess);
    else expanded.delete(newProcess);
    const oldMembers = beforeTurns.get(oldTurn)!;
    const newMembers = uniqueBy(afterTurns.get(newTurn)!, messageKey);
    for (const [key, oldEntry] of uniqueBy(oldMembers, messageKey)) {
      const newEntry = newMembers.get(key);
      if (oldEntry !== null && newEntry != null) entryPairs.set(oldEntry.id, newEntry);
    }
    for (const oldEntry of oldMembers) {
      const newEntry = entryPairs.get(oldEntry.id);
      if (newEntry?.turnId !== newTurn) continue;
      if (oldEntry.type === "tool" && previous.has(oldEntry.id)) expanded.add(newEntry.id);
      aliases.set(oldEntry.id, newEntry.id);
      aliases.set(`${oldProcess}:${oldEntry.id}`, `${newProcess}:${newEntry.id}`);
    }
  }
  if (aliases.size === 0) return undefined;
  const visibleIds = new Set(projectChatRows(after, expanded).map((row) => row.id));
  for (const [from, to] of aliases) {
    if (from === to || !visibleIds.has(to)) aliases.delete(from);
  }
  replaceChatDisclosure(sessionId, expanded);
  return aliases;
}
