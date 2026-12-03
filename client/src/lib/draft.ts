const DRAFT_PREFIX = "m-pi:draft:";
// 编辑版本属于当前页面，跨 Composer 重挂保留，无需持久化。
const revisions = new Map<string, number>();

export function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

export function readDraft(sessionId: string): string {
  if (typeof localStorage === "undefined") return "";
  return localStorage.getItem(draftKey(sessionId)) ?? "";
}

export function draftRevision(sessionId: string): number {
  return revisions.get(sessionId) ?? 0;
}

export function forgetDraftRevision(sessionId: string): void {
  revisions.delete(sessionId);
}

export function writeDraft(sessionId: string, value: string): void {
  revisions.set(sessionId, draftRevision(sessionId) + 1);
  if (typeof localStorage === "undefined") return;
  const key = draftKey(sessionId);
  if (value === "") localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

/** 撤回回填：草稿为空则填入，非空则换行追加到末尾。 */
export function mergeDraft(sessionId: string, text: string): void {
  if (text === "") return;
  const current = readDraft(sessionId);
  writeDraft(sessionId, current === "" ? text : `${current}\n${text}`);
}
