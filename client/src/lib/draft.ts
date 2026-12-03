const DRAFT_PREFIX = "m-pi:draft:";

export function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

export function readDraft(sessionId: string): string {
  if (typeof localStorage === "undefined") return "";
  return localStorage.getItem(draftKey(sessionId)) ?? "";
}

export function writeDraft(sessionId: string, value: string): void {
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
