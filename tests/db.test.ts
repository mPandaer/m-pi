import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DatabaseIntegrityError, openDatabase } from "../src/server/db.js";

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), "m-pi-db-")), "m-pi.db");
}

it("建库、迁移、开启 WAL 与外键", () => {
  const db = openDatabase(tempDb());
  expect(db.pragma("user_version", { simple: true })).toBe(1);
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
  expect(names).toEqual(expect.arrayContaining(["projects", "sessions"]));
  db.close();
});

it("重复打开是幂等的", () => {
  const file = tempDb();
  openDatabase(file).close();
  expect(() => openDatabase(file).close()).not.toThrow();
});

it("损坏的数据库拒绝打开且保留文件", () => {
  const file = tempDb();
  writeFileSync(file, "this is not a sqlite database");
  expect(() => openDatabase(file)).toThrow(DatabaseIntegrityError);
  expect(existsSync(file)).toBe(true);
});
