import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { Project, SessionSummary } from "../shared/types.js";

export type Db = Database.Database;

export class DatabaseIntegrityError extends Error {
  readonly path: string;

  constructor(path: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DatabaseIntegrityError";
    this.path = path;
  }
}

export class DatabaseMigrationError extends Error {
  readonly path: string;

  constructor(path: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DatabaseMigrationError";
    this.path = path;
  }
}

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE projects (
    path           TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    trust_project  INTEGER NOT NULL DEFAULT 0,
    added_at       TEXT NOT NULL
  );

  CREATE TABLE sessions (
    id                 TEXT PRIMARY KEY,
    session_file       TEXT,
    project_path       TEXT NOT NULL REFERENCES projects(path) ON DELETE CASCADE,
    title              TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    last_activity_at   TEXT NOT NULL,
    last_completed_at  TEXT,
    last_read_at       TEXT,
    running            INTEGER NOT NULL DEFAULT 0,
    last_error         TEXT,
    title_sync_pending INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX idx_sessions_project_activity
    ON sessions(project_path, last_activity_at DESC);
  CREATE INDEX idx_sessions_unread
    ON sessions(last_completed_at, last_read_at);
  `,
];

export function migrate(db: Db): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let version = current; version < MIGRATIONS.length; version++) {
    const sql = MIGRATIONS[version]!;
    try {
      db.transaction(() => {
        db.exec(sql);
        // user_version 是事务性的：与 DDL 同事务提交，避免中间失败后重复建表。
        db.pragma(`user_version = ${version + 1}`);
      })();
    } catch (error) {
      throw new DatabaseMigrationError(db.name, `数据库迁移失败：${db.name}；请保留该文件并从备份恢复`, error);
    }
  }
}

function openAndCheck(dbPath: string): Db {
  let db: Db | undefined;
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    const result = db.pragma("integrity_check", { simple: true });
    if (result !== "ok") throw new Error(`integrity_check 返回 ${String(result)}`);
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 原异常才是原因，关闭失败不影响拒绝启动。
    }
    throw new DatabaseIntegrityError(
      dbPath,
      `数据库打开或完整性检查失败：${dbPath}；请保留该文件，从备份恢复或人工检查后再启动`,
      error,
    );
  }
}

export function openDatabase(dbPath: string): Db {
  const db = openAndCheck(dbPath);
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

type Row = Record<string, unknown>;

export function mapProjectRow(row: Row): Project {
  return {
    path: row.path as string,
    name: row.name as string,
    trustProject: row.trust_project !== 0,
    addedAt: row.added_at as string,
  };
}

export function mapSessionRow(row: Row): SessionSummary {
  return {
    id: row.id as string,
    sessionFile: row.session_file as string | null,
    projectPath: row.project_path as string,
    title: row.title as string,
    createdAt: row.created_at as string,
    lastActivityAt: row.last_activity_at as string,
    lastCompletedAt: row.last_completed_at as string | null,
    lastReadAt: row.last_read_at as string | null,
    running: row.running !== 0,
    lastError: row.last_error as string | null,
    titleSyncPending: row.title_sync_pending !== 0,
  };
}
