import { basename } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import { PathValidationError, resolveProjectPath } from "../paths.js";
import {
  deleteProject,
  getProject,
  insertProject,
  listProjects,
  updateProject,
} from "../repositories/projects.js";
import { validateDisplayName } from "../validation.js";

type Body = Record<string, unknown>;

function readBody(value: unknown): Body {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "invalid-body", "请求体必须是对象");
  }
  return value as Body;
}

function requestPath(params: unknown): string {
  const path = (params as Record<string, unknown>)["*"];
  return typeof path === "string" ? path : "";
}

async function validatedProjectPath(input: string): Promise<string> {
  try {
    return await resolveProjectPath(input);
  } catch (error) {
    if (error instanceof PathValidationError) {
      throw new HttpError(400, "invalid-path", error.message);
    }
    throw error;
  }
}

export function registerProjectRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/projects", async () => {
    return { projects: listProjects(deps.db) };
  });

  app.post("/api/projects", async (request, reply) => {
    const body = readBody(request.body);
    if (
      typeof body.path !== "string" ||
      (body.trustProject !== undefined && typeof body.trustProject !== "boolean")
    ) {
      throw new HttpError(400, "invalid-body", "请求体不合法");
    }

    const path = await validatedProjectPath(body.path);
    if (getProject(deps.db, path)) {
      throw new HttpError(409, "project-exists", "项目已存在");
    }

    const name = (basename(path) || path).replace(/[\r\n]/g, " ").slice(0, 100);
    const project = insertProject(deps.db, {
      path,
      name,
      trustProject: body.trustProject === true,
      addedAt: new Date(deps.now()).toISOString(),
    });
    reply.code(201);
    return { project };
  });

  app.patch("/api/projects/*", async (request) => {
    const body = readBody(request.body);
    const hasName = Object.hasOwn(body, "name");
    const hasTrustProject = Object.hasOwn(body, "trustProject");
    if (!hasName && !hasTrustProject) {
      throw new HttpError(400, "invalid-body", "请求体必须包含 name 或 trustProject");
    }

    const name = hasName ? validateDisplayName(body.name) : undefined;
    let trustProject: boolean | undefined;
    if (hasTrustProject) {
      if (typeof body.trustProject !== "boolean") {
        throw new HttpError(400, "invalid-body", "trustProject 必须是布尔值");
      }
      trustProject = body.trustProject;
    }

    const project = updateProject(deps.db, requestPath(request.params), { name, trustProject });
    if (!project) throw new HttpError(404, "not-found", "项目不存在");
    return { project };
  });

  app.delete("/api/projects/*", async (request, reply) => {
    const path = requestPath(request.params);
    // pi 会话文件保留，但必须先结束该项目的所有 pi 进程（含尚未落库的新会话）。
    await deps.manager.closeProjectSessions(path);
    if (!deleteProject(deps.db, path)) {
      throw new HttpError(404, "not-found", "项目不存在");
    }
    return reply.code(204).send();
  });
}
