import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { HttpError } from "../http-errors.js";
import { getSession } from "../repositories/sessions.js";
import { readSessionImage } from "../sessions/image-store.js";

/**
 * 按 imageRef + 下标按需读取会话图片字节。图片只存 pi 会话文件，不进 WS 快照；
 * 走现有 cookie 鉴权，只允许读取该会话自己的会话文件里的图片。
 */
export function registerSessionImageRoutes(app: FastifyInstance, deps: Pick<AppDeps, "db">): void {
  app.get("/api/sessions/:id/images/:imageRef/:index", async (request, reply) => {
    const params = request.params as Record<string, unknown>;
    const id = typeof params.id === "string" ? params.id : "";
    const imageRef = typeof params.imageRef === "string" ? params.imageRef : "";
    const indexRaw = typeof params.index === "string" ? params.index : "";
    const index = Number.parseInt(indexRaw, 10);
    if (!Number.isInteger(index) || index < 0 || index.toString() !== indexRaw) {
      throw new HttpError(404, "not-found", "图片不存在");
    }

    const session = getSession(deps.db, id);
    if (session === null || session.sessionFile === null) {
      throw new HttpError(404, "not-found", "图片不存在");
    }

    const image = await readSessionImage(session.sessionFile, imageRef, index);
    if (image === null) {
      throw new HttpError(404, "not-found", "图片不存在");
    }
    return reply
      .header("content-type", image.mimeType)
      .header("cache-control", "private, max-age=31536000, immutable")
      .send(image.data);
  });
}
