import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPiCatalog, resolvePiInstallDir } from "../src/server/providers/pi-catalog.js";

const model = {
  id: "glm-5.3-flash",
  name: "GLM-5.3-Flash",
  api: "openai-completions",
  provider: "zai",
  baseUrl: "https://api.z.ai/api/coding/paas/v4",
  contextWindow: 1_000_000,
  maxTokens: 131_072,
  input: ["text"],
  reasoning: true,
  thinkingLevelMap: { off: null, high: "high" },
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function createRelease(installRoot: string, version = "1.7.0") {
  const release = join(installRoot, "releases", version);
  const data = join(release, "node_modules/@earendil-works/pi-ai/dist/providers/data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(installRoot, "current-version"), `${version}\n`);
  return { release, data };
}

function fixture(schemaVersion = 6) {
  const root = mkdtempSync(join(tmpdir(), "m-pi-pi-catalog-"));
  roots.push(root);
  const piAgentDir = join(root, "agent");
  const installRoot = join(piAgentDir, "install");
  const { release, data } = createRelease(installRoot);
  const manifest = join(data, ".manifest.json");
  const generatedAt = "2026-11-27T16:40:10.684Z";
  writeJson(manifest, { schemaVersion, generatedAt, structureHash: "hash", files: { "zai.json": "hash" } });
  writeJson(join(data, "zai.json"), { [model.api]: { [`chat:${model.id}`]: model } });
  return { options: { piAgentDir }, root, installRoot, release, data, manifest, generatedAt, store: join(piAgentDir, "models-store.json") };
}

function available(options: Parameters<typeof loadPiCatalog>[0]) {
  const catalog = loadPiCatalog(options);
  if (!catalog.available) throw new Error(catalog.reason);
  return catalog;
}

describe("pi 内置目录", () => {
  it("从 install/current-version 返回当前发行目录", () => {
    const { options, release } = fixture();
    expect(resolvePiInstallDir(options)).toBe(release);
  });

  it("读取 zai 的百万窗口、可用档位与原始档位映射", () => {
    const { options, generatedAt } = fixture();
    expect(available(options)).toMatchObject({ generatedAt, providers: [{
      id: "zai", fromStore: false, models: [{
        id: model.id, api: model.api, baseUrl: model.baseUrl, contextWindow: 1_000_000,
        thinkingLevels: ["high"], thinkingLevelMap: { off: null, high: "high" },
        cost: model.cost,
      }],
    }] });
  });

  it("归一化目录投票使用非空档位集合及实际存在的价格项", () => {
    const { options, store } = fixture();
    writeJson(store, { zai: { models: [{
      id: model.id, api: model.api, thinkingLevelMap: { off: null, max: "vendor-max", low: "vendor-low" },
      cost: { output: 2 },
    }] } });
    expect(available(options).lookup(model.id)).toEqual({
      values: { cost: { output: 2 }, reasoning: true, thinkingLevels: ["low", "max"] },
      ambiguous: false, ambiguousFields: [],
    });
  });

  it("更新目录替换同供应商同 id 的模型且不产生歧义", () => {
    const { options, store } = fixture();
    const checkedAt = Date.parse("2026-11-29T01:02:03Z");
    const updatedModel = { id: model.id, api: model.api, contextWindow: 200_000 };
    writeJson(store, {
      zai: { models: [updatedModel], checkedAt, etag: "etag" },
      "store-only": { models: [{ ...updatedModel, id: "other" }], checkedAt: checkedAt - 5_000 },
    });
    const catalog = available(options);
    expect(catalog.lookup(model.id)).toEqual({
      values: { contextWindow: 200_000 }, ambiguous: false, ambiguousFields: [],
    });
    expect(catalog.storeCheckedAt).toBe("2026-11-29T01:02:03.000Z");
    expect(catalog.providers).toEqual([
      { id: "zai", fromStore: true, models: [updatedModel] },
      { id: "store-only", fromStore: true, models: [{ ...updatedModel, id: "other" }] },
    ]);
  });

  it("pi 目录不为归一化为空的模型建立公共索引", () => {
    const { options, store } = fixture();
    writeJson(store, { extra: { models: [{ id: "vendor-a/", api: model.api, contextWindow: 12345 }] } });
    const catalog = available(options);
    for (const id of ["vendor-b/", "vendor-a/"]) {
      expect(catalog.lookup(id)).toEqual({ values: {}, ambiguous: false, ambiguousFields: [] });
    }
    expect(catalog.lookup(model.id).values.contextWindow).toBe(1_000_000);
  });

  it("按归一化 id 查找档位后缀和大小写不同的模型", () => {
    const catalog = available(fixture().options);
    expect(catalog.lookup("glm-5.3-flash(high)").values.contextWindow).toBe(1_000_000);
    expect(catalog.lookup("GLM-5.3-Flash").values.contextWindow).toBe(1_000_000);
  });

  it("不支持的清单版本降级并说明版本", () => {
    expect(loadPiCatalog(fixture(99).options)).toEqual({
      available: false, reason: expect.stringMatching(/版本.*99/),
    });
  });

  it("没有 current-version 时降级而不抛错", () => {
    const { options, installRoot } = fixture();
    rmSync(join(installRoot, "current-version"));
    expect(loadPiCatalog(options)).toEqual({ available: false, reason: expect.stringMatching(/安装目录/) });
  });

  it("显式安装目录优先，托管安装入口优先于 current-version", () => {
    const { options, root, release } = fixture();
    const siblingInstall = join(root, "install");
    const managed = createRelease(siblingInstall);
    writeJson(join(managed.data, ".manifest.json"), { schemaVersion: 7 });
    const preferred = createRelease(join(root, "other-install"));
    writeJson(join(preferred.data, ".manifest.json"), { schemaVersion: 6 });
    const entrypoint = join(preferred.release, "pi");
    writeFileSync(entrypoint, "");
    writeJson(join(siblingInstall, "managed-install.json"), { entrypoint: { path: entrypoint } });
    expect(resolvePiInstallDir({ ...options, piInstallDir: release })).toBe(release);
    expect(resolvePiInstallDir(options)).toBe(preferred.release);
    rmSync(join(siblingInstall, "managed-install.json"));
    expect(resolvePiInstallDir(options)).toBe(managed.release);
  });

  it("沿 piPath 的真实祖先查找托管安装", () => {
    const { options, root, installRoot } = fixture();
    rmSync(join(installRoot, "current-version"));
    const otherAgent = join(root, "other-agent");
    const other = createRelease(join(otherAgent, "install"));
    writeJson(join(other.data, ".manifest.json"), { schemaVersion: 6 });
    const entrypoint = join(otherAgent, "pi");
    const piPath = join(root, "pi-link");
    writeFileSync(entrypoint, "");
    symlinkSync(entrypoint, piPath);
    expect(resolvePiInstallDir({ ...options, piPath })).toBe(other.release);
  });

  it.each([undefined, { ".": "./dist/index.js" }])("按 pi 入口的模块搜索路径解析包（exports=%j）", (exports) => {
    const { options, root, installRoot } = fixture();
    rmSync(join(installRoot, "current-version"));
    const piPath = join(root, "bin/pi");
    mkdirSync(join(root, "bin"));
    writeFileSync(piPath, "");
    const packageDir = join(root, "node_modules/fixture/node_modules/@earendil-works/pi-ai");
    const data = join(packageDir, "dist/providers/data");
    mkdirSync(data, { recursive: true });
    writeJson(join(packageDir, "package.json"), { exports });
    writeJson(join(data, ".manifest.json"), { schemaVersion: 7 });
    mkdirSync(join(root, "bin/node_modules"));
    symlinkSync(join(root, "node_modules/fixture/node_modules/@earendil-works"), join(root, "bin/node_modules/@earendil-works"));
    expect(resolvePiInstallDir({ ...options, piPath })).toBe(packageDir);
  });

  it("只读取 chat 条目，跨供应商忽略 api 分别计票", () => {
    const { options, data } = fixture(7);
    const openAi = { ...model, contextWindow: 500_000, api: "api-原始值" };
    writeJson(join(data, "other.json"), {
      [openAi.api]: {
        [`chat:${model.id}`]: { ...openAi, type: "chat" },
        "chat:not-chat": { ...openAi, id: "not-chat", type: "embedding" },
        "embedding:not-chat": { ...openAi, id: "not-chat" },
      },
      "另一个-api": { [`chat:${model.id}`]: openAi },
    });
    const catalog = available(options);
    expect(catalog.providers.find((provider) => provider.id === "other")?.models).toHaveLength(2);
    expect(catalog.providers.find((provider) => provider.id === "other")?.models[0]?.api).toBe(openAi.api);
    expect(catalog.lookup(model.id)).toMatchObject({ ambiguous: true, ambiguousFields: ["contextWindow"] });
    expect(catalog.lookup(model.id).values.contextWindow).toBeUndefined();
    expect(catalog.lookup("not-chat")).toEqual({ values: {}, ambiguous: false, ambiguousFields: [] });

    writeJson(join(data, "third.json"), { [openAi.api]: { [`chat:${model.id}`]: openAi } });
    expect(available(options).lookup(model.id)).toMatchObject({
      values: { contextWindow: 500_000 }, ambiguous: false, ambiguousFields: [],
    });
  });

  it("复用缓存并在清单与更新文件的 mtime 改变时重新读取", () => {
    const { options, manifest, store } = fixture();
    const bundled = available(options);
    expect(loadPiCatalog(options)).toBe(bundled);
    writeJson(store, { zai: { models: [{ ...model, contextWindow: 200_000 }] } });
    const updated = available(options);
    expect(updated.lookup(model.id).values.contextWindow).toBe(200_000);
    writeJson(store, { zai: { models: [{ ...model, contextWindow: 300_000 }] } });
    utimesSync(store, 1000, 1000);
    expect(available(options).lookup(model.id).values.contextWindow).toBe(300_000);
    writeJson(manifest, { schemaVersion: 99 });
    utimesSync(manifest, 2000, 2000);
    expect(loadPiCatalog(options)).toMatchObject({ available: false });
  });

  it("不同代理共用发行目录时不会串用 mtime 相同的更新目录", () => {
    const { options, root, release, store } = fixture();
    const otherAgentDir = join(root, "other-agent");
    mkdirSync(otherAgentDir);
    const otherStore = join(otherAgentDir, "models-store.json");
    writeJson(store, { zai: { models: [{ ...model, contextWindow: 200_000 }] } });
    writeJson(otherStore, { zai: { models: [{ ...model, contextWindow: 300_000 }] } });
    utimesSync(store, 1000, 1000);
    utimesSync(otherStore, 1000, 1000);
    const otherOptions = { piAgentDir: otherAgentDir, piInstallDir: release };
    expect(available(options).lookup(model.id).values.contextWindow).toBe(200_000);
    expect(available(otherOptions).lookup(model.id).values.contextWindow).toBe(300_000);
    expect(available(options).lookup(model.id).values.contextWindow).toBe(200_000);
  });

  it("清单未变时也能发现内置文件被删除及恢复", () => {
    const { options, data, manifest } = fixture();
    const manifestMtimeMs = statSync(manifest).mtimeMs;
    const providerPath = join(data, "zai.json");
    expect(available(options).lookup(model.id).values.contextWindow).toBe(1_000_000);
    rmSync(providerPath);
    expect(loadPiCatalog(options)).toEqual({ available: false, reason: expect.stringContaining("zai.json") });
    writeJson(providerPath, { [model.api]: { [`chat:${model.id}`]: { ...model, contextWindow: 300_000 } } });
    expect(statSync(manifest).mtimeMs).toBe(manifestMtimeMs);
    expect(available(options).lookup(model.id).values.contextWindow).toBe(300_000);
  });

  it("修复更新文件后即使 mtime 不变也会重试", () => {
    const { options, store } = fixture();
    writeFileSync(store, "[");
    utimesSync(store, 1000, 1000);
    expect(loadPiCatalog(options)).toEqual({ available: false, reason: expect.stringContaining("models-store.json") });
    writeJson(store, { zai: { models: [{ ...model, contextWindow: 200_000 }] } });
    utimesSync(store, 1000, 1000);
    expect(available(options).lookup(model.id).values.contextWindow).toBe(200_000);
  });

  it.each([null, { id: 42 }, { id: model.id, type: 42 }])("内置 chat 条目格式错误（%j）时指出文件", (row) => {
    const { options, data } = fixture();
    writeJson(join(data, "zai.json"), { [model.api]: { [`chat:${model.id}`]: row } });
    expect(loadPiCatalog(options)).toEqual({ available: false, reason: expect.stringMatching(/zai\.json.*格式无效/) });
  });

  it("更新目录损坏的聊天条目不会静默回退，非聊天条目仍被跳过", () => {
    const { options, store } = fixture();
    const embeddingModel = { id: model.id, type: "embedding" };
    writeJson(store, { zai: { models: [embeddingModel] } });
    expect(available(options).lookup(model.id).values.contextWindow).toBe(1_000_000);
    writeJson(store, { zai: { models: [embeddingModel, { id: model.id }] } });
    utimesSync(store, 1000, 1000);
    expect(loadPiCatalog(options)).toEqual({ available: false, reason: expect.stringMatching(/models-store\.json.*格式无效/) });
  });

  it("已列出的文件缺失或更新文件解析失败时降级", () => {
    const first = fixture();
    rmSync(join(first.data, "zai.json"));
    expect(loadPiCatalog(first.options)).toEqual({ available: false, reason: expect.stringContaining("zai.json") });
    const second = fixture();
    writeFileSync(second.store, "[");
    expect(loadPiCatalog(second.options)).toEqual({ available: false, reason: expect.stringContaining("models-store.json") });
  });
});
