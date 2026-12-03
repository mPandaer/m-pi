import type { MagpieStatus } from "@shared/magpie.js";
import type { ModelState, NewSessionDefaults } from "@shared/session.js";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

interface ErrorPayload {
  error?: { code?: unknown; message?: unknown; details?: unknown };
}

function isErrorPayload(value: unknown): value is ErrorPayload {
  return typeof value === "object" && value !== null;
}

export async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin" };
  if (signal !== undefined) init.signal = signal;
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }

  const response = await fetch(path, init);

  if (!response.ok) {
    let code = "http-error";
    let message = `请求失败（HTTP ${response.status}）`;
    let details: unknown;
    try {
      const payload: unknown = await response.json();
      if (isErrorPayload(payload) && payload.error) {
        if (typeof payload.error.code === "string") code = payload.error.code;
        if (typeof payload.error.message === "string") message = payload.error.message;
        details = payload.error.details;
      }
    } catch {
      // 响应体不是 JSON，保留默认错误文案。
    }
    throw new ApiError(response.status, code, message, details);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function login(password: string): Promise<void> {
  return api<void>("POST", "/api/login", { password });
}

export function logout(): Promise<void> {
  return api<void>("POST", "/api/logout");
}

export function me(): Promise<{ authenticated: true }> {
  return api<{ authenticated: true }>("GET", "/api/me");
}

/** 模型/思考级别是会话级状态，只读接口；写操作走 WebSocket。 */
export function fetchModelState(sessionId: string): Promise<ModelState> {
  return api<ModelState>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/model-state`);
}

/** 新会话默认模型；null 表示跟随 pi 默认。 */
export function fetchNewSessionDefault(): Promise<NewSessionDefaults | null> {
  return api<NewSessionDefaults | null>("GET", "/api/settings/new-session-default");
}

export function setNewSessionDefault(
  defaults: NewSessionDefaults | null,
): Promise<NewSessionDefaults | null> {
  return api<NewSessionDefaults | null>("PUT", "/api/settings/new-session-default", defaults);
}

export function fetchMagpieStatus(): Promise<MagpieStatus> {
  return api<MagpieStatus>("GET", "/api/magpie");
}
