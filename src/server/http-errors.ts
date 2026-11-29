import type { FastifyReply } from "fastify";
import type { ApiErrorCode } from "../shared/types.js";

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function sendError(reply: FastifyReply, statusCode: number, code: ApiErrorCode, message: string): void {
  reply.code(statusCode).send({ error: { code, message } });
}
