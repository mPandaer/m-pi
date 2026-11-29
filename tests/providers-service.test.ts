import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { modelsJsonPath, providersStatePath } from "../src/server/providers/paths.js";
import {
  createProviderService,
  type ProviderProbe,
  type ProviderSessionManager,
} from "../src/server/providers/service.js";
import {
  getFileRecord,
  readStateFile,
  writeStateFileAtomic,
} from "../src/server/providers/state.js";
import type { ProviderSources } from "../src/shared/providers.js";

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
    now: () => new Date("2026-11-29T10:00:00.000Z"),
  });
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

  await service.takeover({ dryRun: false, revision: null });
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
  await service.takeover({ dryRun: false, revision: null });
  expect((await service.getOverview()).backups[0]?.reason).toBe("takeover");
});

it("外部修改后进入 drift，接管被拒绝", async () => {
  const service = makeService({ fileText: null });
  await service.takeover({ dryRun: false, revision: null });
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

  await service.takeover({ dryRun: false, revision: null });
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
    name: "Relay",
    api: "openai-completions",
    baseUrl: "http://x/v1",
    models: [{ id: "m1" }],
  }]);
});

it("已接管时重复 takeover 不备份也不改写", async () => {
  const service = makeService({ fileText: null });
  await service.takeover({ dryRun: false, revision: null });
  const before = readFileSync(file, "utf8");

  const preview = await service.takeover({ dryRun: false, revision: null });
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

  await service.takeover({ dryRun: false, revision: null });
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
  await service.takeover({ dryRun: false, revision: null });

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
  await service.takeover({ dryRun: false, revision: null });

  const sources: ProviderSources = { relay: { m1: { contextWindow: "catalog" } } };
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
  await service.takeover({ dryRun: false, revision: null });
  rmSync(providersStatePath(config), { force: true });
  expect((await service.getOverview()).file.state).toBe("managed");
});

it("还原前备份当前文件，非法名称与缺失备份被拒绝", async () => {
  const original = JSON.stringify({ providers: { relay: relayProvider } });
  const service = makeService({ fileText: original });
  await service.takeover({ dryRun: false, revision: null });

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
