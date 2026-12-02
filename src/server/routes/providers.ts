import { basename } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import {
  createModelsDevCatalog,
  type ModelCatalog,
} from "../providers/catalog.js";
import {
  fetchModelsFromProvider,
  type FetchModelsOptions,
  type FetchModelsResult,
} from "../providers/fetch.js";
import { modelsDevCachePath } from "../providers/paths.js";
import type { PiCatalogLoad } from "../providers/pi-catalog.js";
import { PROVIDER_APIS } from "../providers/schema.js";
import type { ProviderService } from "../providers/service.js";
import type {
  FetchModelsRequest,
  ProviderApi,
  ProviderWrite,
  ProviderSources,
} from "../../shared/providers.js";

type Body = Record<string, unknown>;
type FetchModels = (
  request: FetchModelsRequest,
  options: FetchModelsOptions,
) => Promise<FetchModelsResult>;

/** 路由需要已装配好的 provider 服务；`buildApp` 负责补默认实现。 */
export type ProviderRouteDeps = AppDeps & {
  providerService: ProviderService;
  loadBuiltinCatalog?: () => PiCatalogLoad;
  /** 测试注入：models.dev 目录与拉取实现。 */
  modelsCatalog?: ModelCatalog;
  fetchModels?: FetchModels;
};

function readBody(value: unknown): Body {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "invalid-body", "请求体必须是对象");
  }
  return value as Body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid-body", `${key} 必须是字符串`);
  }
  return value;
}

function optionalRevision(body: Body): string | null | undefined {
  const value = body.revision;
  if (value === undefined || value === null) return value;
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid-body", "revision 必须是字符串或 null");
  }
  return value;
}

function optionalString(body: Body, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid-body", `${key} 必须是字符串`);
  }
  return value;
}

const PROVIDER_API_SET: ReadonlySet<string> = new Set(PROVIDER_APIS);

/** fetch-models 请求只做形状校验；连接是否完整在解析后统一校验。 */
function parseFetchModelsRequest(body: Body): FetchModelsRequest {
  const request: FetchModelsRequest = {};
  const providerId = optionalString(body, "providerId");
  if (providerId !== undefined) {
    if (providerId === "") throw new HttpError(400, "invalid-body", "providerId 不能为空");
    request.providerId = providerId;
  }
  const api = optionalString(body, "api");
  if (api !== undefined) {
    if (!PROVIDER_API_SET.has(api)) {
      throw new HttpError(400, "invalid-body", "api 不是支持的协议");
    }
    request.api = api as ProviderApi;
  }
  const baseUrl = optionalString(body, "baseUrl");
  if (baseUrl !== undefined) request.baseUrl = baseUrl;
  const apiKey = optionalString(body, "apiKey");
  if (apiKey !== undefined) request.apiKey = apiKey;
  return request;
}

/**
 * 已保存供应商可以只传 id；请求里显式给出的字段覆盖已保存的连接信息。
 * 显式空字符串也算「给出」，用于清空已保存的 key。
 */
async function resolveFetchModelsRequest(
  input: FetchModelsRequest,
  service: ProviderService,
): Promise<FetchModelsRequest> {
  let resolved = input;
  if (input.providerId !== undefined) {
    const provider = await service.getProvider(input.providerId);
    if (provider === null) throw new HttpError(404, "not-found", "供应商不存在");
    resolved = { api: provider.api, baseUrl: provider.baseUrl };
    if (provider.apiKey !== undefined) resolved.apiKey = provider.apiKey;
    if (input.api !== undefined) resolved.api = input.api;
    if (input.baseUrl !== undefined) resolved.baseUrl = input.baseUrl;
    if (input.apiKey !== undefined) resolved.apiKey = input.apiKey;
  }
  if (resolved.api === undefined) {
    throw new HttpError(400, "validation-failed", "请选择供应商协议");
  }
  if (resolved.baseUrl === undefined || resolved.baseUrl.trim() === "") {
    throw new HttpError(400, "validation-failed", "请填写 Base URL");
  }
  return resolved;
}

function optionalBoolean(body: Body, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid-body", `${key} 必须是布尔值`);
  }
  return value;
}

/** 供应商写入的语义校验归 service；路由只要求它是个对象。 */
function requireProvider(body: Body): ProviderWrite {
  const provider = body.provider;
  if (!isRecord(provider)) {
    throw new HttpError(400, "invalid-body", "provider 必须是对象");
  }
  return provider as unknown as ProviderWrite;
}

/** 覆盖请求必须带完整列表；逐条语义校验归 service。 */
function requireProviders(body: Body): ProviderWrite[] {
  const providers = body.providers;
  if (!Array.isArray(providers)) {
    throw new HttpError(400, "invalid-body", "providers 必须是数组");
  }
  if (providers.some((provider) => !isRecord(provider))) {
    throw new HttpError(400, "invalid-body", "providers 里的每一项必须是对象");
  }
  return providers as unknown as ProviderWrite[];
}

function optionalSources(body: Body): ProviderSources | undefined {
  const sources = body.sources;
  if (sources === undefined) return undefined;
  if (!isRecord(sources)) {
    throw new HttpError(400, "invalid-body", "sources 必须是对象");
  }
  return sources as unknown as ProviderSources;
}

function providerId(params: unknown): string {
  const id = (params as Record<string, unknown>).id;
  if (typeof id !== "string" || id.length === 0) {
    throw new HttpError(400, "invalid-body", "供应商 id 不合法");
  }
  return id;
}

/** restore 只接受备份目录里的纯文件名；路径分隔符与 `..` 一律拒绝。 */
function requireBackupName(body: Body): string {
  const name = requireString(body, "name");
  if (
    name.length === 0
    || name === "."
    || name === ".."
    || name !== basename(name)
    || name.includes("\\")
    || name.includes("\0")
  ) {
    throw new HttpError(400, "invalid-path", "备份名不合法");
  }
  return name;
}

export function registerProviderRoutes(app: FastifyInstance, deps: ProviderRouteDeps): void {
  const { providerService: service, loadBuiltinCatalog } = deps;
  // 目录在进程内复用：首次查找时读缓存/联网，之后不再重复拉取。
  const catalog = deps.modelsCatalog ?? createModelsDevCatalog({
    cachePath: modelsDevCachePath(deps.config),
  });
  const fetchModels = deps.fetchModels ?? fetchModelsFromProvider;

  app.get("/api/providers", async () => {
    return service.getOverview();
  });

  // 静态路由比 `:id` 更具体，Fastify 会优先匹配；先注册以明确意图。
  app.get("/api/providers/backups", async () => {
    return service.listBackups();
  });

  // 旧自定义 builtin 仅由概览读取；这个固定路径始终返回内置目录摘要。
  app.get("/api/providers/builtin", async () => {
    return service.getBuiltinCatalog();
  });

  app.get("/api/providers/builtin/:id", async (request) => {
    const detail = await service.getBuiltinDetail(providerId(request.params));
    if (detail === null) throw new HttpError(404, "builtin-unknown-provider", "内置供应商不存在");
    return detail;
  });

  app.post("/api/providers/fetch-models", async (request) => {
    const input = parseFetchModelsRequest(readBody(request.body));
    const resolved = await resolveFetchModelsRequest(input, service);
    let loaded: PiCatalogLoad | undefined;
    const piCatalog: ModelCatalog | undefined = loadBuiltinCatalog === undefined ? undefined : {
      async lookup(modelId) {
        loaded ??= loadBuiltinCatalog();
        return loaded.available ? loaded.lookup(modelId) : null;
      },
    };
    return fetchModels(resolved, { piCatalog, modelsDevCatalog: catalog });
  });

  // 连通性测试：provider 存在性与模型是否已配置由 service 校验。
  app.post("/api/providers/:id/test", async (request) => {
    const id = providerId(request.params);
    const modelId = requireString(readBody(request.body), "modelId");
    if (modelId.trim() === "") {
      throw new HttpError(400, "invalid-body", "modelId 不能为空");
    }
    return service.testModel(id, modelId);
  });

  app.get("/api/providers/:id", async (request) => {
    const provider = await service.getProvider(providerId(request.params));
    if (provider === null) throw new HttpError(404, "not-found", "供应商不存在");
    return provider;
  });

  app.post("/api/providers/takeover", async (request) => {
    const body = readBody(request.body);
    const dryRun = optionalBoolean(body, "dryRun");
    const revision = optionalRevision(body);
    const planHash = optionalString(body, "planHash");
    return service.takeover({
      ...(dryRun === undefined ? {} : { dryRun }),
      ...(revision === undefined ? {} : { revision }),
      ...(planHash === undefined ? {} : { planHash }),
    });
  });

  app.post("/api/providers/overwrite", async (request) => {
    const body = readBody(request.body);
    const providers = requireProviders(body);
    const revision = requireString(body, "revision");
    const sources = optionalSources(body);
    return service.overwrite(providers, revision, sources);
  });

  app.post("/api/providers", async (request) => {
    const body = readBody(request.body);
    const provider = requireProvider(body);
    const revision = requireString(body, "revision");
    const sources = optionalSources(body);
    return service.create(provider, revision, sources);
  });

  app.put("/api/providers/:id", async (request) => {
    const body = readBody(request.body);
    const id = providerId(request.params);
    const provider = requireProvider(body);
    const revision = requireString(body, "revision");
    const sources = optionalSources(body);
    return service.update(id, provider, revision, sources);
  });

  app.delete("/api/providers/:id", async (request) => {
    const body = readBody(request.body);
    const id = providerId(request.params);
    const revision = requireString(body, "revision");
    return service.remove(id, revision);
  });

  app.post("/api/providers/backups/:name/restore", async (request) => {
    // 备份名以 body 为准；URL 里的 `:name` 只为符合规范，不作为信任来源。
    const name = requireBackupName(readBody(request.body));
    return service.restore(name);
  });
}
