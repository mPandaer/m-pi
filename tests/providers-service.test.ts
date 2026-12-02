import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "../src/server/http-errors.js";
import { backupsDir, modelsJsonPath, providersStatePath } from "../src/server/providers/paths.js";
import { backupModelsFile, hashText } from "../src/server/providers/models-file.js";
import type { PiCatalogLoad } from "../src/server/providers/pi-catalog.js";
import {
  createProviderService,
  type ProviderProbe,
  type ProviderService,
  type ProviderSessionManager,
} from "../src/server/providers/service.js";
import * as providerState from "../src/server/providers/state.js";
import {
  getFileRecord,
  setFileRecord,
  readStateFile,
  writeStateFileAtomic,
} from "../src/server/providers/state.js";
import type { ProviderConfig, ProviderSources } from "../src/shared/providers.js";

let dir: string;
let file: string;
let config: { piAgentDir: string; dbPath: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m-pi-providers-service-"));
  config = { piAgentDir: join(dir, "agent"), dbPath: join(dir, "state", "m-pi.db") };
  mkdirSync(config.piAgentDir, { recursive: true });
  file = modelsJsonPath(config);
});

function makeService(options: {
  fileText?: string | null;
  probe?: ProviderProbe;
  manager?: ProviderSessionManager;
  builtinCatalog?: () => PiCatalogLoad;
} = {}) {
  if (options.fileText === null) {
    rmSync(file, { force: true });
  } else if (options.fileText !== undefined) {
    writeFileSync(file, options.fileText);
  }
  return createProviderService({
    config,
    manager: options.manager ?? { listSummaries: () => [] },
    probe: options.probe ?? { probeAvailableModels: async () => new Set<string>() },
    ...(options.builtinCatalog === undefined ? {} : { builtinCatalog: options.builtinCatalog }),
    now: () => new Date("2026-11-29T10:00:00.000Z"),
  });
}

async function confirmTakeover(service: ProviderService) {
  const preview = await service.takeover({ dryRun: true });
  return service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
}

const relayProvider = {
  name: "Relay",
  baseUrl: "http://x/v1",
  api: "openai-completions",
  models: [{ id: "m1" }],
};

it("absent → 创建配置；unmanaged → 接管后 managed 且有备份", async () => {
  const service = makeService({ fileText: null });
  let overview = await service.getOverview();
  expect(overview.file.state).toBe("absent");

  await confirmTakeover(service);
  overview = await service.getOverview();
  expect(overview.file.state).toBe("managed");
  expect(overview.backups).toHaveLength(0); // 没有原文件，不备份
  expect(readFileSync(file, "utf8")).toContain("\"$m-pi\"");
});

it("unmanaged 的 dry-run 列出 dropped，真实接管前备份", async () => {
  writeFileSync(file, JSON.stringify({
    providers: { relay: { baseUrl: "http://x/v1", api: "openai-completions", compat: {} } },
  }));
  const service = makeService();
  const preview = await service.takeover({ dryRun: true, revision: null });
  expect(preview.dropped).toContain("providers.relay.compat");
  await service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
  expect((await service.getOverview()).backups[0]?.reason).toBe("takeover");
});

it("外部修改后进入 drift，接管被拒绝", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const before = readFileSync(file, "utf8");
  writeFileSync(file, before.replace("\"providers\"", "\"providers\" "));
  expect((await service.getOverview()).file.state).toBe("drift");
  await expect(service.takeover({ dryRun: false, revision: null }))
    .rejects.toMatchObject({ code: "drift" });
  expect(readFileSync(file, "utf8")).toContain("\"providers\" ");
});

it("非法 JSON 只读报错，不接管", async () => {
  const service = makeService({ fileText: "{oops" });
  const overview = await service.getOverview();
  expect(overview.file.state).toBe("invalid");
  await expect(service.takeover({ dryRun: false, revision: null }))
    .rejects.toMatchObject({ code: "file-invalid" });
});

it("接管保留自定义 $schema，丢弃内置覆盖与未知字段", async () => {
  const service = makeService({
    fileText: JSON.stringify({
      $schema: "https://example.com/custom.json",
      providers: {
        relay: { ...relayProvider, compat: { thinkingFormat: "deepseek" } },
        anthropic: { baseUrl: "http://proxy.example.com" },
      },
    }),
  });

  const preview = await service.takeover({ dryRun: true, revision: null });
  expect(preview.dropped).toContain("providers.relay.compat");
  expect(preview.overrides).toEqual(["anthropic"]);

  await service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
  const written = JSON.parse(readFileSync(file, "utf8")) as {
    $schema: string;
    providers: Record<string, Record<string, unknown>>;
  };
  expect(written.$schema).toBe("https://example.com/custom.json");
  expect(Object.keys(written.providers)).toEqual(["relay"]);
  expect(written.providers.relay?.compat).toBeUndefined();

  const overview = await service.getOverview();
  expect(overview.file.state).toBe("managed");
  expect(overview.providers).toEqual([{
    id: "relay",
    kind: "custom",
    name: "Relay",
    api: "openai-completions",
    baseUrl: "http://x/v1",
    models: [{ id: "m1" }],
  }]);
});

it("已接管时重复 takeover 不备份也不改写", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const before = readFileSync(file, "utf8");

  const preview = await confirmTakeover(service);
  expect(preview.file.state).toBe("managed");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(await service.listBackups()).toEqual([]);
});

it("getProvider 与 getProviderNames 只在已接管时标记名称", async () => {
  const service = makeService({
    fileText: JSON.stringify({
      providers: {
        relay: relayProvider,
        bare: { baseUrl: "http://y/v1", api: "openai-completions", models: [] },
      },
    }),
  });

  expect(await service.getProviderNames()).toEqual(new Map());
  expect(await service.getProvider("relay")).toMatchObject({ id: "relay", name: "Relay" });
  expect(await service.getProvider("missing")).toBeNull();

  await confirmTakeover(service);
  const names = await service.getProviderNames();
  expect([...names]).toEqual([["relay", "Relay"], ["bare", "bare"]]);
});

it("外部供应商来自可用集合；探针失败只保留核心清单并警告", async () => {
  const service = makeService({
    fileText: JSON.stringify({ providers: { relay: relayProvider } }),
    probe: {
      probeAvailableModels: async () => new Set([
        "openai/gpt-4",
        "relay/m1",
        "ext/model-a",
        "ext/model-b",
      ]),
    },
  });
  await confirmTakeover(service);

  const overview = await service.getOverview();
  // 探针会读到同一个 models.json，自定义供应商不能因此被当成内置覆盖丢掉。
  expect(overview.providers.map((provider) => provider.id)).toEqual(["relay"]);
  expect(overview.external).toEqual([
    { id: "ext", modelCount: 2 },
    { id: "openai", modelCount: 1 },
  ]);

  const failing = makeService({
    probe: { probeAvailableModels: async () => { throw new Error("boom"); } },
  });
  const failed = await failing.getOverview();
  expect(failed.warnings?.join("")).toContain("可用模型");
  expect(failed.external).toEqual([]);
});

it("getOverview 从 state 读取 sources，drift 时清空", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);

  const sources: ProviderSources = { relay: { m1: { contextWindow: "models-dev" } } };
  const state = readStateFile(providersStatePath(config));
  const record = getFileRecord(state, file);
  expect(record).toBeDefined();
  record!.sources = sources;
  writeStateFileAtomic(providersStatePath(config), state);
  expect((await service.getOverview()).sources).toEqual(sources);

  const before = readFileSync(file, "utf8");
  writeFileSync(file, before.replace("\"providers\"", "\"providers\" "));
  expect((await service.getOverview()).sources).toEqual({});
});

it("状态文件丢失时 managed 指纹未知，不算 drift", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  rmSync(providersStatePath(config), { force: true });
  expect((await service.getOverview()).file.state).toBe("managed");
});

it("还原前备份当前文件，非法名称与缺失备份被拒绝", async () => {
  const original = JSON.stringify({ providers: { relay: relayProvider } });
  const service = makeService({ fileText: original });
  await confirmTakeover(service);

  const takeoverBackup = (await service.listBackups())
    .find((backup) => backup.reason === "takeover");
  expect(takeoverBackup).toBeDefined();

  const overview = await service.restore(takeoverBackup!.name);
  expect(overview.file.state).toBe("unmanaged");
  expect(readFileSync(file, "utf8")).toBe(original);
  expect((await service.listBackups()).map((backup) => backup.reason))
    .toContain("before-restore");

  await expect(service.restore("../evil.json"))
    .rejects.toMatchObject({ code: "invalid-path" });
  await expect(service.restore("models-20260101-000000-000-takeover.json"))
    .rejects.toMatchObject({ code: "not-found" });
});

const myrelayProvider: ProviderConfig = {
  kind: "custom",
  id: "myrelay",
  name: "My Relay",
  api: "openai-completions",
  baseUrl: "http://relay.local/v1",
  models: [{ id: "m1" }],
};

function mutableProbe(initial: string[] = []): ProviderProbe & { next: Set<string> } {
  const probe = {
    next: new Set<string>(initial),
    probeAvailableModels: async () => probe.next,
  };
  return probe;
}

/** 预置一个已接管的非空文件，用来验证回读失败后还原保存前备份。 */
async function serviceWithBaseProvider(
  probe: ProviderProbe,
  manager?: ProviderSessionManager,
) {
  const service = makeService({
    fileText: JSON.stringify({
      providers: {
        base: {
          name: "Base",
          api: "openai-completions",
          baseUrl: "http://base.local/v1",
          models: [{ id: "m1" }],
        },
      },
    }),
    probe,
    manager,
  });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  return { service, revision };
}

it("保存成功返回新 revision，并回写 sources", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const sources: ProviderSources = { myrelay: { m1: { contextWindow: "provider" } } };
  const result = await service.create(myrelayProvider, revision, sources);
  expect(result.file.state).toBe("managed");
  expect(result.file.revision).not.toBe(revision);
  expect(readFileSync(file, "utf8")).toContain("\"myrelay\"");
  expect((await service.getOverview()).sources).toEqual(sources);
  expect(readFileSync(file, "utf8")).not.toContain("\"sources\"");
});

it("回读失败：字面量 key 自动还原；引用型 key 保留并给警告", async () => {
  const probe = mutableProbe();
  const { service, revision } = await serviceWithBaseProvider(probe);

  const literal = { ...myrelayProvider, apiKey: "sk-test" };
  probe.next = new Set();
  await expect(service.create(literal, revision)).rejects.toMatchObject({ code: "readback-failed" });
  expect(readFileSync(file, "utf8")).not.toContain("\"myrelay\"");
  expect((await service.getOverview()).file.revision).toBe(revision);

  const ref = { ...myrelayProvider, apiKey: "$MY_KEY" };
  const result = await service.create(ref, revision);
  expect(result.warnings.join("")).toContain("凭据");
  expect(readFileSync(file, "utf8")).toContain("$MY_KEY");

  const noKey = { ...myrelayProvider, id: "nokey", apiKey: undefined };
  const nextRevision = (await service.getOverview()).file.revision!;
  const third = await service.create(noKey, nextRevision);
  expect(third.warnings.join("")).toContain("凭据");
});

it("首次保存自定义供应商回读失败：还原接管创建的空文件", async () => {
  const probe = mutableProbe();
  const service = makeService({ fileText: null, probe });
  await confirmTakeover(service);
  const original = readFileSync(file);
  const revision = (await service.getOverview()).file.revision!;

  probe.next = new Set();
  await expect(service.create({ ...myrelayProvider, apiKey: "sk-test" }, revision))
    .rejects.toMatchObject({ code: "readback-failed" });

  expect(readFileSync(file)).toEqual(original);
  expect(await service.listBackups()).toContainEqual(expect.objectContaining({ reason: "save" }));
  expect((await service.getOverview()).file).toMatchObject({ state: "managed", revision });
});

it("探针抛错时按字面量/引用 key 分类，不静默成功", async () => {
  const probe: ProviderProbe = {
    probeAvailableModels: async () => {
      throw new Error("boom");
    },
  };
  const { service, revision } = await serviceWithBaseProvider(probe);

  const referenced = await service.create({ ...myrelayProvider, apiKey: "$MY_KEY" }, revision);
  expect(referenced.warnings.join("")).toContain("凭据");

  const nextRevision = (await service.getOverview()).file.revision!;
  await expect(service.create({ ...myrelayProvider, id: "literal", apiKey: "sk-x" }, nextRevision))
    .rejects.toMatchObject({ code: "readback-failed" });
  expect(readFileSync(file, "utf8")).not.toContain("\"literal\"");
});

it("保存前校验所有供应商，错误返回 validation-failed 与 issues", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  await expect(service.create({ ...myrelayProvider, id: "openai" }, revision))
    .rejects.toMatchObject({ code: "validation-failed", details: expect.any(Array) });
  expect(readFileSync(file, "utf8")).not.toContain("openai");
});

it("拒绝新建或改名为目录路由保留的 builtin 标识，且不写盘", async () => {
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { relay: relayProvider } }),
  });
  const original = readFileSync(file, "utf8");
  const revision = (await service.getOverview()).file.revision!;
  const provider = { ...myrelayProvider, id: "builtin" };
  const error = { code: "validation-failed", message: expect.stringContaining("/api/providers/builtin") };
  await expect(service.create(provider, revision)).rejects.toMatchObject(error);
  await expect(service.update("relay", provider, revision)).rejects.toMatchObject(error);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("已有 builtin 自定义条目仍可读取、接管、编辑或改为其他标识", async () => {
  const service = makeService({ fileText: JSON.stringify({ providers: { builtin: relayProvider } }) });
  expect(await service.getProvider("builtin")).toMatchObject({ id: "builtin", kind: "custom", models: [{ id: "m1" }] });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const edited = await service.update("builtin", { ...myrelayProvider, id: "builtin", name: "Existing" }, revision);
  expect(await service.getProvider("builtin")).toMatchObject({ name: "Existing" });
  await service.update("builtin", myrelayProvider, edited.file.revision!);
  expect(await service.getProvider("builtin")).toBeNull();
  expect(await service.getProvider(myrelayProvider.id)).toMatchObject({ id: myrelayProvider.id });
});

it("update 替换同 id，缺失 404；remove 允许清空 providers", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  let revision = (await service.getOverview()).file.revision!;
  await service.create(myrelayProvider, revision);
  revision = (await service.getOverview()).file.revision!;

  await expect(service.update("missing", myrelayProvider, revision))
    .rejects.toMatchObject({ code: "not-found" });

  const updated = await service.update("myrelay", { ...myrelayProvider, name: "Renamed" }, revision);
  expect(updated.file.state).toBe("managed");
  expect((await service.getProvider("myrelay"))?.name).toBe("Renamed");
  const text = readFileSync(file, "utf8");
  expect(text.match(/"myrelay"/g)).toHaveLength(1);

  revision = updated.file.revision!;
  const removed = await service.remove("myrelay", revision);
  expect(removed.file.state).toBe("managed");
  expect(readFileSync(file, "utf8")).toMatch(/"providers": \{\}/);
  expect(await service.getProvider("myrelay")).toBeNull();
});

it("remove 同时删除该供应商的 sources", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const sources: ProviderSources = { myrelay: { m1: { contextWindow: "provider" } } };
  await service.create(myrelayProvider, revision, sources);
  expect((await service.getOverview()).sources).toEqual(sources);

  const nextRevision = (await service.getOverview()).file.revision!;
  await service.remove("myrelay", nextRevision);
  expect((await service.getOverview()).sources).toEqual({});
});

it("返回受影响的运行中会话", async () => {
  const manager = {
    listSummaries: () => [
      { id: "s1", running: true },
      { id: "s2", running: false },
      { id: "s3", running: true },
    ],
  } as unknown as ProviderSessionManager;
  const service = makeService({ fileText: null, manager });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const result = await service.create(myrelayProvider, revision);
  expect(result.affectedSessions.sort()).toEqual(["s1", "s3"]);
});

it("外部修改后保存返回 409，不覆盖", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const stale = (await service.getOverview()).file.revision!;
  writeFileSync(file, readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" "));
  await expect(service.create(myrelayProvider, stale)).rejects.toMatchObject({ code: "drift" });
  expect(readFileSync(file, "utf8")).toContain("\"providers\" ");
});

it("两个并发保存只有一个成功", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const providerA = { ...myrelayProvider, id: "relaya" };
  const providerB = { ...myrelayProvider, id: "relayb" };
  const [a, b] = await Promise.allSettled([
    service.create(providerA, revision),
    service.create(providerB, revision),
  ]);
  expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
  expect(([a, b].find((x) => x.status === "rejected") as PromiseRejectedResult).reason)
    .toMatchObject({ code: "drift" });
});

it("还原回读失败时用 before-restore 备份回滚", async () => {
  const legacy: ProviderConfig = {
    kind: "custom",
    id: "legacy",
    name: "Legacy",
    api: "openai-completions",
    baseUrl: "http://legacy.local/v1",
    apiKey: "sk-legacy",
    models: [{ id: "m1" }],
  };
  const probe = mutableProbe(["legacy/m1"]);
  const service = makeService({
    fileText: JSON.stringify({ providers: { legacy } }),
    probe,
  });
  await confirmTakeover(service);
  const managedText = readFileSync(file, "utf8");
  const takeoverBackup = (await service.listBackups())
    .find((backup) => backup.reason === "takeover")!;

  probe.next = new Set();
  await expect(service.restore(takeoverBackup.name))
    .rejects.toMatchObject({ code: "readback-failed" });

  expect(readFileSync(file, "utf8")).toBe(managedText);
  expect((await service.getOverview()).file.state).toBe("managed");
  expect((await service.listBackups()).some((backup) => backup.reason === "before-restore"))
    .toBe(true);
});

it("drift 时 overwrite 用完整列表覆盖并留 overwrite-external 备份", async () => {
  const probe = mutableProbe(["relay/m1"]);
  const service = makeService({ fileText: null, probe });
  await confirmTakeover(service);
  const baseRevision = (await service.getOverview()).file.revision!;
  await service.create(
    { ...myrelayProvider, id: "relay", apiKey: "sk-test" },
    baseRevision,
    { relay: { m1: { contextWindow: "provider" } } },
  );

  const external = readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" ");
  writeFileSync(file, external);
  expect((await service.getOverview()).file.state).toBe("drift");
  const driftRevision = (await service.getOverview()).file.revision!;

  probe.next = new Set(["renamed/m1"]);
  const sources: ProviderSources = { renamed: { m1: { contextWindow: "models-dev" } } };
  const result = await service.overwrite(
    [{ ...myrelayProvider, id: "renamed", apiKey: "sk-test" }],
    driftRevision,
    sources,
  );

  expect(result.file.state).toBe("managed");
  expect(result.warnings).toEqual([]);
  expect((await service.listBackups()).some((backup) => backup.reason === "overwrite-external"))
    .toBe(true);
  expect((await service.getProvider("renamed"))?.name).toBe("My Relay");
  expect((await service.getOverview()).sources).toEqual(sources);
  expect(readFileSync(file, "utf8")).not.toContain("\"providers\" ");
});

it("非 drift 状态 overwrite 返回 409 conflict；旧 revision 也拒绝", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  await expect(service.overwrite([myrelayProvider], revision))
    .rejects.toMatchObject({ code: "conflict" });

  await service.create(myrelayProvider, revision);
  const drift = (await service.getOverview()).file.revision!;
  writeFileSync(file, readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" "));
  await expect(service.overwrite([myrelayProvider], drift))
    .rejects.toMatchObject({ code: "conflict" });
});

it("overwrite 回读失败时还原 drift 文件与状态", async () => {
  const probe = mutableProbe(["relay/m1"]);
  const service = makeService({ fileText: null, probe });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  await service.create({ ...myrelayProvider, id: "relay", apiKey: "sk-test" }, revision);

  const external = readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" ");
  writeFileSync(file, external);
  const driftRevision = (await service.getOverview()).file.revision!;
  probe.next = new Set();

  await expect(
    service.overwrite([{ ...myrelayProvider, id: "relay", apiKey: "sk-test" }], driftRevision),
  ).rejects.toMatchObject({ code: "readback-failed" });

  expect(readFileSync(file, "utf8")).toBe(external);
  expect((await service.getOverview()).file.state).toBe("drift");
});

it("update 改标识会迁移供应商与 sources", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  await service.create(myrelayProvider, revision, {
    myrelay: { m1: { contextWindow: "provider" } },
  });
  const nextRevision = (await service.getOverview()).file.revision!;

  const result = await service.update(
    "myrelay",
    { ...myrelayProvider, id: "renamed", name: "Renamed" },
    nextRevision,
  );

  expect(result.file.state).toBe("managed");
  expect(await service.getProvider("myrelay")).toBeNull();
  expect((await service.getProvider("renamed"))?.name).toBe("Renamed");
  expect((await service.getOverview()).sources)
    .toEqual({ renamed: { m1: { contextWindow: "provider" } } });
  expect((await service.listBackups()).some((backup) => backup.reason === "save")).toBe(true);
});

it("update 改标识时请求里的 sources 覆盖迁移后的来源", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  await service.create(myrelayProvider, revision, {
    myrelay: { m1: { contextWindow: "provider" } },
  });
  const nextRevision = (await service.getOverview()).file.revision!;

  await service.update(
    "myrelay",
    { ...myrelayProvider, id: "renamed" },
    nextRevision,
    { renamed: { m1: { contextWindow: "models-dev" } } },
  );

  expect((await service.getOverview()).sources)
    .toEqual({ renamed: { m1: { contextWindow: "models-dev" } } });
});

it("update 改标识冲突或非法返回 validation-failed", async () => {
  const service = makeService({ fileText: null });
  await confirmTakeover(service);
  let revision = (await service.getOverview()).file.revision!;
  await service.create({ ...myrelayProvider, id: "relaya" }, revision);
  revision = (await service.getOverview()).file.revision!;
  await service.create({ ...myrelayProvider, id: "relayb" }, revision);
  revision = (await service.getOverview()).file.revision!;

  await expect(service.update("relaya", { ...myrelayProvider, id: "relayb" }, revision))
    .rejects.toMatchObject({ code: "validation-failed" });
  await expect(service.update("relaya", { ...myrelayProvider, id: "openai" }, revision))
    .rejects.toMatchObject({ code: "validation-failed" });
  await expect(service.update("relaya", { ...myrelayProvider, id: "Bad Id" }, revision))
    .rejects.toMatchObject({ code: "validation-failed" });
});

it("takeover 前校验归一化供应商：dry-run 与真实接管都拒绝且不写盘", async () => {
  const original = JSON.stringify({
    providers: {
      relay: {
        name: "Relay", api: "openai-completions", baseUrl: "ftp://x/v1",
        models: [{ id: "m1" }],
      },
    },
  });
  writeFileSync(file, original);
  const service = makeService();

  await expect(service.takeover({ dryRun: true, revision: null }))
    .rejects.toMatchObject({ code: "validation-failed" });
  await expect(service.takeover({ dryRun: false, revision: null }))
    .rejects.toMatchObject({ code: "validation-failed" });

  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await service.listBackups()).toEqual([]);
  expect((await service.getOverview()).file.state).toBe("unmanaged");
});

it("takeover 回读成功：写盘后保持 managed", async () => {
  const original = JSON.stringify({
    providers: {
      relay: { ...relayProvider, apiKey: "$RELAY_KEY" },
    },
  });
  writeFileSync(file, original);
  const service = makeService({ probe: mutableProbe(["relay/m1"]) });

  const preview = await confirmTakeover(service);
  expect(preview.file.state).toBe("managed");
  expect(readFileSync(file, "utf8")).toContain("\"$m-pi\"");
  expect((await service.getOverview()).file.state).toBe("managed");
});

it("takeover 回读失败（字面量 key）时还原接管前文件", async () => {
  const original = JSON.stringify({
    providers: {
      legacy: {
        name: "Legacy", api: "openai-completions",
        baseUrl: "http://legacy.local/v1", apiKey: "sk-legacy",
        models: [{ id: "m1" }],
      },
    },
  });
  writeFileSync(file, original);
  const service = makeService({ probe: mutableProbe() });

  await expect(confirmTakeover(service))
    .rejects.toMatchObject({
      code: "readback-failed",
      details: { providers: ["legacy"], missing: ["legacy/m1"] },
    });

  expect(readFileSync(file, "utf8")).toBe(original);
  expect((await service.getOverview()).file.state).toBe("unmanaged");
});

it("回读要求完整模型集合：缺一个模型即失败并还原", async () => {
  const probe = mutableProbe(["base/m1", "relay/m1"]);
  const { service, revision } = await serviceWithBaseProvider(probe);

  await expect(service.create({
    ...myrelayProvider,
    id: "relay",
    apiKey: "sk-test",
    models: [{ id: "m1" }, { id: "m2" }],
  }, revision)).rejects.toMatchObject({
    code: "readback-failed",
    details: { providers: ["relay"], missing: ["relay/m2"] },
  });
  expect(readFileSync(file, "utf8")).not.toContain("\"relay\"");

  // 引用型 key：保留文件，但警告里要列出缺失的模型。
  const result = await service.create({
    ...myrelayProvider,
    id: "relay",
    apiKey: "$RELAY_KEY",
    models: [{ id: "m1" }, { id: "m2" }],
  }, revision);
  expect(result.warnings.join("")).toContain("relay/m2");
});

it("create 已存在的 id 返回 409 conflict，不覆盖原配置", async () => {
  const probe = mutableProbe(["base/m1"]);
  const { service, revision } = await serviceWithBaseProvider(probe);

  await expect(service.create({
    id: "base",
    api: "openai-completions",
    baseUrl: "http://changed.local/v1",
    models: [],
  }, revision)).rejects.toMatchObject({ code: "conflict" });

  expect((await service.getProvider("base"))?.baseUrl).toBe("http://base.local/v1");
});

it("overwrite 清除外部修改前的旧 sources", async () => {
  const probe = mutableProbe(["relay/m1"]);
  const service = makeService({ fileText: null, probe });
  await confirmTakeover(service);
  const revision = (await service.getOverview()).file.revision!;
  const provider = { ...myrelayProvider, id: "relay", apiKey: "sk-test" };
  await service.create(provider, revision, {
    relay: { m1: { contextWindow: "provider" } },
  });
  expect((await service.getOverview()).sources).not.toEqual({});

  writeFileSync(file, readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" "));
  const driftRevision = (await service.getOverview()).file.revision!;
  const result = await service.overwrite([provider], driftRevision);
  expect(result.file.state).toBe("managed");
  expect((await service.getOverview()).sources).toEqual({});
});

it("restore 与 save 共用写队列：还原不会插进保存的回读窗口", async () => {
  let blocked = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const inner = mutableProbe(["base/m1"]);
  const probe: ProviderProbe = {
    probeAvailableModels: async () => {
      if (blocked) await gate;
      return inner.next;
    },
  };
  const { service, revision } = await serviceWithBaseProvider(probe);
  const takeoverBackup = (await service.listBackups())
    .find((backup) => backup.reason === "takeover")!;

  blocked = true;
  const savePromise = service.create({ ...myrelayProvider, apiKey: "sk-test" }, revision);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (readFileSync(file, "utf8").includes("myrelay")) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(readFileSync(file, "utf8")).toContain("myrelay");

  let restoreSettled = false;
  const restorePromise = service.restore(takeoverBackup.name)
    .then(() => { restoreSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // restore 还在队列里排队；保存写入的内容没有被提前还原。
  expect(restoreSettled).toBe(false);
  expect(readFileSync(file, "utf8")).toContain("myrelay");

  releaseGate();
  await expect(savePromise).rejects.toMatchObject({ code: "readback-failed" });
  await restorePromise;
  expect(restoreSettled).toBe(true);
});

const opencodeProbe: ProviderProbe = { probeAvailableModels: async () => new Set(["opencode/m1"]) };

function opencodeCatalog(baseUrl = "https://opencode.ai/zen/v1"): PiCatalogLoad {
  return {
    available: true,
    providers: [{ id: "opencode", fromStore: false, models: [{
      id: "m1", api: "openai-responses", baseUrl,
    }] }],
    lookup: () => ({ values: {}, ambiguous: false, ambiguousFields: [] }),
  };
}

it("目录提供 opencode 时，创建只写 apiKey，概览用目录补齐且 models 为空", async () => {
  const service = makeService({ builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe });
  const { file: { revision } } = await confirmTakeover(service);
  await service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!);

  const entry = JSON.parse(readFileSync(file, "utf8")).providers.opencode;
  expect(Object.keys(entry)).toHaveLength(1);
  expect(entry.apiKey).toBe("$K");
  expect((await service.getOverview()).providers).toMatchObject([{
    id: "opencode", kind: "builtin", models: [], api: "openai-responses",
    baseUrl: "https://opencode.ai/zen/v1", name: "OpenCode Zen",
  }]);
});

it("手工预置的 opencode 覆盖只更新 apiKey，写回文件仍带原有 models", async () => {
  const service = makeService({
    fileText: JSON.stringify({
      "$m-pi": { managed: true },
      providers: { opencode: { apiKey: "old", models: [{ id: "m1" }] } },
    }),
    builtinCatalog: () => opencodeCatalog(),
    probe: { probeAvailableModels: async () => new Set(["opencode/m1"]) },
  });
  const { file: { revision } } = await service.getOverview();
  await service.update("opencode", { id: "opencode", kind: "builtin", apiKey: "new" }, revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode)
    .toEqual({ apiKey: "new", models: [{ id: "m1" }] });
});

it("状态文件记录 opencode 为 builtin，外部手改造成 drift 后仍判为 builtin", async () => {
  const service = makeService();
  await confirmTakeover(service);
  const path = providersStatePath(config);
  writeStateFileAtomic(path, { ...readStateFile(path), kinds: { opencode: "builtin" } });
  writeFileSync(file, JSON.stringify({
    "$m-pi": { managed: true },
    providers: { opencode: { apiKey: "external" } },
  }));

  const overview = await service.getOverview();
  expect(overview.file.state).toBe("drift");
  expect(overview.providers).toMatchObject([{ id: "opencode", kind: "builtin" }]);
});

it("目录不可用时内置条目只读，update 与 create 都返回 builtin-catalog-unavailable", async () => {
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "old" } } }),
    builtinCatalog: () => ({ available: false, reason: "未安装" }),
  });
  const path = providersStatePath(config);
  writeStateFileAtomic(path, { ...readStateFile(path), kinds: { opencode: "builtin" } });
  const { file: { revision } } = await service.getOverview();
  const error = new HttpError(409, "builtin-catalog-unavailable", "目录不可用");
  const entry = { id: "opencode", kind: "builtin", apiKey: "new" } as const;
  for (const action of [
    () => service.update("opencode", entry, revision!),
    () => service.create({ ...entry, id: "openai" }, revision!),
  ]) {
    const promise = action();
    await expect(promise).rejects.toBeInstanceOf(HttpError);
    await expect(promise).rejects.toMatchObject({ statusCode: error.statusCode, code: error.code });
  }
});

it("内置更新只改允许的覆盖字段：省略保留、空值清除，额外字段仍用原值", async () => {
  const original = {
    apiKey: "old", name: "代理名称", baseUrl: "https://proxy.example.com/v1",
    api: "anthropic-messages", models: [{ id: "deployment", compat: { foo: 1 } }],
    headers: { "X-Proxy": "1" }, compat: { mode: "original" },
  };
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: original } }),
    builtinCatalog: () => opencodeCatalog(),
    probe: { probeAvailableModels: async () => new Set(["opencode/different-model"]) },
  });
  const { file: { revision } } = await service.getOverview();
  await service.update("opencode", {
    id: "opencode", kind: "builtin", apiKey: "new", baseUrl: "",
  }, revision!);
  const { baseUrl: _baseUrl, ...kept } = original;
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual({ ...kept, apiKey: "new" });
});

it("内置创建拒绝目录字段、不存在的 id 和只支持订阅登录的供应商", async () => {
  const service = makeService({ builtinCatalog: () => {
    const catalog = opencodeCatalog();
    if (catalog.available) catalog.providers.push({ id: "openai-codex", fromStore: false, models: [] });
    return catalog;
  } });
  const { file: { revision } } = await confirmTakeover(service);
  const before = readFileSync(file, "utf8");
  const entry = { id: "opencode", kind: "builtin", apiKey: "$K" } as const;
  for (const extra of [{ api: "openai-completions" }, { models: [] }, { advanced: {} }]) {
    await expect(service.create({ ...entry, ...extra }, revision!))
      .rejects.toMatchObject({ statusCode: 400, code: "validation-failed" });
  }
  await expect(service.create({ ...entry, id: "unknown" }, revision!))
    .rejects.toMatchObject({ statusCode: 409, code: "builtin-unknown-provider" });
  await expect(service.create({ ...entry, id: "openai-codex" }, revision!))
    .rejects.toMatchObject({ statusCode: 422, code: "builtin-unsupported-auth", message: expect.stringContaining("pi auth login openai-codex") });
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(await service.listBackups()).toEqual([]);
});

it("删除内置覆盖先备份；目录缺失或 revision 不符时不删除身份", async () => {
  let catalog = opencodeCatalog();
  const service = makeService({ builtinCatalog: () => catalog, probe: opencodeProbe });
  const { file: { revision } } = await confirmTakeover(service);
  const saved = await service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!);
  const before = readFileSync(file, "utf8");
  const statePath = providersStatePath(config);
  await expect(service.remove("opencode", revision!)).rejects.toMatchObject({ statusCode: 409, code: "drift" });
  catalog = { available: false, reason: "未安装" };
  await expect(service.remove("opencode", saved.file.revision!)).rejects.toMatchObject({ statusCode: 409, code: "builtin-catalog-unavailable" });
  expect(readStateFile(statePath).kinds.opencode).toBe("builtin");
  expect(readFileSync(file, "utf8")).toBe(before);
  catalog = opencodeCatalog();
  await service.remove("opencode", saved.file.revision!);
  expect(readStateFile(statePath).kinds).not.toHaveProperty("opencode");
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({});
  expect(await service.listBackups()).toContainEqual(expect.objectContaining({ reason: "save", size: Buffer.byteLength(before) }));
});

it("接管确认必须匹配同一文件的试运行计划，目录变化时返回新的丢弃清单", async () => {
  const original = JSON.stringify({ providers: { opencode: { apiKey: "$K" } } });
  let catalog = opencodeCatalog();
  const service = makeService({ fileText: original, builtinCatalog: () => catalog });
  const preview = await service.takeover({ dryRun: true });
  expect(preview.overrides).toEqual([]);
  expect(preview.planHash).toEqual(expect.any(String));
  const originalConfirm = { revision: preview.file.revision, planHash: preview.planHash };
  await expect(service.takeover({ revision: originalConfirm.revision })).rejects.toMatchObject({
    statusCode: 409, code: "takeover-preview-changed", details: preview,
  });
  catalog = { available: false, reason: "test" };
  const changed = await service.takeover({ dryRun: true });
  expect(changed.file.revision).toBe(preview.file.revision);
  expect(changed.overrides).toEqual(["opencode"]);
  expect(changed.planHash).not.toBe(preview.planHash);
  await expect(service.takeover(originalConfirm)).rejects.toMatchObject({
    statusCode: 409, code: "takeover-preview-changed", details: changed,
  });
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await service.listBackups()).toEqual([]);
  await service.takeover({ revision: changed.file.revision, planHash: changed.planHash });
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({});
});

it("接管保留已识别内置覆盖，试运行列出丢弃的目录及高级字段", async () => {
  const service = makeService({
    fileText: JSON.stringify({ providers: {
      opencode: { apiKey: "$K", models: [{ id: "m1" }], headers: {} },
      anthropic: { apiKey: "$A" },
    } }),
    builtinCatalog: () => opencodeCatalog(),
    probe: opencodeProbe,
  });
  const preview = await service.takeover({ dryRun: true });
  expect(preview.dropped).toEqual(["providers.opencode.models", "providers.opencode.headers"]);
  expect(preview.overrides).toEqual(["anthropic"]);
  const result = await service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
  expect(result.file.state).toBe("managed");
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({ opencode: { apiKey: "$K" } });
  expect(readStateFile(providersStatePath(config)).kinds).toEqual({ opencode: "builtin" });
});

it("处理 drift 时不把过期的目录默认值写成覆盖，也不允许伪造自定义身份", async () => {
  let catalog = opencodeCatalog();
  const service = makeService({ builtinCatalog: () => catalog, probe: opencodeProbe });
  const { file: { revision } } = await confirmTakeover(service);
  await service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!);
  const raw = { apiKey: "$EXTERNAL", compat: { mode: "external" }, name: "外部命名" };
  const driftText = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: raw } });
  writeFileSync(file, driftText);
  const drift = await service.getOverview();
  expect(drift.file.state).toBe("drift");
  await expect(service.overwrite([{ ...drift.providers[0]!, kind: "custom" }], drift.file.revision!))
    .rejects.toMatchObject({ code: "validation-failed" });
  expect(readFileSync(file, "utf8")).toBe(driftText);
  catalog = opencodeCatalog("https://new.example/v1");
  await service.overwrite([{ id: "opencode", kind: "builtin", name: "用户改名" }], drift.file.revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual({ ...raw, name: "用户改名" });
});

it.each(["literal", "$K", "!key-command"])("内置 Key %s 回读失败时一律回滚文件和身份", async (apiKey) => {
  const service = makeService({ builtinCatalog: () => opencodeCatalog() });
  const { file: { revision } } = await confirmTakeover(service);
  const original = readFileSync(file);
  await expect(service.create({ id: "opencode", kind: "builtin", apiKey }, revision!))
    .rejects.toMatchObject({ statusCode: 422, code: "readback-failed", details: { missing: ["opencode/*"] } });
  expect(readFileSync(file)).toEqual(original);
  expect(readStateFile(providersStatePath(config)).kinds).not.toHaveProperty("opencode");
});

it.each([false, true])("内置回读（通过=%s）期间外部改写时保留外部内容，不留下本次指纹或身份", async (visible) => {
  const changedText = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "externally-edited" } } });
  const service = makeService({
    fileText: '{"$m-pi":{"managed":true},"providers":{}}',
    builtinCatalog: () => opencodeCatalog(),
    probe: { probeAvailableModels: async () => {
      writeFileSync(file, changedText);
      return new Set<string>(visible ? ["opencode/m1"] : []);
    } },
  });
  const statePath = providersStatePath(config);
  const revision = hashText(readFileSync(file));
  await expect(service.create({ id: "opencode", kind: "builtin", apiKey: "literal" }, revision))
    .rejects.toMatchObject({ statusCode: 409, code: "drift" });
  expect(readFileSync(file, "utf8")).toBe(changedText);
  const state = readStateFile(statePath);
  expect.soft(getFileRecord(state, file)).toBeUndefined();
  expect(state.kinds).toEqual({});
});

it.each(["其他身份", "同一身份", "文件记录"])("回读冲突保留其他写入者修改的%s", async (edit) => {
  const changedText = '{"$m-pi":{"managed":true},"providers":{}}\n';
  const statePath = providersStatePath(config);
  const newerRecord = { lastWrittenHash: hashText(changedText), lastWrittenAt: "2026-12-02T00:00:00.000Z" };
  const service = makeService({
    builtinCatalog: () => opencodeCatalog(),
    probe: { probeAvailableModels: async () => {
      writeFileSync(file, changedText);
      const state = readStateFile(statePath);
      if (edit === "文件记录") setFileRecord(state, file, newerRecord);
      if (edit === "同一身份") state.kinds.opencode = "custom";
      state.kinds.other = "custom";
      writeStateFileAtomic(statePath, state);
      return new Set<string>();
    } },
  });
  const { file: { revision } } = await confirmTakeover(service);
  const previousRecord = getFileRecord(readStateFile(statePath), file);
  await expect(service.create({ id: "opencode", kind: "builtin", apiKey: "literal" }, revision!))
    .rejects.toMatchObject({ statusCode: 409, code: "drift" });
  expect(readFileSync(file, "utf8")).toBe(changedText);
  const state = readStateFile(statePath);
  expect(getFileRecord(state, file)).toEqual(edit === "文件记录" ? newerRecord : previousRecord);
  expect(state.kinds).toEqual({
    other: "custom",
    ...(edit === "文件记录" ? { opencode: "builtin" } : edit === "同一身份" ? { opencode: "custom" } : {}),
  });
});

it("目录不可用时保存自定义供应商不改动已有 builtin 覆盖", async () => {
  const raw = { apiKey: "old", headers: { "X-Proxy": "1" }, models: [{ id: "m1" }] };
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: raw } }),
  });
  const path = providersStatePath(config);
  writeStateFileAtomic(path, { ...readStateFile(path), kinds: { opencode: "builtin" } });
  const { file: { revision } } = await service.getOverview();
  await service.create({ id: "relay", kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [] }, revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual(raw);
  expect(readStateFile(path).kinds).toEqual({ opencode: "builtin", relay: "custom" });
});

it.each(["openai-codex", "unknown-auth"])("只读内置 %s 不能通过直接删除或 drift 覆盖移除", async (id) => {
  const original = JSON.stringify({ "$m-pi": { managed: true }, providers: { [id]: { apiKey: "$K" } } });
  const service = makeService({
    fileText: original,
    builtinCatalog: () => {
      const catalog = opencodeCatalog();
      if (catalog.available) catalog.providers.push({ id, fromStore: false, models: [] });
      return catalog;
    },
  });
  await confirmTakeover(service);
  const statePath = providersStatePath(config);
  // 先保留实际指纹，再制造不改动条目的 drift。
  const state = readStateFile(statePath);
  setFileRecord(state, file, { lastWrittenHash: hashText(original), lastWrittenAt: "2026-12-02T00:00:00Z" });
  writeStateFileAtomic(statePath, state);
  const before = readFileSync(statePath, "utf8");
  const error = { statusCode: 422, code: "builtin-unsupported-auth" };
  await expect(service.remove(id, hashText(original))).rejects.toMatchObject(error);
  expect(readFileSync(file, "utf8")).toBe(original);
  const drift = `${original}\n`;
  writeFileSync(file, drift);
  await expect(service.overwrite([], hashText(drift))).rejects.toMatchObject(error);
  expect(readFileSync(file, "utf8")).toBe(drift);
  expect(readFileSync(statePath, "utf8")).toBe(before);
  expect(await service.listBackups()).toEqual([]);
});

function backupCurrentFile(): string {
  const path = backupModelsFile(file, backupsDir(config), "save", new Date("2026-12-02T00:00:00Z"));
  return path.split("/").at(-1)!;
}

it.each(["删除", "恢复"])("目录不可用时不能通过还原%s内置条目，普通读取不以元数据推断身份", async (action) => {
  const builtin = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$K" } } });
  const empty = JSON.stringify({ "$m-pi": { managed: true }, providers: {} });
  const removing = action === "删除";
  const service = makeService({ fileText: removing ? empty : builtin });
  if (!removing) expect((await service.getProvider("opencode"))?.kind).toBe("custom");
  const backup = backupCurrentFile();
  const current = removing ? builtin : empty;
  writeFileSync(file, current);
  const statePath = providersStatePath(config);
  writeStateFileAtomic(statePath, { ...readStateFile(statePath), kinds: removing ? { opencode: "builtin" } : {} });
  const before = readFileSync(statePath, "utf8");
  await expect(service.restore(backup)).rejects.toMatchObject({ statusCode: 409, code: "builtin-catalog-unavailable" });
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(readFileSync(statePath, "utf8")).toBe(before);
  expect((await service.listBackups()).map(({ name }) => name)).toEqual([backup]);
});

it("目录不可用时接管不得剥离已确认内置的原有字段", async () => {
  const original = JSON.stringify({ providers: { opencode: { apiKey: "$K", headers: { x: "y" } } } });
  const service = makeService({ fileText: original });
  const path = providersStatePath(config);
  writeStateFileAtomic(path, { ...readStateFile(path), kinds: { opencode: "builtin" } });
  const before = readFileSync(path, "utf8");
  for (const dryRun of [true, false]) {
    await expect(service.takeover({ dryRun })).rejects.toMatchObject({ statusCode: 409, code: "builtin-catalog-unavailable" });
  }
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(await service.listBackups()).toEqual([]);
});

it.each(["接管", "还原"])("%s只更新自定义条目时不要求回读未改动的内置条目", async (operation) => {
  const raw = { apiKey: "$K" };
  const fileText = JSON.stringify({ providers: { opencode: raw, relay: relayProvider } });
  const service = makeService({ fileText, builtinCatalog: () => opencodeCatalog() });
  if (operation === "接管") {
    await confirmTakeover(service);
  } else {
    const backup = backupCurrentFile();
    writeFileSync(file, JSON.stringify({ providers: { opencode: raw } }));
    const overview = await service.restore(backup);
    expect(overview.warnings?.join("")).not.toContain("opencode");
  }
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toMatchObject({ opencode: raw, relay: relayProvider });
});

it("清除内置 Base URL 可以省略 Key，显式清空 Key 则提示移除配置", async () => {
  const original = { apiKey: "$K", baseUrl: "https://proxy.example/v1" };
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: original } }),
    builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe,
  });
  const { file: { revision } } = await service.getOverview();
  const saved = await service.update("opencode", { id: "opencode", kind: "builtin", baseUrl: "" }, revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual({ apiKey: "$K" });
  await expect(service.update("opencode", { id: "opencode", kind: "builtin", apiKey: "" }, saved.file.revision!))
    .rejects.toMatchObject({ code: "validation-failed", message: expect.stringContaining("移除配置") });
});

it("回读可见内置模型也不能确认被外部改写的保存", async () => {
  const external = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "external" } } });
  const service = makeService({
    builtinCatalog: () => opencodeCatalog(),
    probe: { probeAvailableModels: async () => {
      writeFileSync(file, external);
      return new Set(["opencode/m1"]);
    } },
  });
  const { file: { revision } } = await confirmTakeover(service);
  await expect(service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!))
    .rejects.toMatchObject({ statusCode: 409, code: "drift" });
  expect(readFileSync(file, "utf8")).toBe(external);
});

it.each([true, false])("目录可用=%s 时，自定义新建撞到已有内置 id 仍提示添加内置供应商", async (available) => {
  const service = makeService({ fileText: JSON.stringify({
    "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$K" } },
  }), builtinCatalog: () => available ? opencodeCatalog() : { available: false, reason: "未安装" } });
  const { file: { revision } } = await service.getOverview();
  await expect(service.create({ ...myrelayProvider, id: "opencode" }, revision!))
    .rejects.toMatchObject({ statusCode: 400, code: "validation-failed", details: expect.arrayContaining([
      { level: "error", path: "id", message: "该标识属于 pi 内置供应商，请用「添加内置供应商」" },
    ]) });
});

it("目录可用时还原如果改动了内置凭据，也必须回读成功，否则原样回滚", async () => {
  const old = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$OLD" } } });
  const current = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$CURRENT" } } });
  const service = makeService({ fileText: old, builtinCatalog: () => opencodeCatalog() });
  const backup = backupCurrentFile();
  writeFileSync(file, current);
  const path = providersStatePath(config);
  writeStateFileAtomic(path, { ...readStateFile(path), kinds: { opencode: "builtin" } });
  await expect(service.restore(backup)).rejects.toMatchObject({
    statusCode: 422, code: "readback-failed", details: { missing: ["opencode/*"] },
  });
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(readStateFile(path).kinds.opencode).toBe("builtin");
});

it("目录不可用时，drift 覆盖只改自定义字段不拦截也不回读未改动的内置", async () => {
  const original = JSON.stringify({ "$m-pi": { managed: true }, providers: {
    opencode: { apiKey: "$K", compat: { retained: true } }, relay: relayProvider,
  } });
  const service = makeService({ fileText: original });
  const path = providersStatePath(config);
  const state = readStateFile(path);
  state.kinds.opencode = "builtin";
  setFileRecord(state, file, { lastWrittenHash: hashText(original), lastWrittenAt: "2026-12-02T00:00:00Z" });
  writeStateFileAtomic(path, state);
  writeFileSync(file, `${original}\n`);
  const drift = await service.getOverview();
  const saved = await service.overwrite(drift.providers.map((provider) =>
    provider.id === "relay" ? { ...provider, name: "更新" } : { id: provider.id, kind: "builtin" }), drift.file.revision!);
  expect(saved.file.state).toBe("managed");
  expect(saved.warnings.join("")).not.toContain("opencode");
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toMatchObject({
    opencode: { apiKey: "$K", compat: { retained: true } }, relay: { name: "更新" },
  });
});

it.each(["保存", "初始接管", "还原"])("%s写入状态失败时回滚配置且保留备份", async (operation) => {
  const original = '{ "providers": {} }\r\n';
  const probe = { probeAvailableModels: vi.fn(async () => new Set(["opencode/m1"])) };
  const service = makeService({ builtinCatalog: () => opencodeCatalog(), probe });
  const { file: { revision } } = await confirmTakeover(service);
  let backup: string | undefined;
  if (operation === "还原") {
    writeFileSync(file, JSON.stringify({ providers: { opencode: { apiKey: "$K" } } }));
    backup = backupCurrentFile();
    writeFileSync(file, original);
  } else if (operation === "初始接管") {
    rmSync(file);
  }
  const before = existsSync(file) ? readFileSync(file) : null;
  const statePath = providersStatePath(config);
  const stateBefore = readFileSync(statePath);
  const writer = vi.spyOn(providerState, "writeStateFileAtomic").mockImplementationOnce(() => {
    expect(readFileSync(file)).not.toEqual(before);
    throw new Error("状态文件 rename 失败");
  });
  probe.probeAvailableModels.mockClear();
  try {
    const write = operation === "初始接管" ? service.takeover()
      : backup !== undefined ? service.restore(backup)
      : service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!);
    await expect(write).rejects.toThrow("状态文件 rename 失败");
    expect(existsSync(file) ? readFileSync(file) : null).toEqual(before);
    expect(readFileSync(statePath)).toEqual(stateBefore);
    expect(probe.probeAvailableModels).not.toHaveBeenCalled();
    if (before !== null) {
      const saved = (await service.listBackups()).find(({ reason }) => reason === (backup ? "before-restore" : "save"));
      expect(saved).toBeDefined();
      expect(readFileSync(join(backupsDir(config), saved!.name))).toEqual(before);
    }
  } finally {
    writer.mockRestore();
  }
});

it("状态文件写入失败时不覆盖已改变的配置，并报告冲突", async () => {
  const service = makeService({ builtinCatalog: () => opencodeCatalog() });
  const { file: { revision } } = await confirmTakeover(service);
  const original = readFileSync(file);
  const external = '{ "providers": {}, "external": true }';
  const writer = vi.spyOn(providerState, "writeStateFileAtomic").mockImplementationOnce(() => {
    writeFileSync(file, external);
    throw new Error("状态文件 rename 失败");
  });
  try {
    await expect(service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!))
      .rejects.toMatchObject({ statusCode: 409, code: "conflict" });
    expect(readFileSync(file, "utf8")).toBe(external);
    const [backup] = await service.listBackups();
    expect(readFileSync(join(backupsDir(config), backup!.name))).toEqual(original);
  } finally {
    writer.mockRestore();
  }
});

it("空请求价格不写盘，也不登记合成价格来源", async () => {
  const service = makeService({ probe: mutableProbe(["relay/m1"]) });
  const { file: { revision } } = await confirmTakeover(service);
  const provider = { ...myrelayProvider, id: "relay", models: [{ id: "m1", cost: {} }] };
  await service.create(provider, revision!);
  expect.soft(JSON.parse(readFileSync(file, "utf8")).providers.relay.models[0]).not.toHaveProperty("cost");
  expect((await service.getOverview()).sources).toEqual({});
});

it("部分价格只在磁盘补零，状态标记合成零，概览和后续编辑仍按缺省处理", async () => {
  const service = makeService({ probe: mutableProbe(["relay/m1", "other/m1"]) });
  const { file: { revision } } = await confirmTakeover(service);
  const relay = { ...myrelayProvider, id: "relay", models: [{ id: "m1", cost: { input: 0, output: 2 } }] };
  const saved = await service.create(relay, revision!, { relay: { m1: { "cost.input": "provider", "cost.output": "pi-catalog" } } });
  const assertCosts = async () => {
    expect(JSON.parse(readFileSync(file, "utf8")).providers.relay.models[0].cost)
      .toEqual({ input: 0, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(await service.getOverview()).toMatchObject({ file: { state: "managed" }, sources: { relay: { m1: {
      "cost.input": "provider", "cost.output": "pi-catalog", "cost.cacheRead": "default", "cost.cacheWrite": "default",
    } } } });
    expect((await service.getProvider("relay"))?.models[0]?.cost).toEqual({ input: 0, output: 2 });
  };
  await assertCosts();
  await service.create({ ...myrelayProvider, id: "other" }, saved.file.revision!);
  await assertCosts();
});

it("还原回读失败后保留原 drift 指纹、身份和来源，不采纳外部改动", async () => {
  const service = makeService({ builtinCatalog: () => opencodeCatalog() });
  const managed = JSON.stringify({ "$m-pi": { managed: true }, providers: { relay: relayProvider } });
  const drift = managed.replace('"m1"', '"m2"');
  const restore = JSON.stringify({ providers: { opencode: { apiKey: "$K" } } });
  writeFileSync(file, restore);
  const backup = backupCurrentFile();
  writeFileSync(file, drift);
  const statePath = providersStatePath(config);
  writeStateFileAtomic(statePath, {
    version: 1,
    kinds: { relay: "custom" },
    files: { [file]: { lastWrittenHash: hashText(managed), lastWrittenAt: "2026-12-01T00:00:00Z", sources: { relay: { m2: { input: "provider" } } } } },
  });
  const stateBefore = readStateFile(statePath);
  await expect(service.restore(backup)).rejects.toMatchObject({ code: "readback-failed" });
  expect(readFileSync(file, "utf8")).toBe(drift);
  expect(readStateFile(statePath)).toEqual(stateBefore);
  const overview = await service.getOverview();
  expect(overview.file.state).toBe("drift");
  expect(overview.sources).toEqual({});
});

it("还原回读通过但生成概览时发生冲突，保留外部字节并恢复原状态", async () => {
  const original = '{"$m-pi":{"managed":true},"providers":{}}';
  const external = `${original}\n`;
  const probe = { probeAvailableModels: vi.fn(async () => new Set(["opencode/m1"])) };
  const service = makeService({
    fileText: '{"$m-pi":{"managed":true},"providers":{"opencode":{"apiKey":"$K"}}}',
    builtinCatalog: () => opencodeCatalog(),
    probe,
  });
  const backup = backupCurrentFile();
  writeFileSync(file, original);
  const statePath = providersStatePath(config);
  writeStateFileAtomic(statePath, {
    version: 1, kinds: {}, files: { [file]: { lastWrittenHash: hashText(original), lastWrittenAt: "2026-12-01T00:00:00.000Z" } },
  });
  const stateBefore = readStateFile(statePath);
  probe.probeAvailableModels.mockResolvedValueOnce(new Set(["opencode/m1"]))
    .mockImplementationOnce(async () => {
      writeFileSync(file, external);
      return new Set(["opencode/m1"]);
    });
  await expect(service.restore(backup)).rejects.toMatchObject({ statusCode: 409, code: "drift" });
  expect(readFileSync(file, "utf8")).toBe(external);
  expect(readStateFile(statePath)).toEqual(stateBefore);
});

it("内置回读失败逐字节恢复已有空文件及其自定义 schema", async () => {
  const original = Buffer.concat([
    Buffer.from('{\r\n  "$schema": "https://example.test/schema.json",\r\n  "$m-pi": {"managed": true},\r\n  "providers": {},\r\n  "extra": "'),
    Buffer.from([0xff]), // UTF-8 解码会替换此字节，回滚必须直接写备份字节。
    Buffer.from('"\r\n}\r\n'),
  ]);
  const service = makeService({ builtinCatalog: () => opencodeCatalog() });
  writeFileSync(file, original);
  const { file: { revision } } = await service.getOverview();
  await expect(service.create({ id: "opencode", kind: "builtin", apiKey: "$K" }, revision!))
    .rejects.toMatchObject({ code: "readback-failed" });
  expect(readFileSync(file)).toEqual(original);
  expect((await service.getOverview()).file.revision).toBe(revision);
});

it.each(["api", "models", "advanced", "headers", "sources"])("内置 POST/PUT 拒绝非白名单字段 %s，即使文件不会变化", async (field) => {
  const original = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$K" } } });
  const service = makeService({ fileText: original });
  const request = { id: "opencode", kind: "builtin", [field]: "not accepted" } as const;
  const error = { code: "validation-failed", details: expect.arrayContaining([expect.objectContaining({ path: field })]) };
  await expect(service.update("opencode", request, hashText(original))).rejects.toMatchObject(error);
  await expect(service.create({ ...request, id: "openai" }, hashText(original))).rejects.toMatchObject(error);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await service.listBackups()).toEqual([]);
});

it("drift 内置覆盖明确区分保留与首次改名或改 URL", async () => {
  const service = makeService({ builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe });
  await confirmTakeover(service);
  const raw = { apiKey: "$K", headers: { x: "y" } };
  const external = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: raw } });
  writeFileSync(file, external);
  const { file: { revision }, providers } = await service.getOverview();
  await expect(service.overwrite(providers, revision!)).rejects.toMatchObject({ code: "validation-failed" });
  const keep = { id: "opencode", kind: "builtin" } as const;
  await service.overwrite([keep], revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual(raw);
  writeFileSync(file, external);
  const patch = { name: "代理", baseUrl: "https://proxy.example/v1" };
  await service.overwrite([{ ...keep, ...patch }], revision!);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual({ ...raw, ...patch });
});

it.each(["baseUrl", "name"] as const)("内置 PUT 拒绝可能丢失首个 %s 覆盖的完整 DTO，窄请求可保存", async (key) => {
  const original = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { apiKey: "$K" } } });
  const service = makeService({ fileText: original, builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe });
  const overview = await service.getOverview();
  const revision = overview.file.revision!;
  const value = key === "baseUrl" ? "https://proxy.example/v1" : "用户命名";
  await expect(service.update("opencode", { ...overview.providers[0]!, [key]: value }, revision))
    .rejects.toMatchObject({ code: "validation-failed", message: expect.stringContaining("仅发送") });
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await service.listBackups()).toEqual([]);
  expect(existsSync(providersStatePath(config))).toBe(false);
  await service.update("opencode", { id: "opencode", kind: "builtin", [key]: value }, revision);
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual({ apiKey: "$K", [key]: value });
});

it.each(["接管", "还原"])("%s允许实际改动的、由环境提供凭据的内置覆盖", async (action) => {
  const next = { baseUrl: "https://restored.example/v1" };
  const service = makeService({
    fileText: JSON.stringify({ providers: { opencode: action === "接管" ? { ...next, headers: {} } : next } }),
    builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe,
  });
  if (action === "接管") {
    await confirmTakeover(service);
  } else {
    const backup = backupCurrentFile();
    writeFileSync(file, JSON.stringify({ providers: { opencode: { baseUrl: "https://current.example/v1" } } }));
    await service.restore(backup);
  }
  expect(JSON.parse(readFileSync(file, "utf8")).providers.opencode).toEqual(next);
});

it.each(["接管空 Key", "还原空 Key", "还原缺失 Key"])("%s不能清除仍存在的内置条目的 Key", async (action) => {
  const takeover = action === "接管空 Key";
  const candidate = JSON.stringify({ providers: { opencode: {
    ...(action !== "还原缺失 Key" ? { apiKey: "" } : {}), baseUrl: "https://proxy.example/v1",
  } } });
  const service = makeService({ fileText: candidate, builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe });
  const current = takeover ? candidate : JSON.stringify({ providers: { opencode: { apiKey: "$K" } } });
  const backup = takeover ? undefined : backupCurrentFile();
  writeFileSync(file, current);
  await expect(backup === undefined ? service.takeover() : service.restore(backup))
    .rejects.toMatchObject({ code: "validation-failed", message: expect.stringContaining("移除配置") });
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(existsSync(providersStatePath(config))).toBe(false);
  expect((await service.listBackups()).map(({ name }) => name)).toEqual(backup === undefined ? [] : [backup]);
});

it("还原失败仅在原文件确实不存在时删除尝试写入的文件", async () => {
  const original = JSON.stringify({ providers: { opencode: { baseUrl: "https://proxy.example/v1" } } });
  const service = makeService({ fileText: original, builtinCatalog: () => opencodeCatalog() });
  const backup = backupCurrentFile();
  rmSync(file);
  await expect(service.restore(backup)).rejects.toMatchObject({
    statusCode: 422, code: "readback-failed", details: { missing: ["opencode/*"] },
  });
  expect(existsSync(file)).toBe(false);
});

it("接管及试运行都拒绝格式无效的内置条目而不改动文件", async () => {
  const original = JSON.stringify({ providers: { opencode: null } });
  const service = makeService({ fileText: original, builtinCatalog: () => opencodeCatalog() });
  for (const dryRun of [true, false]) {
    await expect(service.takeover({ dryRun })).rejects.toMatchObject({
      statusCode: 422, code: "file-invalid", message: expect.stringContaining("opencode"),
    });
  }
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(existsSync(providersStatePath(config))).toBe(false);
  expect(await service.listBackups()).toEqual([]);
});

it.each([[null], [[]]])("还原拒绝备份中的非对象内置条目 %j，不改动文件或状态", async (entry) => {
  const candidate = JSON.stringify({ providers: { opencode: entry } });
  const current = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { baseUrl: "https://proxy.example/v1" } } });
  const service = makeService({ fileText: candidate, builtinCatalog: () => opencodeCatalog() });
  const backup = backupCurrentFile();
  writeFileSync(file, current);
  const path = providersStatePath(config);
  const state = readStateFile(path);
  setFileRecord(state, file, { lastWrittenHash: hashText(current), lastWrittenAt: "2026-12-02T00:00:00Z" });
  writeStateFileAtomic(path, state);
  const before = readFileSync(path);
  await expect(service.restore(backup)).rejects.toMatchObject({
    statusCode: 422, code: "file-invalid", message: expect.stringContaining("opencode"),
  });
  expect(readFileSync(file, "utf8")).toBe(current);
  expect(readFileSync(path)).toEqual(before);
  expect((await service.listBackups()).map(({ name }) => name)).toEqual([backup]);
});

it("还原使用有效备份修复格式无效的内置条目并返回新文件指纹", async () => {
  const candidate = JSON.stringify({ "$m-pi": { managed: true }, providers: { opencode: { baseUrl: "https://proxy.example/v1" } } });
  const service = makeService({ fileText: candidate, builtinCatalog: () => opencodeCatalog(), probe: opencodeProbe });
  const backup = backupCurrentFile();
  writeFileSync(file, JSON.stringify({ providers: { opencode: null } }));
  const overview = await service.restore(backup);
  const restored = readFileSync(file, "utf8");
  expect(restored).toBe(candidate);
  expect(overview.file).toMatchObject({ state: "managed", revision: hashText(restored) });
});

it.each(["目录", "状态"])("自定义创建与%s独有的内置 id 重名时仍提示添加内置供应商", async (source) => {
  const id = "external-builtin";
  const service = makeService({
    fileText: JSON.stringify({ "$m-pi": { managed: true }, providers: { [id]: { apiKey: "$K" } } }),
    builtinCatalog: () => {
      if (source === "状态") return { available: false, reason: "未安装" };
      const catalog = opencodeCatalog();
      if (catalog.available) catalog.providers.push({ id, fromStore: true, models: [] });
      return catalog;
    },
  });
  if (source === "状态") {
    const path = providersStatePath(config);
    writeStateFileAtomic(path, { ...readStateFile(path), kinds: { [id]: "builtin" } });
  }
  const before = readFileSync(file, "utf8");
  await expect(service.create({ ...myrelayProvider, id }, hashText(before))).rejects.toMatchObject({
    statusCode: 400, code: "validation-failed", details: expect.arrayContaining([
      { level: "error", path: "id", message: "该标识属于 pi 内置供应商，请用「添加内置供应商」" },
    ]),
  });
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(await service.listBackups()).toEqual([]);
});

it("目录新增同名 ID 后既有 custom 仍能保存，但不能新建或改名为目录 ID", async () => {
  let catalog = opencodeCatalog();
  const service = makeService({ builtinCatalog: () => catalog });
  const initial = await confirmTakeover(service);
  const existing = await service.create({ ...myrelayProvider, id: "future-builtin" }, initial.file.revision!);
  const other = await service.create({ ...myrelayProvider, id: "other" }, existing.file.revision!);
  catalog = opencodeCatalog();
  if (catalog.available) catalog.providers.push(...["future-builtin", "new-builtin"].map((id) => ({ id, fromStore: true, models: [] })));
  expect((await service.getProvider("future-builtin"))?.kind).toBe("custom");
  const updated = await service.update("other", { ...myrelayProvider, id: "other", name: "更新" }, other.file.revision!);
  const sameId = await service.update("future-builtin", { ...myrelayProvider, id: "future-builtin", name: "仍为自定义" }, updated.file.revision!);
  const bad = { code: "validation-failed", message: expect.stringContaining("内置供应商") };
  await expect(service.create({ ...myrelayProvider, id: "new-builtin" }, sameId.file.revision!)).rejects.toMatchObject(bad);
  await expect(service.update("other", { ...myrelayProvider, id: "new-builtin" }, sameId.file.revision!)).rejects.toMatchObject(bad);
});

it("目录不可用时接管仍按 V1 丢弃仅由旧保留清单识别的条目", async () => {
  const service = makeService({ fileText: JSON.stringify({ providers: { moonshot: null } }) });
  const preview = await service.takeover({ dryRun: true });
  expect(preview.overrides).toEqual(["moonshot"]);
  await service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({});
});

it("目录不可用且无 kinds 时接管整条丢弃 opencode 并保留有效自定义供应商", async () => {
  const service = makeService({ fileText: JSON.stringify({
    providers: { opencode: { apiKey: "$K" }, relay: relayProvider },
  }) });
  expect(existsSync(providersStatePath(config))).toBe(false);
  expect((await service.getOverview()).providers).toContainEqual(expect.objectContaining({
    id: "opencode", kind: "custom",
  }));

  const preview = await service.takeover({ dryRun: true });
  expect(preview.overrides).toEqual(["opencode"]);
  const result = await service.takeover({ revision: preview.file.revision, planHash: preview.planHash });
  expect(result.file.state).toBe("managed");
  expect(result.overrides).toEqual(["opencode"]);
  expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({ relay: relayProvider });
});

it("目录不可用且无 kinds 时接管仍校验未知自定义供应商", async () => {
  const original = JSON.stringify({ providers: { relay: { apiKey: "$K" } } });
  const service = makeService({ fileText: original });
  await expect(service.takeover()).rejects.toMatchObject({
    statusCode: 400, code: "validation-failed", details: expect.arrayContaining([
      expect.objectContaining({ level: "error", path: "baseUrl" }),
    ]),
  });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("还原状态写入失败时按实际字节识别外部替换，不能把无效 UTF-8 字节都当成相同内容", async () => {
  const withByte = (byte: number) => Buffer.concat([
    Buffer.from('{"providers":{},"note":"'), Buffer.from([byte]), Buffer.from('"}'),
  ]);
  const service = makeService();
  writeFileSync(file, withByte(0xff));
  const backup = backupCurrentFile();
  const before = Buffer.from('{"providers":{}}');
  const external = withByte(0xfe);
  writeFileSync(file, before);
  const writer = vi.spyOn(providerState, "writeStateFileAtomic").mockImplementationOnce(() => {
    expect(readFileSync(file)).toEqual(withByte(0xff));
    writeFileSync(file, external);
    throw new Error("状态文件 rename 失败");
  });
  try {
    await expect(service.restore(backup)).rejects.toMatchObject({ statusCode: 409, code: "conflict" });
    expect(readFileSync(file)).toEqual(external);
  } finally {
    writer.mockRestore();
  }
});
