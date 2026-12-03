import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { SESSION_COOKIE, verifySessionToken } from "./auth.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { HttpError, sendError } from "./http-errors.js";
import { magpiePublicOrigin, magpieRequestHostname, type MagpieRuntime } from "./magpie/status.js";
import { loadPiCatalog } from "./providers/pi-catalog.js";
import { createModelProbe } from "./providers/probe.js";
import { createProviderService, type ProviderService } from "./providers/service.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerFsRoutes } from "./routes/fs.js";
import { registerMagpieRoutes } from "./routes/magpie.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerProviderRoutes } from "./routes/providers.js";
import { registerSessionRoutes } from "./routes/sessions.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import type { SessionManager } from "./sessions/manager.js";
import { registerWsRoutes } from "./ws/hub.js";
import type { OutboundOptions } from "./ws/outbound.js";

export interface AppDeps {
  config: Config;
  db: Db;
  now: () => number;
  staticRoot: string;
  manager: SessionManager;
  magpieRuntime?: MagpieRuntime;
  /** 仅供测试注入出站队列参数。 */
  outboundOptions?: OutboundOptions;
  /** 仅供测试注入替身；缺省时由 `buildApp` 创建真实服务。 */
  providerService?: ProviderService;
  /** 设置接口写回的文件；默认 `defaultConfigPath()`。 */
  configPath?: string;
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function checkOrigin(request: FastifyRequest): void {
  if (!WRITE_METHODS.has(request.method)) return;
  const source = request.headers.origin ?? request.headers.referer;
  if (!source) throw new HttpError(403, "origin-required", "缺少 Origin");
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new HttpError(403, "forbidden-origin", "来源不匹配");
  }
  if (url.host !== request.headers.host) throw new HttpError(403, "forbidden-origin", "来源不匹配");
}

function isPublicRequest(request: FastifyRequest): boolean {
  const { method, url } = request;
  if (method === "GET" && !url.startsWith("/api/")) return true;
  return method === "POST" && request.routeOptions.url === "/api/login";
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  void app.register(cookie);
  void app.register(websocket);
  void app.register(fastifyStatic, { root: deps.staticRoot, prefix: "/", wildcard: true });

  app.addHook("onRequest", async (request) => {
    checkOrigin(request);
  });

  app.addHook("preHandler", async (request) => {
    if (isPublicRequest(request)) return;
    const token = request.cookies[SESSION_COOKIE];
    if (!verifySessionToken(deps.config.cookieSecret, token, deps.now())) {
      throw new HttpError(401, "unauthorized", "请先登录");
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof HttpError) {
      sendError(reply, error.statusCode, error.code, error.message, error.details);
      return;
    }
    if (error.statusCode === 400) {
      sendError(reply, 400, "invalid-body", "请求体不是合法的 JSON");
      return;
    }
    console.error(error);
    sendError(reply, 500, "internal", "服务器内部错误");
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const contentType = reply.getHeader("content-type");
    if (typeof contentType === "string" && contentType.startsWith("text/html")) {
      const { magpie } = deps.config;
      const proxyPort = deps.magpieRuntime?.proxyPort;
      const frameSources = new Set<string>();
      if (magpie && typeof proxyPort === "number") {
        const hostname = magpieRequestHostname(request.headers.host ?? "");
        if (hostname) frameSources.add(`http://${hostname}:${proxyPort}`);
        const publicOrigin = magpiePublicOrigin(magpie.publicOrigin);
        if (publicOrigin) frameSources.add(publicOrigin.origin);
      }
      const frameSrc = frameSources.size > 0 ? `; frame-src ${[...frameSources].join(" ")}` : "";
      reply.header("content-security-policy", CONTENT_SECURITY_POLICY + frameSrc);
    }
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    return payload;
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && !request.url.startsWith("/api/") && request.headers.accept?.includes("text/html")) {
      reply.type("text/html; charset=utf-8").sendFile("index.html");
      return;
    }
    sendError(reply, 404, "not-found", "未找到");
  });

  registerAuthRoutes(app, deps);
  registerFsRoutes(app, deps);
  registerMagpieRoutes(app, deps);
  registerProjectRoutes(app, deps);
  const builtinCatalog = () => loadPiCatalog({
    piAgentDir: deps.config.piAgentDir,
    piInstallDir: deps.config.piInstallDir,
    piPath: deps.config.piPath,
  });
  const providerService = deps.providerService ?? createProviderService({
    config: deps.config,
    manager: deps.manager,
    probe: createModelProbe(deps.config),
    builtinCatalog,
  });
  // model-state 接口需要 providerService 补充供应商名称与托管标记。
  registerSessionRoutes(app, { ...deps, providerService });
  registerProviderRoutes(app, { ...deps, providerService, loadBuiltinCatalog: builtinCatalog });
  registerSettingsRoutes(app, deps);
  registerWsRoutes(app, deps);

  return app;
}
