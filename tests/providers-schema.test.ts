import { expect, it } from "vitest";
import {
  CORE_PROVIDER_IDS,
  ModelsFileError,
  normalizeModelsFile,
  serializeModelsFile,
  slugifyProviderName,
  validateProviderConfig,
} from "../src/server/providers/schema.js";

it("未接管文件：只保留建模字段，未知键和内置覆盖进 dropped", () => {
  const parsed = {
    providers: {
      relay: {
        name: "Relay", baseUrl: "http://127.0.0.1:8317/v1", api: "openai-completions",
        compat: { thinkingFormat: "deepseek" },
        models: [{ id: "m1", contextWindow: 1000, inputLimits: { maxRequestBytes: 10 } }],
      },
      anthropic: { baseUrl: "https://proxy.example.com" },
    },
  };
  const result = normalizeModelsFile(parsed, {
    managed: false, isTakeoverReservedId: (id) => id === "anthropic",
  });
  expect(result.providers).toEqual([{
    id: "relay", kind: "custom", name: "Relay", baseUrl: "http://127.0.0.1:8317/v1",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 1000 }],
  }]);
  expect(result.dropped).toEqual(expect.arrayContaining([
    "providers.relay.compat",
    "providers.relay.models[0].inputLimits",
  ]));
  expect(result.overrides).toEqual(["anthropic"]);
});

it("已接管文件：未知键进 advanced，序列化时合并回去", () => {
  const parsed = {
    "$m-pi": { managed: true, version: 1 },
    providers: {
      relay: {
        baseUrl: "http://x/v1", api: "openai-completions",
        compat: { thinkingFormat: "deepseek" },
        models: [{ id: "m1", headers: { "X-A": "1" } }],
      },
    },
  };
  const result = normalizeModelsFile(parsed, { managed: true });
  expect(result.providers[0]?.advanced).toEqual({ compat: { thinkingFormat: "deepseek" } });
  expect(result.providers[0]?.models[0]?.advanced).toEqual({ headers: { "X-A": "1" } });
  expect(JSON.parse(serializeModelsFile(result.providers))).toMatchObject({
    "$m-pi": { managed: true, version: 1 },
    providers: { relay: { compat: { thinkingFormat: "deepseek" },
      models: [{ id: "m1", headers: { "X-A": "1" } }] } },
  });
});

it("顶层或 providers 不是对象时抛 ModelsFileError", () => {
  expect(() => normalizeModelsFile(null, { managed: false }))
    .toThrow(ModelsFileError);
  expect(() => normalizeModelsFile({ providers: [] }, { managed: false }))
    .toThrow(ModelsFileError);
});

it("保留原 $schema；没有时不返回 schema", () => {
  const withSchema = normalizeModelsFile({
    "$schema": "https://example.com/custom.json",
    providers: {},
  }, { managed: false });
  expect(withSchema.schema).toBe("https://example.com/custom.json");
  const without = normalizeModelsFile({ providers: {} }, {
    managed: false,
  });
  expect(without.schema).toBeUndefined();
});

it("标识、URL、价格、思考映射的校验", () => {
  const issues = validateProviderConfig({
    id: "Anthropic", kind: "custom", api: "openai-completions", baseUrl: "ftp://x",
    models: [{ id: "m", input: ["audio" as "text"] }],
  }, { reservedIds: new Set(["anthropic"]), existingIds: new Set() });
  expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining([
    "id", "baseUrl", "models[0].input",
  ]));
});

it("校验：cost 允许缺项但拒绝非法值，advanced 不能覆盖表单键，maxTokens 超限只警告", () => {
  const issues = validateProviderConfig({
    id: "relay",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    advanced: { baseUrl: "http://other", compat: {} },
    models: [{
      id: "m1",
      contextWindow: 1000,
      maxTokens: 2000,
      cost: { input: 1, output: -2, cacheRead: 0 },
      thinkingLevelMap: { turbo: "high" },
      advanced: { input: "text", headers: {} },
    }],
  }, { reservedIds: new Set(), existingIds: new Set() });

  expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining([
    "models[0].cost.output",
    "models[0].thinkingLevelMap.turbo",
    "advanced.baseUrl",
    "models[0].advanced.input",
  ]));
  expect(issues.map((i) => i.path)).not.toContain("models[0].cost.cacheWrite");
  expect(issues.find((i) => i.path === "models[0].maxTokens")?.level).toBe("warning");
});

it("请求价格拒绝未知键，即使同时有有效价格", () => {
  const cost = { inpt: 1 };
  const provider = {
    id: "relay", kind: "custom" as const, api: "openai-completions" as const,
    baseUrl: "http://x/v1", models: [{ id: "m1", cost: cost as { input?: number } }, { id: "m2", cost: { ...cost, input: 0 } }],
  };
  expect(validateProviderConfig(provider, { reservedIds: new Set(), existingIds: new Set() })).toEqual([
    { level: "error", path: "models[0].cost.inpt", message: "未知价格字段" },
    { level: "error", path: "models[1].cost.inpt", message: "未知价格字段" },
  ]);
});

it("空请求价格视为缺省；磁盘价格仍接受四项齐全或部分字段", () => {
  const provider = {
    id: "relay", kind: "custom" as const, api: "openai-completions" as const,
    baseUrl: "http://x/v1", models: [{ id: "empty", cost: {} }, { id: "partial", cost: { input: 0 } }],
  };
  expect(validateProviderConfig(provider, { reservedIds: new Set(), existingIds: new Set() })).toEqual([]);
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  expect(JSON.parse(serializeModelsFile([provider])).providers.relay.models).toEqual([
    { id: "empty" }, { id: "partial", cost },
  ]);
  const disk = { providers: { relay: { ...provider, models: [
    { id: "full", cost }, { id: "partial", cost: { input: 0, extra: 1 } },
  ] } } };
  expect(normalizeModelsFile(disk, { managed: true }).providers[0]?.models).toEqual([
    { id: "full", cost }, { id: "partial", cost: { input: 0 } },
  ]);
});

it("校验：保留/占用标识与自身 currentId 的规则", () => {
  const options = {
    reservedIds: new Set(["anthropic"]),
    existingIds: new Set(["relay"]),
  };
  expect(validateProviderConfig({
    id: "anthropic", kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [],
  }, options).map((i) => i.path)).toContain("id");
  expect(validateProviderConfig({
    id: "relay", kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [],
  }, { ...options, currentId: "relay" }).map((i) => i.path)).not.toContain("id");
  expect(validateProviderConfig({
    id: "relay", kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [],
  }, options).map((i) => i.path)).toContain("id");
});

it("自定义标识 builtin 为目录路由保留，已存在的同名条目可保留", () => {
  const config = {
    id: "builtin", kind: "custom" as const, api: "openai-completions" as const,
    baseUrl: "http://x/v1", models: [{ id: "m1" }],
  };
  const options = { reservedIds: new Set<string>(), existingIds: new Set<string>() };
  expect(validateProviderConfig(config, options)).toEqual([
    { level: "error", path: "id", message: "标识 builtin 保留给内置目录路径 /api/providers/builtin" },
  ]);
  expect(validateProviderConfig(config, {
    ...options, existingIds: new Set(["builtin"]), currentId: "builtin",
  })).toEqual([]);
});

it("slugify 生成小写标识，纯中文为空，最长 64", () => {
  expect(slugifyProviderName("My Relay")).toBe("my-relay");
  expect(slugifyProviderName("我的中转")).toBe("");
  expect(slugifyProviderName("a".repeat(80))).toHaveLength(64);
});

it("核心内置供应商清单包含保守集合", () => {
  expect(CORE_PROVIDER_IDS.has("openai")).toBe(true);
  expect(CORE_PROVIDER_IDS.has("anthropic")).toBe(true);
  expect(CORE_PROVIDER_IDS.has("cerebras")).toBe(true);
  expect(CORE_PROVIDER_IDS.has("relay")).toBe(false);
});

it("部分 cost 缺项保持缺省；非法建模字段进入 dropped", () => {
  const result = normalizeModelsFile({
    providers: {
      relay: {
        baseUrl: "http://x/v1",
        api: "openai-completions",
        models: [{
          id: "m1",
          cost: { input: 1 },
          contextWindow: "big",
          thinkingLevelMap: { turbo: 1 },
        }],
      },
    },
  }, { managed: false });

  expect(result.providers[0]?.models[0]?.cost).toEqual({ input: 1 });
  expect(result.dropped).toEqual(expect.arrayContaining([
    "providers.relay.models[0].contextWindow",
    "providers.relay.models[0].thinkingLevelMap",
  ]));
});

it("部分 cost 里的非法值省略并记录到 dropped", () => {
  const result = normalizeModelsFile({
    providers: {
      relay: {
        baseUrl: "http://x/v1",
        api: "openai-completions",
        models: [{ id: "m1", cost: { input: 1, output: "free" } }],
      },
    },
  }, { managed: false });

  expect(result.providers[0]?.models[0]?.cost).toEqual({ input: 1 });
  expect(result.dropped).toContain("providers.relay.models[0].cost.output");
});

it("保留标识 constructor/prototype 被校验拒绝，序列化不改写原型", () => {
  for (const id of ["constructor", "prototype"]) {
    expect(validateProviderConfig({
      id, kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [],
    }, { reservedIds: new Set(), existingIds: new Set() }).map((i) => i.path))
      .toContain("id");
  }

  const parsed = JSON.parse(serializeModelsFile([{
    id: "constructor", kind: "custom", api: "openai-completions", baseUrl: "http://x/v1", models: [],
  }])) as { providers: Record<string, unknown> };
  expect(Object.hasOwn(parsed.providers, "constructor")).toBe(true);
  expect(Object.keys(parsed.providers)).toEqual(["constructor"]);
});

it("自定义 id opencode 与内置供应商冲突，提示用添加内置供应商", () => {
  const issues = validateProviderConfig({
    id: "opencode", kind: "custom", api: "openai-completions", baseUrl: "https://x/v1", models: [],
  }, { reservedIds: new Set(), existingIds: new Set() });
  expect(issues).toContainEqual({
    level: "error", path: "id", message: "该标识属于 pi 内置供应商，请用「添加内置供应商」",
  });
});
