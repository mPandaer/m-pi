import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import {
  deleteSession,
  listSessions,
  markSessionRead,
  updateSession,
} from "../repositories/sessions.js";
import { validateDisplayName } from "../validation.js";

type Body = Record<string, unknown>;

function readBody(value: unknown): Body {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "invalid-body", "请求体必须是对象");
  }
  return value as Body;
}

function sessionId(params: unknown): string {
  const id = (params as Record<string, unknown>).id;
  return typeof id === "string" ? id : "";
}

export function registerSessionRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/sessions", async () => {
    return { sessions: listSessions(deps.db) };
  });

  app.patch("/api/sessions/:id", async (request) => {
    const title = validateDisplayName(readBody(request.body).title);
    const session = updateSession(deps.db, sessionId(request.params), {
      title,
      titleSyncPending: true,
    });
    if (!session) throw new HttpError(404, "not-found", "会话不存在");
    return { session };
  });

  app.post("/api/sessions/:id/read", async (request) => {
    const session = markSessionRead(
      deps.db,
      sessionId(request.params),
      new Date(deps.now()).toISOString(),
    );
    if (!session) throw new HttpError(404, "not-found", "会话不存在");
    return { session };
  });

  app.delete("/api/sessions/:id", async (request, reply) => {
    if (!deleteSession(deps.db, sessionId(request.params))) {
      throw new HttpError(404, "not-found", "会话不存在");
    }
    return reply.code(204).send();
  });
}
