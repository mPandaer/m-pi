import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import type { AppDeps } from "../app.js";
import { SESSION_COOKIE, verifySessionToken } from "../auth.js";
import { HttpError } from "../http-errors.js";

export interface WsHub {
  connect(socket: WebSocket, request: FastifyRequest): void;
  close(): void;
}

export function createWsHub(_deps: AppDeps): WsHub {
  let active: WebSocket | null = null;

  function connect(socket: WebSocket, _request: FastifyRequest): void {
    if (active !== null && active !== socket) {
      const previous = active;
      try {
        previous.send(JSON.stringify({ type: "error", code: "taken-over", message: "已在另一处打开" }));
      } catch {
        // 旧连接已不可写，直接关闭即可
      }
      previous.close(4001, "taken-over");
    }

    active = socket;
    socket.on("error", () => {
      if (active === socket) active = null;
    });
    socket.on("message", () => {
      if (active !== socket) return;
      // 客户端帧的处理由后续任务补充
    });
    socket.on("close", () => {
      if (active === socket) active = null;
    });
    socket.send(JSON.stringify({ type: "sessionsChanged" }));
  }

  return {
    connect,
    close(): void {
      const current = active;
      active = null;
      current?.close(1000, "server-shutdown");
    },
  };
}

function verifyUpgrade(deps: AppDeps, request: FastifyRequest): void {
  const token = request.cookies[SESSION_COOKIE];
  if (!verifySessionToken(deps.config.cookieSecret, token, deps.now())) {
    throw new HttpError(401, "unauthorized", "请先登录");
  }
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

export function registerWsRoutes(app: FastifyInstance, deps: AppDeps): void {
  const hub = createWsHub(deps);
  app.addHook("onClose", () => {
    hub.close();
  });
  // 路由必须等 @fastify/websocket 插件加载完成后再注册，才能被插件的 onRoute 钩子识别。
  void app.register(async (instance) => {
    instance.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (request) => {
          verifyUpgrade(deps, request);
        },
      },
      (socket, request) => {
        hub.connect(socket, request);
      },
    );
  });
}
