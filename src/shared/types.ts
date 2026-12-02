export const DEFAULT_SESSION_TITLE = "新会话";

export interface Project {
  path: string;
  name: string;
  trustProject: boolean;
  addedAt: string;
}

export interface SessionSummary {
  id: string;
  sessionFile: string | null;
  projectPath: string;
  title: string;
  createdAt: string;
  lastActivityAt: string;
  lastCompletedAt: string | null;
  lastReadAt: string | null;
  running: boolean;
  lastError: string | null;
  titleSyncPending: boolean;
}

export function isUnread(session: SessionSummary): boolean {
  return session.lastCompletedAt !== null &&
    (session.lastReadAt === null || session.lastCompletedAt > session.lastReadAt);
}

export type ApiErrorCode =
  | "unauthorized" | "invalid-credentials" | "rate-limited"
  | "origin-required" | "forbidden-origin" | "invalid-body"
  | "invalid-path" | "project-exists" | "not-found" | "internal"
  | "validation-failed" | "drift" | "readback-failed" | "upstream-error"
  | "builtin-catalog-unavailable" | "builtin-unknown-provider" | "builtin-unsupported-auth"
  | "file-invalid" | "not-managed" | "conflict" | "takeover-preview-changed";
