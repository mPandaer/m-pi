import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  getFileRecord,
  getProviderKinds,
  readStateFile,
  setFileRecord,
  setProviderKind,
  writeStateFileAtomic,
} from "../src/server/providers/state.js";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m-pi-providers-state-"));
  path = join(dir, "models-state.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("状态文件没有 kinds → getProviderKinds 返回空对象，不抛错", () => {
  writeFileSync(path, JSON.stringify({ version: 1, files: {} }));
  expect(getProviderKinds(readStateFile(path))).toEqual({});
});

it("写入 builtin 后重读仍在；kinds 与 files[].sources 互不影响", () => {
  const state = readStateFile(path);
  const record = {
    lastWrittenHash: "sha256:hash",
    lastWrittenAt: "2026-12-02T00:00:00Z",
    sources: { opencode: { m1: { contextWindow: "manual" as const } } },
  };
  setFileRecord(state, "/agent/models.json", record);
  setProviderKind(state, "opencode", "builtin");
  writeStateFileAtomic(path, state);

  expect(getProviderKinds(readStateFile(path))).toEqual({ opencode: "builtin" });
  expect(getFileRecord(readStateFile(path), "/agent/models.json")).toEqual(record);
  expect(JSON.parse(readFileSync(path, "utf8")).kinds).toEqual({ opencode: "builtin" });
});

it("文件里出现 __proto__ 键 → 忽略", () => {
  writeFileSync(path, '{"version":1,"kinds":{"__proto__":"builtin","opencode":"builtin"},"files":{"__proto__":{"lastWrittenHash":"x","lastWrittenAt":"y"}}}');
  const state = readStateFile(path);
  expect(getProviderKinds(state)).toEqual({ opencode: "builtin" });
  expect(getFileRecord(state, "__proto__")).toBeUndefined();
});
