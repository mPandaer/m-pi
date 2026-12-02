import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HttpError } from "../src/server/http-errors.js";
import {
  testProviderModel,
  type TestProviderModelFn,
} from "../src/server/providers/fetch.js";
import { modelsJsonPath } from "../src/server/providers/paths.js";
import {
  createProviderService,
  type ProviderService,
} from "../src/server/providers/service.js";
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "relay",
    name: "Relay",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8317/v1",
    apiKey: "sk-test-key",
    models: [{ id: "m1" }],
    ...overrides,
  };
}

it("openai-completions 发固定提示并取第一条回复", async () => {
  const fetchMock = vi.fn(async () =>
    json({ choices: [{ message: { content: "你好！" } }] }));
  const result = await testProviderModel(provider(), "m1", { fetchImpl: fetchMock });

  expect(result).toMatchObject({ ok: true, reply: "你好！", model: "m1" });
  expect(typeof result.latencyMs).toBe("number");

  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("http://127.0.0.1:8317/v1/chat/completions");
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("manual");
  expect(headersOf(init).get("authorization")).toBe("Bearer sk-test-key");
  expect(headersOf(init).get("content-type")).toBe("application/json");
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "m1",
    messages: [{ role: "user", content: "请回复你好" }],
    max_tokens: 32,
    stream: false,
  });
});

it("openai-responses 用 /responses、max_output_tokens 并取 output[].content[].text", async () => {
  const fetchMock = vi.fn(async () =>
    json({
      output: [
        { type: "message", content: [{ type: "output_text", text: "你好" }] },
        { type: "message", content: [{ type: "output_text", text: "！" }] },
      ],
    }));
  const result = await testProviderModel(
    provider({ api: "openai-responses" }),
    "resp-1",
    { fetchImpl: fetchMock },
  );

  expect(result).toMatchObject({ ok: true, reply: "你好！", model: "resp-1" });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("http://127.0.0.1:8317/v1/responses");
  expect(headersOf(init).get("authorization")).toBe("Bearer sk-test-key");
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "resp-1",
    input: "请回复你好",
    max_output_tokens: 32,
  });
});

it("azure-openai-responses 用 api-key 头并保留 baseUrl 查询串", async () => {
  const fetchMock = vi.fn(async () =>
    json({ output: [{ content: [{ type: "output_text", text: "ok" }] }] }));
  const result = await testProviderModel(
    provider({
      api: "azure-openai-responses",
      baseUrl: "https://res.openai.azure.com/openai/deployments/dep?api-version=2024-10-21",
      apiKey: "az-key",
    }),
    "az-1",
    { fetchImpl: fetchMock },
  );

  expect(result.ok).toBe(true);
  const [url, init] = fetchMock.mock.calls[0]!;
  const requested = new URL(String(url));
  expect(requested.pathname).toBe("/openai/deployments/dep/responses");
  expect(requested.searchParams.get("api-version")).toBe("2024-10-21");
  const headers = headersOf(init);
  expect(headers.get("api-key")).toBe("az-key");
  expect(headers.get("authorization")).toBeNull();
});

it("anthropic-messages 带 x-api-key 与 anthropic-version，取 content[].text", async () => {
  const fetchMock = vi.fn(async () =>
    json({ content: [{ type: "text", text: "你好！" }] }));
  const result = await testProviderModel(
    provider({ api: "anthropic-messages", apiKey: "sk-ant" }),
    "claude-x",
    { fetchImpl: fetchMock },
  );

  expect(result).toMatchObject({ ok: true, reply: "你好！", model: "claude-x" });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("http://127.0.0.1:8317/v1/messages");
  const headers = headersOf(init);
  expect(headers.get("x-api-key")).toBe("sk-ant");
  expect(headers.get("anthropic-version")).toBe("2023-06-01");
  expect(headers.get("authorization")).toBeNull();
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "claude-x",
    max_tokens: 32,
    messages: [{ role: "user", content: "请回复你好" }],
  });
});

it("google-generative-ai 把 key 放查询串并取 candidates[0].content.parts[].text", async () => {
  const fetchMock = vi.fn(async () =>
    json({
      candidates: [{ content: { parts: [{ text: "你好" }, { text: "！" }] } }],
    }));
  const result = await testProviderModel(
    provider({
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "g-key",
    }),
    "gemini-2.5-pro",
    { fetchImpl: fetchMock },
  );

  expect(result).toMatchObject({ ok: true, reply: "你好！", model: "gemini-2.5-pro" });
  const [url, init] = fetchMock.mock.calls[0]!;
  const requested = new URL(String(url));
  expect(requested.pathname).toBe("/v1beta/models/gemini-2.5-pro:generateContent");
  expect(requested.searchParams.get("key")).toBe("g-key");
  expect(headersOf(init).get("authorization")).toBeNull();
  expect(JSON.parse(String(init?.body))).toEqual({
    contents: [{ parts: [{ text: "请回复你好" }] }],
    generationConfig: { maxOutputTokens: 32 },
  });
});

it("超时返回 ok:false 且错误脱敏（不泄漏 key 与带 key 的 URL）", async () => {
  const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  const result = await testProviderModel(provider(), "m1", {
    fetchImpl: fetchMock,
    timeoutMs: 5,
  });
  expect(result.ok).toBe(false);
  expect(result.error).toBeDefined();
  expect(result.error).not.toContain("sk-");
});

it("默认 30 秒超时", async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    const pending = testProviderModel(provider(), "m1", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("超时");
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("上游 HTTP 错误与环境里的 key 都脱敏", async () => {
  const fetchMock = vi.fn(async () =>
    json(
      {
        error: {
          message:
            "invalid key sk-test-key at https://relay.example/v1/chat/completions?key=sk-test-key",
        },
      },
      401,
    ));
  const result = await testProviderModel(provider(), "m1", { fetchImpl: fetchMock });

  expect(result.ok).toBe(false);
  expect(result.error).toContain("HTTP 401");
  expect(result.error).not.toContain("sk-test-key");
  expect(result.error).toContain("key=***");
});

it("$ENV 凭据从服务环境解析；!command 不执行并提示临时 Key", async () => {
  const fetchMock = vi.fn(async () =>
    json({ choices: [{ message: { content: "hi" } }] }));

  await testProviderModel(provider({ apiKey: "$TEST_KEY" }), "m1", {
    fetchImpl: fetchMock,
    env: { TEST_KEY: "resolved-key" },
  });
  expect(headersOf(fetchMock.mock.calls[0]![1]).get("authorization"))
    .toBe("Bearer resolved-key");

  const commandFetch = vi.fn();
  const result = await testProviderModel(
    provider({ apiKey: "!op read key" }),
    "m1",
    { fetchImpl: commandFetch },
  );
  expect(result.ok).toBe(false);
  expect(result.error).toContain("临时");
  expect(commandFetch).not.toHaveBeenCalled();
});

it("key 跨过截断边界时不泄漏前缀", async () => {
  const key = "sk-straddle-secret";
  const prefix = "上游返回 HTTP 401：";

  // JSON 错误消息里的 key 起点落在 300 字符边界的第 295 位。
  const jsonMessage = `${"a".repeat(295 - prefix.length)}${key}TAIL`;
  const jsonFetch = vi.fn(async () =>
    json({ error: { message: jsonMessage } }, 401));
  const jsonResult = await testProviderModel(
    provider({ apiKey: key }),
    "m1",
    { fetchImpl: jsonFetch },
  );
  expect(jsonResult.ok).toBe(false);
  expect(jsonResult.error).not.toContain("sk-");

  // 非 JSON 原文先按 200 字符截断，key 起点落在第 195 位。
  const plainFetch = vi.fn(async () =>
    new Response(`${"b".repeat(195)}${key}TAIL`, { status: 500 }));
  const plainResult = await testProviderModel(
    provider({ apiKey: key }),
    "m1",
    { fetchImpl: plainFetch },
  );
  expect(plainResult.ok).toBe(false);
  expect(plainResult.error).not.toContain("sk-");
});

it("没有可读取的文本时返回 ok:false", async () => {
  const fetchMock = vi.fn(async () => json({ choices: [] }));
  const result = await testProviderModel(provider(), "m1", { fetchImpl: fetchMock });
  expect(result.ok).toBe(false);
  expect(result.error).toBeDefined();
});

function serviceFixture(): {
  dir: string;
  config: { piAgentDir: string; dbPath: string };
} {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-test-model-"));
  const config = { piAgentDir: join(dir, "agent"), dbPath: join(dir, "state", "m-pi.db") };
  mkdirSync(config.piAgentDir, { recursive: true });
  return { dir, config };
}

function writeProviders(
  config: { piAgentDir: string },
  providers: Record<string, unknown>,
): void {
  writeFileSync(modelsJsonPath(config), JSON.stringify({ providers }));
}

it("service.testModel 读取已保存供应商、校验模型来自其 models", async () => {
  const { config } = serviceFixture();
  writeProviders(config, {
    relay: {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-test-key",
      models: [{ id: "m1" }],
    },
  });
  const calls: Array<{ provider: ProviderConfig; modelId: string }> = [];
  const impl: TestProviderModelFn = async (saved, modelId) => {
    calls.push({ provider: saved, modelId });
    return { ok: true, reply: "你好", latencyMs: 3, model: modelId };
  };
  const service = createProviderService({
    config,
    manager: { listSummaries: () => [] },
    probe: { probeAvailableModels: async () => new Set<string>() },
    testModel: impl,
  });

  const result = await service.testModel("relay", "m1");
  expect(result).toMatchObject({ ok: true, reply: "你好", model: "m1" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.provider).toMatchObject({
    id: "relay",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8317/v1",
    apiKey: "sk-test-key",
  });
  expect(calls[0]?.modelId).toBe("m1");

  await expect(service.testModel("relay", "nope")).rejects.toMatchObject({
    statusCode: 404,
    code: "not-found",
  });
  await expect(service.testModel("missing", "m1")).rejects.toMatchObject({
    statusCode: 404,
    code: "not-found",
  });
});

it("同一供应商同时只跑一个测试", async () => {
  const { config } = serviceFixture();
  writeProviders(config, {
    relay: {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8317/v1",
      models: [{ id: "m1" }],
    },
  });

  let release: (() => void) | undefined;
  const impl: TestProviderModelFn = () =>
    new Promise<TestModelResponse>((resolve) => {
      release = () => resolve({ ok: true, reply: "done", latencyMs: 1, model: "m1" });
    });
  const service = createProviderService({
    config,
    manager: { listSummaries: () => [] },
    probe: { probeAvailableModels: async () => new Set<string>() },
    testModel: impl,
  });

  const first = service.testModel("relay", "m1");
  const second = await service.testModel("relay", "m1");
  expect(second.ok).toBe(false);
  expect(second.error).toContain("正在测试");
  release?.();
  expect((await first).ok).toBe(true);
});

function stubService(overrides: Partial<ProviderService> = {}): ProviderService {
  const file: ProviderFileInfo = { path: "/tmp/models.json", state: "managed", revision: "r" };
  const overview: ProvidersResponse = {
    file,
    providers: [],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  return {
    getOverview: async () => overview,
    getBuiltinCatalog: async () => overview.builtinCatalog,
    getBuiltinDetail: async () => null,
    getProvider: async () => null,
    getProviderNames: async () => new Map<string, string>(),
    takeover: async (): Promise<TakeoverPreview> => ({ file, dropped: [], overrides: [] }),
    listBackups: async (): Promise<BackupInfo[]> => [],
    restore: async () => overview,
    create: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    update: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    overwrite: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    remove: async (): Promise<SaveResult> => ({ file, warnings: [], affectedSessions: [] }),
    testModel: async (_id, modelId) => ({ ok: true, reply: "hi", latencyMs: 1, model: modelId }),
    ...overrides,
  };
}

it("POST /api/providers/:id/test 校验 body 并透传；service 错误保持 not-found", async () => {
  const testModel = vi.fn(async () => ({
    ok: true,
    reply: "你好",
    latencyMs: 2,
    model: "m1",
  }));
  const ctx = makeTestContext({ providerService: stubService({ testModel }) });
  const cookie = await login(ctx.app);
  const headers = { cookie, origin: ORIGIN, host: HOST };

  const ok = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/relay/test",
    headers,
    payload: { modelId: "m1" },
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toMatchObject({ ok: true, reply: "你好" });
  expect(testModel).toHaveBeenCalledWith("relay", "m1");

  testModel.mockClear();
  const missing = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/relay/test",
    headers,
    payload: {},
  });
  expect(missing.statusCode).toBe(400);
  expect(missing.json().error.code).toBe("invalid-body");
  expect(testModel).not.toHaveBeenCalled();

  const unknownProvider = vi.fn(async () => {
    throw new HttpError(404, "not-found", "供应商不存在");
  });
  const ctx2 = makeTestContext({
    providerService: stubService({ testModel: unknownProvider }),
  });
  const cookie2 = await login(ctx2.app);
  const notFound = await ctx2.app.inject({
    method: "POST",
    url: "/api/providers/nope/test",
    headers: { cookie: cookie2, origin: ORIGIN, host: HOST },
    payload: { modelId: "m1" },
  });
  expect(notFound.statusCode).toBe(404);
  expect(notFound.json().error.code).toBe("not-found");

  await ctx.close();
  await ctx2.close();
});
