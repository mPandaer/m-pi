import { readFileSync, rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import type { ModelProviderInfo } from "../../shared/session.js";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import { getProject } from "../repositories/projects.js";
import {
  deleteSession,
  getSession,
  listSessions,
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

  app.post("/api/sessions", async (request, reply) => {
    const body = readBody(request.body);
    if (typeof body.projectPath !== "string") {
      throw new HttpError(400, "invalid-body", "请求体不合法");
    }
    const title = body.title === undefined ? undefined : validateDisplayName(body.title);
    if (getProject(deps.db, body.projectPath) === null) {
      throw new HttpError(404, "not-found", "项目不存在");
    }
    const session = await deps.manager.create({
      projectPath: body.projectPath,
      ...(title === undefined ? {} : { title }),
    });
    return reply.code(201).send({ session });
  });

  app.patch("/api/sessions/:id", async (request) => {
    const title = validateDisplayName(readBody(request.body).title);
    const id = sessionId(request.params);
    if (getSession(deps.db, id) === null) throw new HttpError(404, "not-found", "会话不存在");
    const session = await deps.manager.rename(id, title);
    return { session };
  });

  app.get("/api/sessions/:id/model-state", async (request) => {
    const id = sessionId(request.params);
    // 空会话在首次 prompt 前只存在于内存中，也允许读取模型状态。
    if (getSession(deps.db, id) === null && deps.manager.getSnapshot(id) === null) {
      throw new HttpError(404, "not-found", "会话不存在");
    }
    const state = await deps.manager.getModelState(id);
    const names = (await deps.providerService?.getProviderNames()) ?? new Map<string, string>();
    const seen = new Set<string>();
    const providers: ModelProviderInfo[] = [];
    for (const model of state.models) {
      if (seen.has(model.provider)) continue;
      seen.add(model.provider);
      const name = names.get(model.provider);
      providers.push(
        name === undefined
          ? { id: model.provider, managed: false }
          : { id: model.provider, name, managed: true },
      );
    }
    return { ...state, providers };
  });

  app.get("/api/sessions/:id/export", async (request, reply) => {
    const format = (request.query as Record<string, unknown>).format;
    if (format !== "html") throw new HttpError(400, "invalid-body", "format 必须是 html");
    const id = sessionId(request.params);
    if (getSession(deps.db, id) === null) throw new HttpError(404, "not-found", "会话不存在");
    const path = await deps.manager.exportHtml(id);
    try {
      const html = readFileSync(path, "utf8");
      return reply
        .type("text/html; charset=utf-8")
        .header("content-disposition", `attachment; filename="${id}.html"`)
        .send(html);
    } finally {
      rmSync(path, { force: true });
    }
  });

  app.post("/api/sessions/:id/read", async (request) => {
    const session = deps.manager.markRead(sessionId(request.params));
    if (!session) throw new HttpError(404, "not-found", "会话不存在");
    return { session };
  });

  app.delete("/api/sessions/:id", async (request, reply) => {
    const id = sessionId(request.params);
    // 未落库的新会话也要先结束 pi 进程，再返回原有的 404。
    await deps.manager.closeSession(id, { remove: true });
    if (!deleteSession(deps.db, id)) {
      throw new HttpError(404, "not-found", "会话不存在");
    }
    return reply.code(204).send();
  });
}
