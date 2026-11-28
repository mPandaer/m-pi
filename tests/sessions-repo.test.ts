import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../src/server/db.js";
import { deleteProject, insertProject } from "../src/server/repositories/projects.js";
import {
  deleteSession, getSession, insertSession, listSessions, markSessionRead, updateSession,
} from "../src/server/repositories/sessions.js";
import { isUnread } from "../src/shared/types.js";

let db: Db;
beforeEach(() => {
  db = openDatabase(join(mkdtempSync(join(tmpdir(), "m-pi-sess-")), "m-pi.db"));
  insertProject(db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
});

function makeSession(id: string, patch: Partial<Parameters<typeof insertSession>[1]> = {}) {
  return insertSession(db, {
    id, sessionFile: `/sessions/${id}.jsonl`, projectPath: "/srv/a", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", ...patch,
  });
}

it("按最近活动倒序列出并映射类型", () => {
  makeSession("a", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
  makeSession("b", { lastActivityAt: "2026-01-02T00:00:00.000Z", running: true, titleSyncPending: true });
  expect(listSessions(db).map(s => s.id)).toEqual(["b", "a"]);
  expect(listSessions(db)[0]).toMatchObject({ running: true, titleSyncPending: true });
});

it("部分更新、标记已读、删除", () => {
  makeSession("a");
  expect(updateSession(db, "a", { title: "新标题", lastError: "boom" })).toMatchObject({ title: "新标题", lastError: "boom" });
  expect(markSessionRead(db, "a", "2026-01-03T00:00:00.000Z")!.lastReadAt).toBe("2026-01-03T00:00:00.000Z");
  expect(deleteSession(db, "a")).toBe(true);
  expect(getSession(db, "a")).toBeNull();
});

it("删除项目级联删除会话", () => {
  makeSession("a");
  deleteProject(db, "/srv/a");
  expect(getSession(db, "a")).toBeNull();
});

it("未读 = lastCompletedAt > lastReadAt，相等或缺失都算已读", () => {
  const base = makeSession("a", { lastCompletedAt: "2026-01-02T00:00:00.000Z" });
  expect(isUnread(base)).toBe(true);
  expect(isUnread({ ...base, lastReadAt: "2026-01-02T00:00:00.000Z" })).toBe(false);
  expect(isUnread({ ...base, lastReadAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
  expect(isUnread({ ...base, lastCompletedAt: null })).toBe(false);
});

it("插入时补齐可选字段默认值", () => {
  expect(makeSession("a")).toEqual({
    id: "a", sessionFile: "/sessions/a.jsonl", projectPath: "/srv/a", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
    lastCompletedAt: null, lastReadAt: null, running: false, lastError: null, titleSyncPending: false,
  });
});

it("更新跳过 undefined、允许写入 null，不存在的 id 返回 null/false", () => {
  const base = makeSession("a", { lastCompletedAt: "2026-01-02T00:00:00.000Z", lastError: "boom" });
  expect(updateSession(db, "a", {})).toEqual(base);
  expect(updateSession(db, "a", { title: undefined, lastCompletedAt: null, lastError: null }))
    .toMatchObject({ title: "t", lastCompletedAt: null, lastError: null });
  expect(updateSession(db, "missing", { title: "x" })).toBeNull();
  expect(markSessionRead(db, "missing", "2026-01-03T00:00:00.000Z")).toBeNull();
  expect(deleteSession(db, "missing")).toBe(false);
});
