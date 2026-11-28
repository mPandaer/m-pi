import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../src/server/db.js";
import { deleteProject, getProject, insertProject, listProjects, updateProject } from "../src/server/repositories/projects.js";

let db: Db;
beforeEach(() => {
  db = openDatabase(join(mkdtempSync(join(tmpdir(), "m-pi-repo-")), "m-pi.db"));
});

it("增删改查", () => {
  const p = insertProject(db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  expect(getProject(db, "/srv/a")).toEqual(p);
  expect(listProjects(db)).toHaveLength(1);
  expect(updateProject(db, "/srv/a", { name: "A", trustProject: true })).toMatchObject({ name: "A", trustProject: true });
  expect(deleteProject(db, "/srv/a")).toBe(true);
  expect(getProject(db, "/srv/a")).toBeNull();
});

it("重复路径抛唯一约束错误", () => {
  const input = { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" };
  insertProject(db, input);
  expect(() => insertProject(db, input)).toThrow();
});

it("按组内最近会话活动倒序，无会话时回落到 added_at", () => {
  insertProject(db, { path: "/srv/old", name: "old", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertProject(db, { path: "/srv/new", name: "new", trustProject: false, addedAt: "2026-01-02T00:00:00.000Z" });
  db.prepare(
    "INSERT INTO sessions (id, project_path, title, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)",
  ).run("s1", "/srv/old", "t", "2026-01-03T00:00:00.000Z", "2026-01-04T00:00:00.000Z");
  expect(listProjects(db).map((p) => p.path)).toEqual(["/srv/old", "/srv/new"]);
});
