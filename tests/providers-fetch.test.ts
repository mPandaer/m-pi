import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HttpError } from "../src/server/http-errors.js";
import {
  assertSafeProviderUrl,
  buildModelsUrl,
  fetchModelsFromProvider,
  parseModelRows,
  resolveApiKey,
} from "../src/server/providers/fetch.js";
import {
  createModelsDevCatalog,
  type ModelCatalog,
} from "../src/server/providers/catalog.js";
import type { ProviderService } from "../src/server/providers/service.js";
import type {
  BackupInfo,
  ProviderConfig,
  ProviderFileInfo,
  ProvidersResponse,
  SaveResult,
  TakeoverPreview,
  TestModelResponse,
} from "../src/shared/providers.js";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;
const DAY = 24 * 60 * 60 * 1000;

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

function tempCachePath(): string {
  return join(mkdtempSync(join(tmpdir(), "m-pi-models-dev-")), "models-dev.json");
}

function fakeCatalog(
  hit: Awaited<ReturnType<ModelCatalog["lookup"]>>,
): ModelCatalog {
  return { lookup: async () => hit };
}

const EMPTY_CATALOG: ModelCatalog = { lookup: async () => null };

it("fetch 被拒绝时也清理超时定时器", async () => {
  vi.useFakeTimers();
  try {
    await expect(fetchModelsFromProvider(
      { api: "openai-completions", baseUrl: "http://x/v1" },
      {
        modelsDevCatalog: EMPTY_CATALOG,
        fetchImpl: async () => {
          throw new Error("boom");
        },
      },
    )).rejects.toMatchObject({ code: "upstream-error" });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("openai-completions 带 Bearer 并解析 data[].id", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init });
        return json({ data: [{ id: "m1" }] });
      },
    },
  );

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("http://127.0.0.1:8317/v1/models?client_version=pi");
  expect(headersOf(calls[0]?.init).get("authorization")).toBe("Bearer k");
  expect(calls[0]?.init?.redirect).toBe("manual");
  expect(result.models.map((model) => model.id)).toEqual(["m1"]);
  expect(result.warnings).toEqual([]);
});

it("openai-responses 使用同一 models 端点与 Bearer", async () => {
  let requested = "";
  const result = await fetchModelsFromProvider(
    { api: "openai-responses", baseUrl: "http://x/v1/", apiKey: "k" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input) => {
        requested = String(input);
        return json({ data: [{ id: "resp-1" }] });
      },
    },
  );
  expect(requested).toBe("http://x/v1/models?client_version=pi");
  expect(result.models[0]?.id).toBe("resp-1");
});

it("anthropic 带 x-api-key + anthropic-version，解析 max_input_tokens", async () => {
  let requested = "";
  let init: RequestInit | undefined;
  const result = await fetchModelsFromProvider(
    { api: "anthropic-messages", baseUrl: "http://127.0.0.1:8317/v1", apiKey: "sk-ant" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input, requestInit) => {
        requested = String(input);
        init = requestInit;
        return json({
          data: [{
            id: "claude-x",
            display_name: "Claude X",
            max_input_tokens: 200000,
            max_tokens: 8192,
          }],
        });
      },
    },
  );

  expect(requested).toBe("http://127.0.0.1:8317/v1/models");
  const headers = headersOf(init);
  expect(headers.get("x-api-key")).toBe("sk-ant");
  expect(headers.get("anthropic-version")).toBe("2023-06-01");
  expect(headers.get("authorization")).toBeNull();
  expect(result.models[0]).toMatchObject({
    id: "claude-x",
    name: "Claude X",
    contextWindow: 200000,
    maxTokens: 8192,
    source: "provider",
  });
  expect(result.models[0]?.sources).toMatchObject({
    contextWindow: "provider",
    maxTokens: "provider",
  });
});

it("google-generative-ai 把 key 放查询串并解析 models[]", async () => {
  let requested = new URL("http://unset");
  const result = await fetchModelsFromProvider(
    {
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "g-key",
    },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input) => {
        requested = new URL(String(input));
        return json({
          models: [{
            name: "models/gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            inputTokenLimit: 1048576,
            outputTokenLimit: 65536,
          }],
        });
      },
    },
  );

  expect(requested.pathname).toBe("/v1beta/models");
  expect([...requested.searchParams]).toEqual([["key", "g-key"]]);
  expect(result.models[0]).toMatchObject({
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    contextWindow: 1048576,
    maxTokens: 65536,
    source: "provider",
  });
});

it.each(["anthropic-messages", "google-generative-ai"] as const)(
  "%s 的标准请求移除已有 client_version，保留其它查询参数",
  async (api) => {
    const requests: URL[] = [];
    await fetchModelsFromProvider(
      { api, baseUrl: "https://example.com/v1?api-version=2024-10-21&client_version=other" },
      {
        modelsDevCatalog: EMPTY_CATALOG,
        fetchImpl: async (input) => {
          requests.push(new URL(String(input)));
          return json({ data: [{ id: "m1" }] });
        },
      },
    );
    expect(requests.map((url) => url.href)).toEqual([
      "https://example.com/v1/models?api-version=2024-10-21",
    ]);
  },
);

it("google-generative-ai 的 data[] 不用 name 作为模型 id，即使响应也含 models[]", async () => {
  const result = await fetchModelsFromProvider(
    { api: "google-generative-ai", baseUrl: "https://example.com/v1beta" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async () => json({
        data: [{ name: "Display label" }, { model: "gemini-x", name: "Gemini X" }],
        models: [{ name: "models/gemini-y" }],
      }),
    },
  );
  expect(result.models.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: "gemini-x", name: "Gemini X" },
  ]);
  expect(result.warnings).toEqual([]);
});

it("azure-openai-responses 使用 api-key 头并保留 baseUrl 查询串", async () => {
  let requested = new URL("http://unset");
  let init: RequestInit | undefined;
  const result = await fetchModelsFromProvider(
    {
      api: "azure-openai-responses",
      baseUrl: "https://res.openai.azure.com/openai/deployments/dep?api-version=2024-10-21",
      apiKey: "az-key",
    },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input, requestInit) => {
        requested = new URL(String(input));
        init = requestInit;
        return json({ data: [{ id: "az-1" }] });
      },
    },
  );

  expect(requested.pathname).toBe("/openai/deployments/dep/models");
  expect(requested.searchParams.get("api-version")).toBe("2024-10-21");
  expect(requested.searchParams.get("client_version")).toBe("pi");
  const headers = headersOf(init);
  expect(headers.get("api-key")).toBe("az-key");
  expect(headers.get("authorization")).toBeNull();
  expect(result.models[0]?.id).toBe("az-1");
});

it("没有 key 时两次都不发认证头，两次清单都空则提示没有模型", async () => {
  const seen: Array<string | null> = [];
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://127.0.0.1:8317/v1" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (_input, init) => {
        seen.push(headersOf(init).get("authorization"));
        return json({ data: [] });
      },
    },
  );
  expect(seen).toEqual([null, null]);
  expect(result.models).toEqual([]);
  expect(result.warnings).toContain("供应商没返回模型");
});

it("$VAR / ${VAR} 从服务环境解析；未设置时不发请求并给出警告", async () => {
  const seen: Array<string | null> = [];
  const fetcher = async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(headersOf(init).get("authorization"));
    return json({ data: [{ id: "m1" }] });
  };

  await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1", apiKey: "$TEST_KEY" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl: fetcher, env: { TEST_KEY: "resolved" } },
  );
  await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1", apiKey: "${TEST_KEY}" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl: fetcher, env: { TEST_KEY: "resolved" } },
  );
  expect(seen).toEqual(["Bearer resolved", "Bearer resolved"]);

  const missingFetch = vi.fn(async () => json({ data: [] }));
  const missing = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1", apiKey: "$MISSING_KEY" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl: missingFetch, env: {} },
  );
  expect(missingFetch).not.toHaveBeenCalled();
  expect(missing.models).toEqual([]);
  expect(missing.warnings.join("")).toContain("MISSING_KEY");
});

it("!command 凭据不执行，返回包含「临时」的警告", async () => {
  const fetchMock = vi.fn(async () => json({ data: [] }));
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1", apiKey: "!echo key" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl: fetchMock },
  );
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result.warnings.join("")).toContain("临时");
});

it("resolveApiKey 覆盖字面量、环境变量与命令形式", () => {
  expect(resolveApiKey("literal", {})).toEqual({ value: "literal" });
  expect(resolveApiKey("", {})).toEqual({ value: null });
  expect(resolveApiKey(undefined, {})).toEqual({ value: null });
  expect(resolveApiKey("$A", { A: "x" })).toEqual({ value: "x" });
  expect(resolveApiKey("${A}", { A: "x" })).toEqual({ value: "x" });
  expect(resolveApiKey("$A", {})).toMatchObject({ value: null });
  expect(resolveApiKey("$A", {}).warning).toContain("A");
  expect(resolveApiKey("!op read key", {}).warning).toContain("临时");
});

it("assertSafeProviderUrl 只允许无凭据、无 fragment 的 http(s)", () => {
  expect(() => assertSafeProviderUrl(new URL("http://127.0.0.1:8317/v1"))).not.toThrow();
  expect(() => assertSafeProviderUrl(new URL("https://example.com/v1"))).not.toThrow();
  expect(() => assertSafeProviderUrl(new URL("ftp://example.com/v1"))).toThrow();
  expect(() => assertSafeProviderUrl(new URL("file:///etc/passwd"))).toThrow();
  expect(() => assertSafeProviderUrl(new URL("http://user:pass@example.com/v1"))).toThrow();
  expect(() => assertSafeProviderUrl(new URL("http://example.com/v1#frag"))).toThrow();
});

it("上游错误、重定向和超大响应都映射为 upstream-error", async () => {
  const upstream = async (response: Response): Promise<HttpError> => {
    try {
      await fetchModelsFromProvider(
        { api: "openai-completions", baseUrl: "http://x/v1" },
        { modelsDevCatalog: EMPTY_CATALOG, fetchImpl: async () => response },
      );
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      return error as HttpError;
    }
    throw new Error("预期抛错");
  };

  const failure = await upstream(new Response("nope", { status: 500 }));
  expect(failure.statusCode).toBe(502);
  expect(failure.code).toBe("upstream-error");

  const redirect = await upstream(
    new Response(null, { status: 302, headers: { location: "http://elsewhere/v1/models" } }),
  );
  expect(redirect.statusCode).toBe(502);

  const huge = await upstream(new Response("x".repeat(2 * 1024 * 1024 + 1)));
  expect(huge.statusCode).toBe(502);
  expect(huge.message).not.toContain("http://x");
});

it("目录按 id 全局查找；冲突字段不返回值并标 ambiguous", async () => {
  const cachePath = tempCachePath();
  const catalog = createModelsDevCatalog({
    cachePath,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    fetchImpl: async () => json({
      alpha: {
        models: {
          m1: {
            id: "m1",
            name: "M1",
            reasoning: true,
            modalities: { input: ["text", "image"] },
            limit: { context: 1000, output: 100 },
            cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 0.6 },
          },
        },
      },
      beta: {
        models: {
          m1: { id: "m1", limit: { context: 2000, output: 100 } },
        },
      },
    }),
  });

  const hit = await catalog.lookup("m1");
  expect(hit?.ambiguous).toBe(true);
  // context 冲突 -> 调用方不自动填；output 一致 -> 保留。
  expect(hit?.values.contextWindow).toBeUndefined();
  expect(hit?.values.maxTokens).toBe(100);
  expect(hit?.values.input).toEqual(["text", "image"]);
  expect(hit?.values.reasoning).toBe(true);
  expect(hit?.values.cost).toEqual({
    input: 1,
    output: 2,
    cacheRead: 0.5,
    cacheWrite: 0.6,
  });
});

it("目录字段映射保留实际报告的价格项", async () => {
  const catalog = createModelsDevCatalog({
    cachePath: tempCachePath(),
    fetchImpl: async () => json({
      p: {
        models: {
          "m2": {
            id: "m2",
            limit: { context: 64000, output: 4096 },
            modalities: { input: ["text"] },
            reasoning: false,
            cost: { input: 3, output: 4 },
          },
        },
      },
    }),
  });
  const hit = await catalog.lookup("m2");
  expect(hit).toEqual({
    ambiguous: false,
    ambiguousFields: [],
    values: {
      contextWindow: 64000,
      maxTokens: 4096,
      input: ["text"],
      reasoning: false,
      cost: { input: 3, output: 4 },
    },
  });
  expect(await catalog.lookup("unknown")).toBeNull();
});

it("目录缓存 7 天：新鲜缓存不联网，过期后用旧缓存兜底", async () => {
  const cachePath = tempCachePath();
  let calls = 0;
  let offline = false;
  const fetchImpl = async () => {
    calls += 1;
    if (offline) throw new Error("offline");
    return json({ p: { models: { m1: { id: "m1", limit: { context: 10, output: 5 } } } } });
  };
  const start = Date.parse("2026-01-01T00:00:00.000Z");

  const first = createModelsDevCatalog({
    cachePath,
    fetchImpl,
    now: () => new Date(start),
  });
  expect((await first.lookup("m1"))?.values.contextWindow).toBe(10);
  expect(calls).toBe(1);
  const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt: string };
  expect(cache.fetchedAt).toBe("2026-01-01T00:00:00.000Z");

  const fresh = createModelsDevCatalog({
    cachePath,
    fetchImpl,
    now: () => new Date(start + DAY),
  });
  expect((await fresh.lookup("m1"))?.values.contextWindow).toBe(10);
  expect(calls).toBe(1);

  offline = true;
  const stale = createModelsDevCatalog({
    cachePath,
    fetchImpl,
    now: () => new Date(start + 8 * DAY),
  });
  expect((await stale.lookup("m1"))?.values.contextWindow).toBe(10);
  expect(calls).toBe(2);
});

it("没有缓存且网络失败时目录返回 null", async () => {
  const catalog = createModelsDevCatalog({
    cachePath: tempCachePath(),
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  expect(await catalog.lookup("m1")).toBeNull();
});

it("models.dev 补齐供应商未报字段；供应商自报优先", async () => {
  const fetchImpl = async () => json({ data: [{ id: "m1" }] });
  const catalog = fakeCatalog({
    ambiguous: false,
    ambiguousFields: [],
    values: {
      contextWindow: 64000,
      maxTokens: 4096,
      input: ["text"],
      reasoning: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  });

  const fromCatalog = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1" },
    { modelsDevCatalog: catalog, fetchImpl },
  );
  expect(fromCatalog.models[0]).toMatchObject({
    id: "m1",
    contextWindow: 64000,
    maxTokens: 4096,
    input: ["text"],
    reasoning: true,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    source: "models-dev",
    sources: {
      contextWindow: "models-dev",
      maxTokens: "models-dev",
      input: "models-dev",
      reasoning: "models-dev",
      "cost.input": "models-dev", "cost.output": "models-dev",
      "cost.cacheRead": "models-dev", "cost.cacheWrite": "models-dev",
    },
  });

  const fromDefaults = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl },
  );
  expect(fromDefaults.models[0]).toMatchObject({
    id: "m1",
    contextWindow: 128000,
    maxTokens: 16384,
    source: "default",
    sources: { contextWindow: "default", maxTokens: "default" },
  });
  expect(fromDefaults.models[0]?.input).toBeUndefined();

  const provider = await fetchModelsFromProvider(
    { api: "anthropic-messages", baseUrl: "http://x/v1", apiKey: "k" },
    {
      modelsDevCatalog: catalog,
      fetchImpl: async () => json({
        data: [{ id: "claude", max_input_tokens: 200000, max_tokens: 8192 }],
      }),
    },
  );
  expect(provider.models[0]).toMatchObject({
    id: "claude",
    contextWindow: 200000,
    maxTokens: 8192,
    source: "provider",
    sources: { contextWindow: "provider", maxTokens: "provider", input: "models-dev" },
  });
});

it("两份目录同时注入时逐字段取 pi 目录、models.dev 或默认值", async () => {
  const piCatalog: ModelCatalog = {
    lookup: async (id) => ({
      values: id === "pi" ? { contextWindow: 1_000_000, reasoning: false } : {},
      ambiguous: id === "dev",
      ambiguousFields: id === "dev" ? ["contextWindow"] : [],
    }),
  };
  const modelsDevCatalog: ModelCatalog = {
    lookup: async (id) => ({
      values: id === "default" ? {} : { contextWindow: 272_000, reasoning: true, maxTokens: 4096 },
      ambiguous: false,
      ambiguousFields: [],
    }),
  };
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1" },
    {
      piCatalog,
      modelsDevCatalog,
      fetchImpl: async () => json({ data: [{ id: "pi" }, { id: "dev" }, { id: "default" }] }),
    },
  );
  expect(result.models).toMatchObject([
    {
      id: "pi",
      contextWindow: 1_000_000,
      reasoning: false,
      maxTokens: 4096,
      source: "pi-catalog",
      sources: { contextWindow: "pi-catalog", reasoning: "pi-catalog", maxTokens: "models-dev" },
    },
    {
      id: "dev",
      contextWindow: 272000,
      source: "models-dev",
      sources: { contextWindow: "models-dev" },
    },
    {
      id: "default",
      contextWindow: 128000,
      source: "default",
      sources: { contextWindow: "default" },
    },
  ]);
  expect(result.warnings).toEqual([expect.stringContaining("pi 目录中模型 dev 的字段 contextWindow")]);
});

it.each([
  { id: "model[272k]", context_window: undefined },
  { id: "model[1m]", context_window: 272000 },
])("供应商自报或窗口标签优先于 pi 目录：$id", async (row) => {
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1" },
    {
      piCatalog: fakeCatalog({ values: { contextWindow: 1_000_000 }, ambiguous: false, ambiguousFields: [] }),
      fetchImpl: async () => json({ data: [row] }),
    },
  );
  expect(result.models[0]).toMatchObject({
    id: row.id,
    contextWindow: 272000,
    source: "provider",
    sources: { contextWindow: "provider" },
  });
});

it("目录冲突时只用无冲突字段并给出警告", async () => {
  const catalog = fakeCatalog({
    ambiguous: true,
    ambiguousFields: ["contextWindow"],
    values: { maxTokens: 4096 },
  });
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1" },
    { modelsDevCatalog: catalog, fetchImpl: async () => json({ data: [{ id: "m1" }] }) },
  );
  expect(result.models[0]).toMatchObject({
    id: "m1",
    contextWindow: 128000,
    maxTokens: 4096,
    source: "default",
    sources: { contextWindow: "default", maxTokens: "models-dev" },
  });
  expect(result.warnings.join("")).toContain("m1");
});

it("POST /api/providers/fetch-models 从已保存供应商读连接信息", async () => {
  const file: ProviderFileInfo = { path: "/tmp/models.json", state: "managed", revision: "r" };
  const provider: ProviderConfig = {
    id: "relay",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8317/v1",
    models: [],
  };
  const emptyOverview: ProvidersResponse = {
    file,
    providers: [provider],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  const stub: ProviderService = {
    getOverview: async () => emptyOverview,
    getBuiltinCatalog: async () => emptyOverview.builtinCatalog,
    getBuiltinDetail: async () => null,
    getProvider: async (id) => (id === "relay" ? provider : null),
    getProviderNames: async () => new Map(),
    takeover: async (): Promise<TakeoverPreview> => ({ file, dropped: [], overrides: [] }),
    listBackups: async (): Promise<BackupInfo[]> => [],
    restore: async () => emptyOverview,
    create: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    update: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    overwrite: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    remove: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    testModel: async (_id, modelId): Promise<TestModelResponse> => ({
      ok: true,
      reply: "hi",
      latencyMs: 1,
      model: modelId,
    }),
  };

  const providerCalls: Array<{ url: string; headers: Headers }> = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://models.dev/")) {
        return json({ example: { models: { m1: { limit: { context: 272_000 } } } } });
      }
      providerCalls.push({ url, headers: new Headers(init?.headers) });
      return json({ data: [{ id: "m1" }] });
    },
  );

  const ctx = makeTestContext({ providerService: stub });
  try {
    const cookie = await login(ctx.app);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/providers/fetch-models",
      headers: { cookie, origin: ORIGIN, host: HOST },
      payload: { providerId: "relay" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().models).toMatchObject([
      { id: "m1", contextWindow: 272_000, sources: { contextWindow: "models-dev" } },
    ]);
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]?.url).toBe("http://127.0.0.1:8317/v1/models?client_version=pi");

    const missing = await ctx.app.inject({
      method: "POST",
      url: "/api/providers/fetch-models",
      headers: { cookie, origin: ORIGIN, host: HOST },
      payload: { providerId: "nope" },
    });
    expect(missing.statusCode).toBe(404);
  } finally {
    fetchMock.mockRestore();
    await ctx.close();
  }
});

it("先请求富清单并解析 CLIProxyAPI 的 slug、窗口、输入模态和推理档位", async () => {
  const requested: Array<{ url: URL; method: string | undefined }> = [];
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1?api-version=2024-10-21" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        requested.push({ url, method: init?.method });
        return url.searchParams.get("client_version") === "pi"
          ? json({ models: [{
            slug: "glm-5.3-flash",
            display_name: "GLM 5.3 Flash",
            context_window: 272000,
            max_output_tokens: 16384,
            input_modalities: ["text", "image"],
            supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
          }] })
          : json({ data: [{ id: "glm-5.3-flash" }] });
      },
    },
  );
  expect(requested).toHaveLength(1);
  expect(requested[0]?.method).toBe("GET");
  expect(requested[0]?.url.pathname).toBe("/v1/models");
  expect(requested[0]?.url.searchParams.get("client_version")).toBe("pi");
  expect(requested[0]?.url.searchParams.get("api-version")).toBe("2024-10-21");
  expect(result.models[0]).toMatchObject({
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 272000,
    maxTokens: 16384,
    input: ["text", "image"],
    reasoning: true,
    thinkingLevels: ["low", "high"],
    chat: true,
    sources: { contextWindow: "provider", maxTokens: "provider", input: "provider", reasoning: "provider" },
  });
  expect(result.warnings).toEqual([]);
});

it("buildModelsUrl 的富清单参数只用于 OpenAI 和 Azure", () => {
  const baseUrl = "https://example.com/v1?api-version=2024-10-21";
  expect(buildModelsUrl("azure-openai-responses", baseUrl, null, { clientVersion: true }).search)
    .toBe("?api-version=2024-10-21&client_version=pi");
  expect(buildModelsUrl("openai-responses", baseUrl, null).search).toBe("?api-version=2024-10-21");
  expect(buildModelsUrl("anthropic-messages", baseUrl, "k", { clientVersion: true }).search)
    .toBe("?api-version=2024-10-21");
  expect(buildModelsUrl("google-generative-ai", baseUrl, "k", { clientVersion: true }).search)
    .toBe("?api-version=2024-10-21&key=k");
});

it.each([
  { caseName: "空数组", rich: () => json({ data: [] }), reason: "供应商没返回模型" },
  { caseName: "没有有效模型 id", rich: () => json({ data: [null, { id: 123 }] }), reason: "供应商没返回模型" },
  { caseName: "形状未知", rich: () => json({ data: {} }), reason: "上游响应缺少 data 或 models 数组" },
  { caseName: "不是 JSON", rich: () => new Response("nope"), reason: "上游响应不是合法 JSON" },
  { caseName: "非 2xx", rich: () => json({}, { status: 400 }), reason: "上游返回 HTTP 400" },
])("富清单回退到不带 client_version 的标准清单：$caseName", async ({ rich, reason }) => {
  const requested: string[] = [];
  const result = await fetchModelsFromProvider(
    { api: "openai-completions", baseUrl: "http://x/v1?api-version=2024-10-21&client_version=other" },
    {
      modelsDevCatalog: EMPTY_CATALOG,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        requested.push(url.href);
        return url.searchParams.has("client_version") ? rich() : json({ data: [{ id: "plain" }] });
      },
    },
  );
  expect(requested).toEqual([
    "http://x/v1/models?api-version=2024-10-21&client_version=pi",
    "http://x/v1/models?api-version=2024-10-21",
  ]);
  expect(result.models.map((model) => model.id)).toEqual(["plain"]);
  expect(result.warnings).toEqual([`完整清单不可用（${reason}），已改用标准 /models`]);
});

it.each(["anthropic-messages", "google-generative-ai"] as const)("%s 请求失败时不探测其他协议或重试", async (api) => {
  const fetchImpl = vi.fn(async () => json({}, { status: 400 }));
  await expect(fetchModelsFromProvider({ api, baseUrl: "http://x/v1" }, { fetchImpl }))
    .rejects.toMatchObject({ statusCode: 502 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("标准清单形状未知时返回空列表并说明缺少数组", async () => {
  const fetchImpl = vi.fn(async () => json({ result: [] }));
  const result = await fetchModelsFromProvider(
    { api: "anthropic-messages", baseUrl: "http://x/v1" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl },
  );
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ models: [], warnings: ["上游响应缺少 data 或 models 数组"] });
});

it("parseModelRows 解析 OpenRouter 的窗口、嵌套输入模态和按 token 报的字符串价格", () => {
  expect(parseModelRows({ data: [{
    id: "openrouter/example",
    context_length: 4096,
    top_provider: { max_completion_tokens: 2048 },
    architecture: { input_modalities: ["text", "image"] },
    pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.00000025", input_cache_write: "0.00000075", image: "0.01" },
  }] })).toEqual([{
    id: "openrouter/example",
    contextWindow: 4096,
    maxTokens: 2048,
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.75 },
    chat: true,
  }]);
});

it("拉取模型截断到 2000 个有效模型，再查询目录", async () => {
  const lookup = vi.fn(async () => null);
  const data = Array.from({ length: 2002 }, (_, i) => ({ id: `row-${i}` }));
  const result = await fetchModelsFromProvider({ api: "openai-completions", baseUrl: "http://x/v1" }, {
    fetchImpl: async () => json({ data: [null, data[0], ...data] }),
    piCatalog: { lookup },
  });
  expect(result.models).toHaveLength(2000);
  expect(result.models.at(-1)?.id).toBe("row-1999");
  expect(lookup).toHaveBeenCalledTimes(2000);
  expect(lookup).not.toHaveBeenCalledWith("row-2000");
  expect(result.warnings).toContainEqual(expect.stringMatching(/2000.*截断/));
});

it("仅 request/image 的定价不生成 token 价格", () => {
  expect(parseModelRows({ data: [{ id: "m1", pricing: { request: "0.01", image: "0.02" } }] }))
    .toEqual([{ id: "m1", chat: true }]);
});

it("价格按项合并，只给实际有值的价格标来源；档位也按来源合并", async () => {
  const { models } = await fetchModelsFromProvider({ api: "openai-completions", baseUrl: "http://x/v1" }, {
    fetchImpl: async () => json({ data: [
      { id: "m1", pricing: { input: 0 }, reasoning_levels: ["high", "off", "low"] }, { id: "m2" },
    ] }),
    piCatalog: fakeCatalog({ values: { cost: { input: 99, output: 2 }, thinkingLevels: ["max"] }, ambiguous: false, ambiguousFields: [] }),
    modelsDevCatalog: fakeCatalog({ values: { cost: { cacheRead: 3 } }, ambiguous: false, ambiguousFields: [] }),
  });
  expect(models[0]?.cost).toEqual({ input: 0, output: 2, cacheRead: 3 });
  expect(models[0]?.sources).toMatchObject({
    "cost.input": "provider", "cost.output": "pi-catalog", "cost.cacheRead": "models-dev", thinkingLevelMap: "provider",
  });
  expect(models[0]?.sources).not.toHaveProperty("cost");
  expect(models[0]?.thinkingLevels).toEqual(["low", "high"]);
  expect(models[1]).toMatchObject({ thinkingLevels: ["max"], sources: { thinkingLevelMap: "pi-catalog" } });
});

it("不能写成恒等映射的档位不会挡住可用目录来源", async () => {
  const { models } = await fetchModelsFromProvider({ api: "openai-completions", baseUrl: "http://x/v1" }, {
    fetchImpl: async () => json({ data: [
      { id: "m1", reasoning_levels: ["ultra"] },
      { id: "m2", reasoning_levels: ["off"] },
      { id: "m3", supported_reasoning_levels: [{ effort: "ultra" }], reasoning_levels: ["high"] },
    ] }),
    piCatalog: { lookup: async (id) => ({
      values: { thinkingLevels: id === "m1" ? ["low"] : ["ultra", "off"] }, ambiguous: false, ambiguousFields: [],
    }) },
    modelsDevCatalog: fakeCatalog({ values: { thinkingLevels: ["medium"] }, ambiguous: false, ambiguousFields: [] }),
  });
  expect(models[0]).toMatchObject({ thinkingLevels: ["low"], sources: { thinkingLevelMap: "pi-catalog" } });
  expect(models[1]).toMatchObject({ thinkingLevels: ["medium"], sources: { thinkingLevelMap: "models-dev" } });
  expect(models[2]).toMatchObject({ thinkingLevels: ["high"], sources: { thinkingLevelMap: "provider" } });
});

it("parseModelRows 保留 CLIProxyAPI 已按百万 token 报的价格", () => {
  expect(parseModelRows({ models: [{
    model: "relay-model",
    pricing: { input: "1.25", output: 4, cache_read: "0.125", cache_write: 0.5 },
  }] })[0]?.cost).toEqual({ input: 1.25, output: 4, cacheRead: 0.125, cacheWrite: 0.5 });
});

it("parseModelRows 标记 embedding、重排及只输出非文本的条目为非聊天", () => {
  expect(parseModelRows({ data: [
    { id: "text-embedding-3-large", type: "embedding" },
    { id: "reranker", type: "model", kind: "rerank" },
    { id: "image-only", output_modalities: ["image"] },
    { id: "multimodal", output_modalities: ["image", "text"] },
  ] })).toEqual([
    { id: "text-embedding-3-large", chat: false },
    { id: "reranker", chat: false },
    { id: "image-only", chat: false },
    { id: "multimodal", chat: true },
  ]);
});

it("parseModelRows 跳过损坏的字段并使用可识别的别名", () => {
  expect(parseModelRows({ models: [
    null,
    { name: "不是通用模型 id" },
    {
      id: "m1", slug: "次选 id", display_name: "", displayName: "模型一",
      context_window: -2, max_context_window: 16000,
      max_output_tokens: 0.5, max_completion_tokens: 1024,
      input_modalities: ["audio"], modalities: { input: "image" },
      reasoning: "invalid", capabilities: { reasoning: false }, supports_reasoning: true,
      reasoning_levels: ["low", "unknown", "low", "max"],
      pricing: { prompt: "Infinity", completion: "" },
      cost: { output: 3, cacheRead: -1 },
    },
    { id: "m1", name: "重复" },
    { id: "m2", name: "m2" },
  ] })).toEqual([
    {
      id: "m1", name: "模型一", contextWindow: 16000, maxTokens: 1024,
      input: ["image"], reasoning: false, thinkingLevels: ["low", "max"],
      cost: { output: 3 }, chat: true,
    },
    { id: "m2", chat: true },
  ]);
});

it("富清单和标准清单都返回 404 时仍抛出 HttpError 502", async () => {
  const fetchImpl = vi.fn(async () => json({}, { status: 404 }));
  const result = fetchModelsFromProvider(
    { api: "openai-responses", baseUrl: "http://x/v1" },
    { modelsDevCatalog: EMPTY_CATALOG, fetchImpl },
  );
  await expect(result).rejects.toBeInstanceOf(HttpError);
  await expect(result).rejects.toMatchObject({
    statusCode: 502, code: "upstream-error", message: "上游返回 HTTP 404",
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
