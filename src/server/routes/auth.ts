import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { SESSION_COOKIE, SESSION_TTL_MS, createSessionToken } from "../auth.js";
import { HttpError } from "../http-errors.js";
import { verifyPassword } from "../password.js";
import { LoginRateLimiter } from "../rate-limit.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const limiter = new LoginRateLimiter({ now: deps.now });

  app.post("/api/login", async (request, reply) => {
    if (!isRecord(request.body) || typeof request.body.password !== "string") {
      throw new HttpError(400, "invalid-body", "password 必须是字符串");
    }
    const ip = request.ip;
    if (!limiter.allow(ip)) throw new HttpError(429, "rate-limited", "登录失败次数过多，请稍后再试");
    if (!verifyPassword(request.body.password, deps.config.password)) {
      limiter.recordFailure(ip);
      throw new HttpError(401, "invalid-credentials", "口令不正确");
    }
    limiter.reset(ip);
    const token = createSessionToken(deps.config.cookieSecret, deps.now());
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: deps.config.secureCookie,
      maxAge: SESSION_TTL_MS / 1000,
    });
    return { ok: true };
  });

  app.post("/api/logout", async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/me", async () => ({ authenticated: true }));
}
