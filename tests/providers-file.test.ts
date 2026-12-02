import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import {
  backupsDir,
  modelsDevCachePath,
  modelsJsonPath,
  providersStatePath,
  stateRoot,
} from "../src/server/providers/paths.js";
import {
  backupModelsFile,
  hashText,
  listBackups,
  readModelsFile,
  restoreBackup,
  writeIfUnchanged,
  writeModelsFileAtomic,
} from "../src/server/providers/models-file.js";
import { ModelsFileError } from "../src/server/providers/schema.js";
import {
  getFileRecord,
  readStateFile,
  setFileRecord,
  writeStateFileAtomic,
} from "../src/server/providers/state.js";

let dir: string;
let file: string;
let backDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m-pi-providers-file-"));
  file = join(dir, "models.json");
  backDir = join(dir, "backups");
});

it("原子写不残留临时文件，备份名带原因且列表倒序", () => {
  writeFileSync(file, "{\"providers\":{}}\n");
  writeModelsFileAtomic(file, "{\"providers\":{\"a\":{}}}\n");
  expect(readdirSync(dirname(file)).filter((n) => n.startsWith(".tmp"))).toEqual([]);

  const a = backupModelsFile(file, backDir, "takeover", new Date("2026-11-29T10:00:00Z"));
  const b = backupModelsFile(file, backDir, "save", new Date("2026-11-29T10:01:00Z"));
  expect(basename(a)).toMatch(/^models-20261129-100000-\d{3}-takeover\.json$/);
  expect(listBackups(backDir).map((x) => x.name)).toEqual([basename(b), basename(a)]);
});

it("writeIfUnchanged 在哈希不一致时拒绝写", () => {
  writeFileSync(file, "a");
  const hash = hashText("a");
  writeFileSync(file, "b");
  expect(writeIfUnchanged(file, hash, "c")).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("b");
});

it("符号链接写到真实目标", () => {
  const target = join(dir, "real-models.json");
  const link = join(dir, "models.json");
  writeFileSync(target, "old");
  symlinkSync(target, link);
  writeModelsFileAtomic(link, "new");
  expect(readFileSync(target, "utf8")).toBe("new");
});

it("原子写保留目标文件权限", () => {
  writeFileSync(file, "old");
  chmodSync(file, 0o600);
  writeModelsFileAtomic(file, "new");
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("首次写入 models.json 与 state 文件权限为 0600", () => {
  writeModelsFileAtomic(file, "{\"providers\":{}}\n");
  expect(statSync(file).mode & 0o777).toBe(0o600);

  const statePath = join(dir, "state", "models-state.json");
  const state = readStateFile(statePath);
  writeStateFileAtomic(statePath, state);
  expect(statSync(statePath).mode & 0o777).toBe(0o600);
});

it("agent 目录不存在时明确报错且不创建目录", () => {
  const missingDir = join(dir, "no-agent");
  expect(() => writeModelsFileAtomic(join(missingDir, "models.json"), "x"))
    .toThrow(/agent 目录不存在/);
  expect(existsSync(missingDir)).toBe(false);
});

it("hashText 是带前缀的 sha256", () => {  expect(hashText("a")).toBe(
    "sha256:ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
  );
  expect(hashText("a")).not.toBe(hashText("b"));
});

it("readModelsFile 缺文件返回 null，非法 JSON 抛带 cause 的 ModelsFileError", () => {
  expect(readModelsFile(join(dir, "absent.json"))).toBeNull();

  writeFileSync(file, "{\"providers\":{}}");
  expect(readModelsFile(file)).toEqual({
    text: "{\"providers\":{}}",
    parsed: { providers: {} },
    hash: hashText("{\"providers\":{}}"),
  });

  writeFileSync(file, "{oops");
  let caught: unknown;
  try {
    readModelsFile(file);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ModelsFileError);
  expect((caught as ModelsFileError).cause).toBeInstanceOf(SyntaxError);
});

it("writeIfUnchanged 在哈希一致时写入并返回 true", () => {
  writeFileSync(file, "a");
  expect(writeIfUnchanged(file, hashText("a"), "c")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("c");
});

it("listBackups 解析模型数，无法解析为 null，目录不存在为空", () => {
  expect(listBackups(backDir)).toEqual([]);

  writeFileSync(file, JSON.stringify({
    providers: {
      relay: { models: [{ id: "m1" }, { id: "m2" }] },
      other: { models: [{ id: "m3" }] },
    },
  }));
  backupModelsFile(file, backDir, "save", new Date("2026-11-29T10:00:00Z"));

  writeFileSync(file, "{oops");
  backupModelsFile(file, backDir, "failed-save", new Date("2026-11-29T10:01:00Z"));

  const [newest, oldest] = listBackups(backDir);
  expect(newest).toMatchObject({
    reason: "failed-save",
    createdAt: "2026-11-29T10:01:00.000Z",
    modelCount: null,
  });
  expect(oldest).toMatchObject({
    reason: "save",
    createdAt: "2026-11-29T10:00:00.000Z",
    modelCount: 3,
  });
  expect(typeof oldest?.size).toBe("number");
});

it("restoreBackup 通过原子写覆盖目标文件，不残留临时文件", () => {
  const backup = join(dir, "models-20261129-100000-000-takeover.json");
  writeFileSync(backup, "backup-content");
  writeFileSync(file, "current");
  restoreBackup(backup, file);
  expect(readFileSync(file, "utf8")).toBe("backup-content");
  expect(readdirSync(dir).filter((name) => name.startsWith(".tmp"))).toEqual([]);
});

it("state 文件跳过 __proto__/constructor/prototype 键", () => {
  const statePath = join(dir, "state", "models-state.json");
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    files: {
      "/a.json": { lastWrittenHash: "sha256:a", lastWrittenAt: "t" },
    },
  }).replace(
    "\"/a.json\"",
    "\"__proto__\":{\"lastWrittenHash\":\"x\",\"lastWrittenAt\":\"t\"},"
      + "\"constructor\":{\"lastWrittenHash\":\"y\",\"lastWrittenAt\":\"t\"},"
      + "\"prototype\":{\"lastWrittenHash\":\"z\",\"lastWrittenAt\":\"t\"},"
      + "\"/a.json\"",
  ));
  const state = readStateFile(statePath);
  expect(Object.keys(state.files)).toEqual(["/a.json"]);
});

it("路径基于 dbPath 的目录与 piAgentDir", () => {
  const config = { dbPath: join(dir, "state", "m-pi.db"), piAgentDir: join(dir, "agent") };
  expect(modelsJsonPath(config)).toBe(join(dir, "agent", "models.json"));
  expect(stateRoot(config)).toBe(join(dir, "state"));
  expect(providersStatePath(config)).toBe(join(dir, "state", "models-state.json"));
  expect(backupsDir(config)).toBe(join(dir, "state", "backups", "models"));
  expect(modelsDevCachePath(config)).toBe(join(dir, "state", "cache", "models-dev.json"));
});

it("state 文件缺失或非法时返回空状态", () => {
  const statePath = join(dir, "state", "models-state.json");
  expect(readStateFile(statePath)).toEqual({ version: 1, files: {}, kinds: {} });

  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, "{oops");
  expect(readStateFile(statePath)).toEqual({ version: 1, files: {}, kinds: {} });

  writeFileSync(statePath, JSON.stringify({ version: 2, files: {} }));
  expect(readStateFile(statePath)).toEqual({ version: 1, files: {}, kinds: {} });
});

it("state 读入旧版目录来源时映射为 models-dev，不写回文件", () => {
  const statePath = join(dir, "models-state.json");
  const legacyCatalog = 'catalog';
  const text = JSON.stringify({
    version: 1,
    files: {
      [file]: {
        lastWrittenHash: hashText("a"),
        lastWrittenAt: "2026-11-29T10:00:00.000Z",
        sources: { relay: { m1: { contextWindow: legacyCatalog, maxTokens: "provider" } } },
      },
    },
  });
  writeFileSync(statePath, text);

  expect(getFileRecord(readStateFile(statePath), file)?.sources).toEqual({
    relay: { m1: { contextWindow: "models-dev", maxTokens: "provider" } },
  });
  expect(readFileSync(statePath, "utf8")).toBe(text);
});

it("state 原子写回并可读写记录", () => {
  const statePath = join(dir, "state", "models-state.json");
  const state = readStateFile(statePath);
  setFileRecord(state, file, {
    lastWrittenHash: hashText("a"),
    lastWrittenAt: "2026-11-29T10:00:00.000Z",
    sources: { relay: { m1: { contextWindow: "models-dev" } } },
  });
  expect(getFileRecord(state, file)?.lastWrittenHash).toBe(hashText("a"));

  writeStateFileAtomic(statePath, state);
  expect(readStateFile(statePath)).toEqual(state);
  expect(readdirSync(dirname(statePath)).filter((n) => n.startsWith(".tmp"))).toEqual([]);
  expect(getFileRecord(state, join(dir, "other.json"))).toBeUndefined();
});
