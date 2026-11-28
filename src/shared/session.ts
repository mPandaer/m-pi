export type SessionStatus = "running" | "completed-unread" | "completed-read";

export type ChatEntryType = "user" | "assistant" | "tool" | "system" | "compaction";

export interface ChatEntry {
  id: string;
  type: ChatEntryType;
  text: string;
  thinking?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  temporary?: boolean;
  contentIndex?: number;
}

export interface ExtensionRequest {
  requestId: string;
  kind: "confirm" | "select" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  /** input 的占位提示。 */
  placeholder?: string;
  /** editor 的预填内容。 */
  prefill?: string;
}

export type AppCommandAction =
  | "new" | "resume" | "name" | "model" | "thinking" | "compact"
  | "session" | "export" | "copy" | "reload" | "help";

export interface CommandInfo {
  name: string;
  description?: string;
  source: "app" | "extension" | "prompt" | "skill";
  aliases?: string[];
  action?: AppCommandAction;
  sourceTag?: string;
  argumentHint?: string;
  disabledReason?: string;
}

export interface ModelOption {
  provider: string;
  modelId: string;
  label?: string;
}

export interface ModelState {
  models: ModelOption[];
  current: ModelOption | null;
  thinkingLevels: string[];
  currentThinkingLevel: string | null;
}

export interface SessionState {
  status: SessionStatus;
  title: string;
  lastActivityAt: string;
  lastCompletedAt: string | null;
  lastReadAt: string | null;
  error: string | null;
  needsAction: boolean;
}

export interface SessionSnapshot {
  sessionId: string;
  seq: number;
  state: SessionState;
  entries: ChatEntry[];
  draft: ChatEntry[];
  pendingExtensions: ExtensionRequest[];
  commands: CommandInfo[];
}

export interface PiEntry {
  id: string;
  parentId: string | null;
  type: string;
  role?: string;
  message?: unknown;
  details?: unknown;
}

export function selectBranch(entries: PiEntry[], leafId: string | null): PiEntry[] {
  if (leafId === null) return [];

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: PiEntry[] = [];
  const visited = new Set<string>();
  let currentId: string | null = leafId;

  while (currentId !== null && !visited.has(currentId)) {
    const entry = byId.get(currentId);
    if (entry === undefined) break;
    visited.add(currentId);
    branch.push(entry);
    currentId = entry.parentId;
  }

  return branch.reverse();
}

export function mergeEntries(current: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  const merged = new Map<string, ChatEntry>();
  for (const entry of [...current, ...incoming]) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}

export function statusFromEvents(
  sawAgentStart: boolean,
  sawAgentSettled: boolean,
  isUnread: boolean,
): SessionStatus {
  if (sawAgentStart && !sawAgentSettled) return "running";
  return isUnread ? "completed-unread" : "completed-read";
}
