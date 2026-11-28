import { dirname } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import { PathValidationError, listDirectories, resolveDirectory } from "../paths.js";

export function registerFsRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/fs/list", async (request) => {
    const query = request.query as Record<string, unknown>;
    const input = query.path;
    if (typeof input !== "string" || input.length === 0) {
      throw new HttpError(400, "invalid-path", "缺少 path");
    }

    let dir: string;
    try {
      dir = await resolveDirectory(input);
    } catch (error) {
      if (error instanceof PathValidationError) throw new HttpError(400, "invalid-path", error.message);
      throw error;
    }

    const parent = dirname(dir);
    return { path: dir, parent: parent === dir ? null : parent, directories: await listDirectories(dir) };
  });
}
