import { basename } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import type { ProviderService } from "../providers/service.js";
import type {
  ProviderConfig,
  ProviderSources,
} from "../../shared/providers.js";

type Body = Record<string, unknown>;

/** 路由需要已装配好的 provider 服务；`buildApp` 负责补默认实现。 */
export type ProviderRouteDeps = AppDeps & { providerService: ProviderService };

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

function optionalBoolean(body: Body, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid-body", `${key} 必须是布尔值`);
  }
  return value;
}

/** `ProviderConfig` 的语义校验归 service；路由只要求它是个对象。 */
function requireProvider(body: Body): ProviderConfig {
  const provider = body.provider;
  if (!isRecord(provider)) {
    throw new HttpError(400, "invalid-body", "provider 必须是对象");
  }
  return provider as unknown as ProviderConfig;
}

/** 覆盖请求必须带完整列表；逐条语义校验归 service。 */
function requireProviders(body: Body): ProviderConfig[] {
  const providers = body.providers;
  if (!Array.isArray(providers)) {
    throw new HttpError(400, "invalid-body", "providers 必须是数组");
  }
  if (providers.some((provider) => !isRecord(provider))) {
    throw new HttpError(400, "invalid-body", "providers 里的每一项必须是对象");
  }
  return providers as unknown as ProviderConfig[];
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
  const service = deps.providerService;

  app.get("/api/providers", async () => {
    return service.getOverview();
  });

  // 静态路由比 `:id` 更具体，Fastify 会优先匹配；先注册以明确意图。
  app.get("/api/providers/backups", async () => {
    return service.listBackups();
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
    return service.takeover({
      ...(dryRun === undefined ? {} : { dryRun }),
      ...(revision === undefined ? {} : { revision }),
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
