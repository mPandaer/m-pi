import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HttpError } from "../src/server/http-errors.js";
import type { PiCatalogLoad } from "../src/server/providers/pi-catalog.js";
import * as providerProbes from "../src/server/providers/probe.js";
import * as providerServices from "../src/server/providers/service.js";
import type { ProviderService } from "../src/server/providers/service.js";
import type {
  BackupInfo,
  ProviderConfig,
  ProviderFileInfo,
  ProvidersResponse,
  SaveResult,
  TakeoverPreview,
  ValidationIssue,
} from "../src/shared/providers.js";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

const absentFile: ProviderFileInfo = { path: "/tmp/models.json", state: "absent", revision: null };
const emptyOverview: ProvidersResponse = {
  file: absentFile,
  providers: [],
  external: [],
  backups: [],
  sources: {},
  builtinCatalog: { available: false, reason: "test" },
};
const preview: TakeoverPreview = { file: absentFile, dropped: [], overrides: [] };
const saveResult: SaveResult = { file: absentFile, warnings: [], affectedSessions: [] };
const relay: ProviderConfig = {
  id: "relay",
  name: "Relay",
  api: "openai-completions",
  baseUrl: "http://x/v1",
  models: [{ id: "m1" }],
};
const backup: BackupInfo = {
  name: "models-20261129-100000-000-save.json",
  createdAt: "2026-11-29T10:00:00.000Z",
  reason: "save",
  size: 100,
  modelCount: 1,
};

function stubService(overrides: Partial<ProviderService> = {}): ProviderService {
  return {
    getOverview: async () => emptyOverview,
    getBuiltinCatalog: async () => emptyOverview.builtinCatalog,
    getBuiltinDetail: async () => null,
    getProvider: async () => null,
    getProviderNames: async () => new Map<string, string>(),
    takeover: async () => preview,
    listBackups: async () => [],
    restore: async () => emptyOverview,
    create: async () => saveResult,
    update: async () => saveResult,
    overwrite: async () => saveResult,
    remove: async () => saveResult,
    testModel: async (_id, modelId) => ({ ok: true, reply: "hi", latencyMs: 1, model: modelId }),
    ...overrides,
  };
}

it("未登录 401；登录后可读列表", async () => {
  const ctx = makeTestContext({ providerService: stubService() });
  const res = await ctx.app.inject({ method: "GET", url: "/api/providers" });
  expect(res.statusCode).toBe(401);
  expect(res.json().error.code).toBe("unauthorized");

  const cookie = await login(ctx.app);
  const ok = await ctx.app.inject({ method: "GET", url: "/api/providers", headers: { cookie } });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toMatchObject({ file: { state: "absent" }, providers: [] });
  await ctx.close();
});

it("写路由要求 Origin，service 的 drift 错误透传为 409", async () => {
  const ctx = makeTestContext({
    providerService: stubService({
      takeover: async () => {
        throw new HttpError(409, "drift", "文件已被外部修改，请先处理");
      },
    }),
  });
  const cookie = await login(ctx.app);

  const noOrigin = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/takeover",
    headers: { cookie },
    payload: { dryRun: false },
  });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().error.code).toBe("origin-required");

  const drift = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/takeover",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { dryRun: false },
  });
  expect(drift.statusCode).toBe(409);
  expect(drift.json()).toEqual({
    error: { code: "drift", message: "文件已被外部修改，请先处理" },
  });
  await ctx.close();
});

it("PUT 写路由要求 Origin，带 Origin 才更新", async () => {
  const update = vi.fn(async () => saveResult);
  const ctx = makeTestContext({ providerService: stubService({ update }) });
  const cookie = await login(ctx.app);
  const payload = { provider: relay, revision: "sha256:r1" };

  const noOrigin = await ctx.app.inject({
    method: "PUT",
    url: "/api/providers/relay",
    headers: { cookie },
    payload,
  });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().error.code).toBe("origin-required");
  expect(update).not.toHaveBeenCalled();

  const ok = await ctx.app.inject({
    method: "PUT",
    url: "/api/providers/relay",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload,
  });
  expect(ok.statusCode).toBe(200);
  expect(update).toHaveBeenCalledWith("relay", relay, "sha256:r1", undefined);
  await ctx.close();
});

it("takeover 透传 dryRun、revision 和试运行 planHash", async () => {
  const takeover = vi.fn(async () => preview);
  const ctx = makeTestContext({ providerService: stubService({ takeover }) });
  const cookie = await login(ctx.app);

  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/takeover",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { dryRun: true, revision: "sha256:r1" },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual(preview);
  expect(takeover).toHaveBeenCalledWith({ dryRun: true, revision: "sha256:r1" });

  const confirm = await ctx.app.inject({
    method: "POST", url: "/api/providers/takeover", headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { dryRun: false, revision: "sha256:r1", planHash: "sha256:plan" },
  });
  expect(confirm.statusCode).toBe(200);
  expect(takeover).toHaveBeenLastCalledWith({ dryRun: false, revision: "sha256:r1", planHash: "sha256:plan" });

  const bad = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/takeover",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { dryRun: "yes" },
  });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error.code).toBe("invalid-body");
  await ctx.close();
});

it("GET /api/providers/:id 返回详情，未知 id 返回 404", async () => {
  const ctx = makeTestContext({
    providerService: stubService({
      getProvider: async (id) => (id === "relay" ? relay : null),
    }),
  });
  const cookie = await login(ctx.app);

  const found = await ctx.app.inject({
    method: "GET",
    url: "/api/providers/relay",
    headers: { cookie },
  });
  expect(found.statusCode).toBe(200);
  expect(found.json()).toEqual(relay);

  const missing = await ctx.app.inject({
    method: "GET",
    url: "/api/providers/nope",
    headers: { cookie },
  });
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe("not-found");
  await ctx.close();
});

it("validation-failed 的 details 随错误返回", async () => {
  const issues: ValidationIssue[] = [
    { level: "error", path: "baseUrl", message: "Base URL 不是合法的 URL" },
  ];
  const ctx = makeTestContext({
    providerService: stubService({
      create: async () => {
        throw new HttpError(400, "validation-failed", "baseUrl: Base URL 不是合法的 URL", issues);
      },
    }),
  });
  const cookie = await login(ctx.app);

  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/providers",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { provider: relay, revision: "sha256:r1" },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({
    error: {
      code: "validation-failed",
      message: "baseUrl: Base URL 不是合法的 URL",
      details: issues,
    },
  });
  await ctx.close();
});

it("GET /api/providers/backups 不会被 :id 路由遮蔽", async () => {
  const getProvider = vi.fn(async () => null);
  const listBackups = vi.fn(async () => [backup]);
  const ctx = makeTestContext({
    providerService: stubService({ getProvider, listBackups }),
  });
  const cookie = await login(ctx.app);

  const res = await ctx.app.inject({
    method: "GET",
    url: "/api/providers/backups",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual([backup]);
  expect(listBackups).toHaveBeenCalledTimes(1);
  expect(getProvider).not.toHaveBeenCalled();
  await ctx.close();
});

it("restore 从 body 取 name 并校验为 basename", async () => {
  const restore = vi.fn(async () => emptyOverview);
  const ctx = makeTestContext({ providerService: stubService({ restore }) });
  const cookie = await login(ctx.app);
  const headers = { cookie, origin: ORIGIN, host: HOST };

  const ok = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/backups/ignored.json/restore",
    headers,
    payload: { name: backup.name },
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual(emptyOverview);
  expect(restore).toHaveBeenCalledWith(backup.name);

  restore.mockClear();
  for (const name of ["../evil.json", "nested/file.json", "..", ""]) {
    const bad = await ctx.app.inject({
      method: "POST",
      url: "/api/providers/backups/x/restore",
      headers,
      payload: { name },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid-path");
  }
  const notString = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/backups/x/restore",
    headers,
    payload: { name: 42 },
  });
  expect(notString.statusCode).toBe(400);
  expect(notString.json().error.code).toBe("invalid-body");
  expect(restore).not.toHaveBeenCalled();
  await ctx.close();
});

it("create/update/delete 校验 body 并透传参数", async () => {
  const create = vi.fn(async () => saveResult);
  const update = vi.fn(async () => saveResult);
  const remove = vi.fn(async () => saveResult);
  const ctx = makeTestContext({
    providerService: stubService({ create, update, remove }),
  });
  const cookie = await login(ctx.app);
  const headers = { cookie, origin: ORIGIN, host: HOST };
  const sources = { relay: { m1: { cost: "manual" as const } } };

  const created = await ctx.app.inject({
    method: "POST",
    url: "/api/providers",
    headers,
    payload: { provider: relay, revision: "sha256:r1", sources },
  });
  expect(created.statusCode).toBe(200);
  expect(created.json()).toEqual(saveResult);
  expect(create).toHaveBeenCalledWith(relay, "sha256:r1", sources);

  const updated = await ctx.app.inject({
    method: "PUT",
    url: "/api/providers/relay",
    headers,
    payload: { provider: relay, revision: "sha256:r2" },
  });
  expect(updated.statusCode).toBe(200);
  expect(update).toHaveBeenCalledWith("relay", relay, "sha256:r2", undefined);

  const deleted = await ctx.app.inject({
    method: "DELETE",
    url: "/api/providers/relay",
    headers,
    payload: { revision: "sha256:r3" },
  });
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json()).toEqual(saveResult);
  expect(remove).toHaveBeenCalledWith("relay", "sha256:r3");

  const bads = [
    { method: "POST", url: "/api/providers", payload: {} },
    { method: "POST", url: "/api/providers", payload: { provider: relay, revision: 42 } },
    { method: "POST", url: "/api/providers", payload: { provider: [], revision: "r" } },
    { method: "PUT", url: "/api/providers/relay", payload: { provider: relay } },
    { method: "DELETE", url: "/api/providers/relay", payload: {} },
    { method: "PUT", url: "/api/providers/relay", payload: { provider: relay, revision: "r", sources: [] } },
  ] as const;
  for (const bad of bads) {
    const res = await ctx.app.inject({ ...bad, headers });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid-body");
  }
  await ctx.close();
});

it("POST /api/providers/overwrite 要求 Origin 并透传完整列表", async () => {
  const overwrite = vi.fn(async () => saveResult);
  const ctx = makeTestContext({ providerService: stubService({ overwrite }) });
  const cookie = await login(ctx.app);
  const sources = { relay: { m1: { contextWindow: "models-dev" as const } } };
  const payload = { providers: [relay], revision: "sha256:r1", sources };

  const noOrigin = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/overwrite",
    headers: { cookie },
    payload,
  });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().error.code).toBe("origin-required");
  expect(overwrite).not.toHaveBeenCalled();

  const ok = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/overwrite",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload,
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual(saveResult);
  expect(overwrite).toHaveBeenCalledWith([relay], "sha256:r1", sources);

  const bad = await ctx.app.inject({
    method: "POST",
    url: "/api/providers/overwrite",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { providers: relay, revision: "sha256:r1" },
  });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error.code).toBe("invalid-body");
  await ctx.close();
});

it("默认装配真实 provider 服务：备份端点为 200 空列表", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({
    method: "GET",
    url: "/api/providers/backups",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual([]);
  await ctx.close();
});

const piCatalog: PiCatalogLoad = {
  available: true,
  generatedAt: "2026-12-01T00:00:00.000Z",
  storeCheckedAt: "2026-12-02T00:00:00.000Z",
  providers: [
    {
      id: "opencode",
      fromStore: false,
      models: [{
        id: "test-model",
        name: "Test Model",
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
        contextWindow: 128_000,
        maxTokens: 4096,
        input: ["text", "image"],
        reasoning: true,
        thinkingLevels: ["high"],
        thinkingLevelMap: { high: "xhigh" },
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      }],
    },
    { id: "opencode-go", fromStore: true, models: [{ id: "other-model", api: "openai-completions" }] },
  ],
  lookup: () => ({ values: {}, ambiguous: false, ambiguousFields: [] }),
};

function makeBuiltinContext(
  builtinCatalog: () => PiCatalogLoad = () => piCatalog,
  providers: Record<string, unknown> = { opencode: { apiKey: "$OPENCODE_API_KEY" } },
) {
  const createService = providerServices.createProviderService;
  const serviceFactory = vi.spyOn(providerServices, "createProviderService").mockImplementation((options) =>
    createService({
      ...options,
      builtinCatalog,
      // 探针可见性按供应商判断，不要求模型 id 与目录相同。
      probe: { probeAvailableModels: async () => new Set(["opencode-go/probe/model", "opencode/"]) },
    }),
  );
  onTestFinished(() => serviceFactory.mockRestore());
  const ctx = makeTestContext();
  onTestFinished(() => ctx.close());
  mkdirSync(ctx.config.piAgentDir, { recursive: true });
  writeFileSync(join(ctx.config.piAgentDir, "models.json"), JSON.stringify({ providers }));
  return ctx;
}

it("旧 builtin 自定义条目仅由概览读取，同名 GET 仍返回内置目录摘要", async () => {
  const ctx = makeBuiltinContext(undefined, {
    opencode: { apiKey: "$OPENCODE_API_KEY" },
    builtin: { api: "openai-completions", baseUrl: "http://x/v1", models: [{ id: "legacy-model" }] },
  });
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ url: "/api/providers", headers: { cookie } });
  expect(res.statusCode).toBe(200);
  const { builtinCatalog, providers } = res.json<ProvidersResponse>();
  expect(providers.find(({ id }) => id === "builtin")).toMatchObject({
    kind: "custom", models: [{ id: "legacy-model" }],
  });
  expect(builtinCatalog).toMatchObject({
    available: true,
    generatedAt: "2026-12-01T00:00:00.000Z",
    storeCheckedAt: "2026-12-02T00:00:00.000Z",
    providers: [{ id: "opencode", modelCount: 1 }, { id: "opencode-go", modelCount: 1 }],
  });
  expect(JSON.stringify(builtinCatalog)).not.toContain('"models":');
  const summary = await ctx.app.inject({ url: "/api/providers/builtin", headers: { cookie } });
  expect(summary.statusCode).toBe(200);
  expect(summary.json()).toEqual(builtinCatalog);
  expect(summary.json().providers.some(({ id }: { id: string }) => id === "builtin")).toBe(false);
});

it("GET /api/providers/builtin 返回同一摘要；配置来自文件，可用性来自探针", async () => {
  const ctx = makeBuiltinContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ url: "/api/providers/builtin", headers: { cookie } });
  expect(res.statusCode).toBe(200);
  expect(res.json().providers).toEqual([
    { id: "opencode", name: "OpenCode Zen", auth: ["apiKey"], env: "OPENCODE_API_KEY",
      configured: true, available: false, modelCount: 1, fromStore: false },
    { id: "opencode-go", name: "OpenCode Go", auth: ["apiKey"], env: "OPENCODE_API_KEY",
      configured: false, available: true, modelCount: 1, fromStore: true },
  ]);
  const overview = await ctx.app.inject({ url: "/api/providers", headers: { cookie } });
  expect(res.json()).toEqual(overview.json().builtinCatalog);
});

it("GET /api/providers/builtin/opencode 仅返回该内置供应商的公开模型字段", async () => {
  const ctx = makeBuiltinContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ url: "/api/providers/builtin/opencode", headers: { cookie } });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    id: "opencode",
    models: [{
      id: "test-model", name: "Test Model", api: "openai-completions", contextWindow: 128_000,
      maxTokens: 4096, input: ["text", "image"], reasoning: true, thinkingLevels: ["high"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    }],
  });
});

it("GET /api/providers/builtin/:id 的未知供应商返回 builtin-unknown-provider", async () => {
  const ctx = makeBuiltinContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ url: "/api/providers/builtin/nope", headers: { cookie } });
  expect(res.statusCode).toBe(404);
  expect(res.json().error.code).toBe("builtin-unknown-provider");
});

it("内置目录不可用时透传原因，不影响自定义供应商，未知内置 id 仍返回 404", async () => {
  const unavailable = { available: false, reason: "no-install" } as const;
  const ctx = makeBuiltinContext(() => unavailable, {
    relay: { api: "openai-completions", baseUrl: "http://x/v1", models: [{ id: "m1" }] },
  });
  const cookie = await login(ctx.app);
  const headers = { cookie };
  const overview = await ctx.app.inject({ url: "/api/providers", headers });
  expect(overview.statusCode).toBe(200);
  expect(overview.json()).toMatchObject({
    builtinCatalog: unavailable,
    providers: [{ id: "relay", kind: "custom", models: [{ id: "m1" }] }],
  });
  const catalog = await ctx.app.inject({ url: "/api/providers/builtin", headers });
  expect(catalog.statusCode).toBe(200);
  expect(catalog.json()).toEqual(unavailable);
  const missing = await ctx.app.inject({ url: "/api/providers/builtin/nope", headers });
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe("builtin-unknown-provider");
});

it("默认服务给详情和只含 ID 的 fetch-models 共用 piInstallDir，目录丢失后降级", async () => {
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
    Response.json(String(url).startsWith("https://models.dev/") ? {} : { data: [{ id: "relay/m1" }] }));
  onTestFinished(() => upstream.mockRestore());
  const probeFactory = vi.spyOn(providerProbes, "createModelProbe").mockReturnValue({
    probeAvailableModels: async () => new Set(),
  });
  onTestFinished(() => probeFactory.mockRestore());
  const ctx = makeTestContext();
  onTestFinished(() => ctx.close());
  ctx.config.piPath = join(ctx.dir, "missing-pi");
  ctx.config.piInstallDir = join(ctx.dir, "pi-install");
  const dataDir = join(ctx.config.piInstallDir, "dist/providers/data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, ".manifest.json"), JSON.stringify({ schemaVersion: 7 }));
  const providerPath = join(dataDir, "opencode.json");
  writeFileSync(providerPath, JSON.stringify({
    "openai-completions": { "chat:m1": { id: "m1", contextWindow: 128_000 } },
  }));

  const headers = { cookie: await login(ctx.app) };
  const detail = await ctx.app.inject({ url: "/api/providers/builtin/opencode", headers });
  expect(detail.statusCode).toBe(200);
  expect(detail.json().models).toEqual([{ id: "m1", api: "openai-completions", contextWindow: 128_000 }]);

  const fetched = await ctx.app.inject({
    method: "POST", url: "/api/providers/fetch-models", headers: { ...headers, origin: ORIGIN, host: HOST },
    payload: { api: "openai-completions", baseUrl: "http://127.0.0.1:8317/v1" },
  });
  expect(fetched.statusCode).toBe(200);
  expect(fetched.json().models).toMatchObject([{
    id: "relay/m1", contextWindow: 128_000, source: "pi-catalog", sources: { contextWindow: "pi-catalog" },
  }]);

  rmSync(dataDir, { recursive: true });
  const overview = await ctx.app.inject({ url: "/api/providers", headers });
  expect(overview.statusCode).toBe(200);
  expect(overview.json().builtinCatalog).toEqual({ available: false, reason: expect.any(String) });
});

it.each(["/api/providers/builtin", "/api/providers/builtin/opencode"])("%s 未登录返回 401", async (url) => {
  const ctx = makeBuiltinContext();
  const res = await ctx.app.inject({ url });
  expect(res.statusCode).toBe(401);
  expect(res.json().error.code).toBe("unauthorized");
});
