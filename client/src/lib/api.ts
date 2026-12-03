import type { MagpieStatus } from "@shared/magpie.js";
import type {
  BackupInfo,
  BuiltinCatalogDetail,
  BuiltinCatalogState,
  FetchedModel,
  FetchModelsRequest,
  ProviderConfig,
  ProviderSources,
  ProvidersResponse,
  ProviderWrite,
  SaveResult,
  TakeoverPreview,
  TestModelResponse,
} from "@shared/providers.js";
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

export function fetchProviders(): Promise<ProvidersResponse> {
  return api<ProvidersResponse>("GET", "/api/providers");
}

export function fetchBuiltinCatalog(): Promise<BuiltinCatalogState> {
  return api<BuiltinCatalogState>("GET", "/api/providers/builtin");
}

export function fetchBuiltinDetail(id: string): Promise<BuiltinCatalogDetail> {
  return api<BuiltinCatalogDetail>("GET", `/api/providers/builtin/${encodeURIComponent(id)}`);
}

export function fetchProvider(id: string): Promise<ProviderConfig> {
  return api<ProviderConfig>("GET", `/api/providers/${encodeURIComponent(id)}`);
}

export interface TakeoverProvidersInput {
  dryRun?: boolean;
  revision?: string | null;
  planHash?: string;
}

/** `dryRun` 时只返回将被丢弃的字段，不写入文件。 */
export function takeoverProviders(
  input: TakeoverProvidersInput = {},
): Promise<TakeoverPreview> {
  return api<TakeoverPreview>("POST", "/api/providers/takeover", input);
}

export function createProvider(
  provider: ProviderWrite,
  revision: string,
  sources?: ProviderSources,
): Promise<SaveResult> {
  return api<SaveResult>(
    "POST",
    "/api/providers",
    sources === undefined ? { provider, revision } : { provider, revision, sources },
  );
}

export function updateProvider(
  id: string,
  provider: ProviderWrite,
  revision: string,
  sources?: ProviderSources,
): Promise<SaveResult> {
  return api<SaveResult>(
    "PUT",
    `/api/providers/${encodeURIComponent(id)}`,
    sources === undefined ? { provider, revision } : { provider, revision, sources },
  );
}

export function deleteProvider(id: string, revision: string): Promise<SaveResult> {
  return api<SaveResult>("DELETE", `/api/providers/${encodeURIComponent(id)}`, { revision });
}

/** drift 状态下用完整列表覆盖外部修改；服务端会先备份 `overwrite-external`。 */
export function overwriteProviders(
  providers: ProviderWrite[],
  revision: string,
  sources?: ProviderSources,
): Promise<SaveResult> {
  return api<SaveResult>(
    "POST",
    "/api/providers/overwrite",
    sources === undefined ? { providers, revision } : { providers, revision, sources },
  );
}

export function listProviderBackups(): Promise<BackupInfo[]> {
  return api<BackupInfo[]>("GET", "/api/providers/backups");
}

export function restoreProviderBackup(name: string): Promise<ProvidersResponse> {
  return api<ProvidersResponse>(
    "POST",
    `/api/providers/backups/${encodeURIComponent(name)}/restore`,
    { name },
  );
}

/** 拉取供应商模型列表；服务端合并供应商/目录/默认三层来源。 */
export function fetchProviderModels(
  request: FetchModelsRequest,
): Promise<{ models: FetchedModel[]; warnings: string[] }> {
  return api<{ models: FetchedModel[]; warnings: string[] }>(
    "POST",
    "/api/providers/fetch-models",
    request,
  );
}

/** 由服务端直连供应商，用固定提示测试已保存的模型。 */
export function testProviderModel(
  id: string,
  modelId: string,
): Promise<TestModelResponse> {
  return api<TestModelResponse>(
    "POST",
    `/api/providers/${encodeURIComponent(id)}/test`,
    { modelId },
  );
}
