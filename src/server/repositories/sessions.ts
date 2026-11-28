import type { SessionSummary } from "../../shared/types.js";
import { mapSessionRow, type Db } from "../db.js";

type SessionRow = Record<string, unknown>;

const COLUMNS = `
  id, session_file, project_path, title, created_at, last_activity_at,
  last_completed_at, last_read_at, running, last_error, title_sync_pending
`;

export interface NewSession {
  id: string;
  sessionFile: string | null;
  projectPath: string;
  title: string;
  createdAt: string;
  lastActivityAt: string;
  lastCompletedAt?: string | null;
  lastReadAt?: string | null;
  running?: boolean;
  lastError?: string | null;
  titleSyncPending?: boolean;
}

export interface SessionPatch {
  sessionFile?: string | null;
  title?: string;
  lastActivityAt?: string;
  lastCompletedAt?: string | null;
  lastReadAt?: string | null;
  running?: boolean;
  lastError?: string | null;
  titleSyncPending?: boolean;
}

export function listSessions(db: Db): SessionSummary[] {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM sessions ORDER BY last_activity_at DESC`).all() as SessionRow[];
  return rows.map(mapSessionRow);
}

export function getSession(db: Db, id: string): SessionSummary | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
  return row ? mapSessionRow(row) : null;
}

export function insertSession(db: Db, input: NewSession): SessionSummary {
  db.prepare(`
    INSERT INTO sessions (
      id, session_file, project_path, title, created_at, last_activity_at,
      last_completed_at, last_read_at, running, last_error, title_sync_pending
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id, input.sessionFile, input.projectPath, input.title, input.createdAt, input.lastActivityAt,
    input.lastCompletedAt ?? null, input.lastReadAt ?? null,
    input.running ? 1 : 0, input.lastError ?? null, input.titleSyncPending ? 1 : 0,
  );
  return getSession(db, input.id)!;
}

export function updateSession(db: Db, id: string, patch: SessionPatch): SessionSummary | null {
  const fields: string[] = [];
  const values: unknown[] = [];
  if (patch.sessionFile !== undefined) {
    fields.push("session_file = ?");
    values.push(patch.sessionFile);
  }
  if (patch.title !== undefined) {
    fields.push("title = ?");
    values.push(patch.title);
  }
  if (patch.lastActivityAt !== undefined) {
    fields.push("last_activity_at = ?");
    values.push(patch.lastActivityAt);
  }
  if (patch.lastCompletedAt !== undefined) {
    fields.push("last_completed_at = ?");
    values.push(patch.lastCompletedAt);
  }
  if (patch.lastReadAt !== undefined) {
    fields.push("last_read_at = ?");
    values.push(patch.lastReadAt);
  }
  if (patch.running !== undefined) {
    fields.push("running = ?");
    values.push(patch.running ? 1 : 0);
  }
  if (patch.lastError !== undefined) {
    fields.push("last_error = ?");
    values.push(patch.lastError);
  }
  if (patch.titleSyncPending !== undefined) {
    fields.push("title_sync_pending = ?");
    values.push(patch.titleSyncPending ? 1 : 0);
  }
  if (fields.length > 0) {
    db.prepare(`UPDATE sessions SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
  }
  return getSession(db, id);
}

export function markSessionRead(db: Db, id: string, readAt: string): SessionSummary | null {
  return updateSession(db, id, { lastReadAt: readAt });
}

export function deleteSession(db: Db, id: string): boolean {
  return db.prepare("DELETE FROM sessions WHERE id = ?").run(id).changes > 0;
}
