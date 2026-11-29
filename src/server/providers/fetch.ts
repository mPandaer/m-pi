import type {
  FetchedModel,
  FetchModelsRequest,
  ModelCost,
  ProviderApi,
  ProviderConfig,
  SourceField,
  SourceKind,
  TestModelResponse,
} from "../../shared/providers.js";
import { HttpError } from "../http-errors.js";
import type { CatalogLookup, ModelCatalog } from "./catalog.js";

const PROVIDER_TIMEOUT_MS = 10_000;
const PROVIDER_MAX_BYTES = 2 * 1024 * 1024;

export const TEST_MODEL_PROMPT = "请回复你好";
export const TEST_MODEL_MAX_TOKENS = 32;
export const TEST_MODEL_TIMEOUT_MS = 30_000;

export const PI_DEFAULT_CONTEXT_WINDOW = 128_000;
export const PI_DEFAULT_MAX_TOKENS = 16_384;

export interface ResolvedApiKey {
  value: string | null;
  warning?: string;
}

export interface FetchModelsOptions {
  fetchImpl?: typeof fetch;
  catalog?: ModelCatalog;
  env?: NodeJS.ProcessEnv;
}

export interface FetchModelsResult {
  models: FetchedModel[];
  warnings: string[];
}

interface RawModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  cost?: ModelCost;
}

/**
 * 解析 pi 凭据写法：`$VAR` / `${VAR}` 从服务环境取；`!command` 绝不执行，
 * 而是要求 UI 提供临时明文 key；其余按字面量处理。
 */
export function resolveApiKey(
  value: string | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedApiKey {
  if (value === undefined || value === "") return { value: null };
  if (value.startsWith("!")) {
    return {
      value: null,
      warning: "API Key 是 !command 形式，出于安全考虑不会执行；请填写临时明文 Key（仅本次拉取使用）",
    };
  }
  if (value.startsWith("$")) {
    let name: string;
    if (value.startsWith("${")) {
      if (!value.endsWith("}") || value.slice(2, -1).includes("}")) {
        return { value: null, warning: `无法解析凭据引用 ${value}` };
      }
      name = value.slice(2, -1);
    } else {
      name = value.slice(1);
    }
    if (name === "") return { value: null, warning: `无法解析凭据引用 ${value}` };
    const resolved = env[name];
    if (resolved === undefined || resolved === "") {
      return {
        value: null,
        warning: `凭据引用的环境变量 ${name} 未在服务环境设置；请设置该变量或填写临时明文 Key`,
      };
    }
    return { value: resolved };
  }
  return { value };
}

/**
 * 只允许 http(s)、不带 URL 内嵌凭据、不带 fragment 的地址。
 *
 * 残留风险：单用户 + 登录 + Origin 校验是当前边界；仍允许 loopback/私网地址，
 * 因为主要用途是访问本机 CLIProxyAPI。这里不封私网，以免破坏该场景。
 */
export function assertSafeProviderUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "validation-failed", "Base URL 必须使用 http 或 https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new HttpError(400, "validation-failed", "Base URL 不能包含用户名或密码");
  }
  if (url.hash !== "") {
    throw new HttpError(400, "validation-failed", "Base URL 不能包含 fragment");
  }
}

function upstreamError(message: string): HttpError {
  return new HttpError(502, "upstream-error", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.trunc(value);
}

/** 统一拼成 `{baseUrl}/models`；保留 baseUrl 的查询串（Azure 需要 api-version）。 */
function buildModelsUrl(api: ProviderApi, baseUrl: string, key: string | null): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HttpError(400, "validation-failed", "Base URL 不是合法的 URL");
  }
  assertSafeProviderUrl(url);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path}/models`;
  url.hash = "";
  if (api === "google-generative-ai" && key !== null) url.searchParams.set("key", key);
  return url;
}

function buildHeaders(api: ProviderApi, key: string | null): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  switch (api) {
    case "openai-completions":
    case "openai-responses":
      if (key !== null) headers.authorization = `Bearer ${key}`;
      break;
    case "anthropic-messages":
      if (key !== null) headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "google-generative-ai":
      break;
    case "azure-openai-responses":
      if (key !== null) headers["api-key"] = key;
      break;
  }
  return headers;
}

/** 读取响应体并在超过上限时取消，避免恶意上游撑爆内存。 */
export async function readLimited(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw upstreamError(`上游响应超过 ${Math.floor(limit / 1024 / 1024)} MiB 上限`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已取消的流无法释放锁，忽略。
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

async function requestJson(
  url: URL,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      throw upstreamError(
        controller.signal.aborted ? "拉取模型超时" : "无法连接供应商",
      );
    }

    try {
      if (response.status >= 300 && response.status < 400) {
        throw upstreamError("上游返回重定向，已拒绝跟随");
      }
      if (!response.ok) {
        throw upstreamError(`上游返回 HTTP ${response.status}`);
      }
      const text = await readLimited(response, PROVIDER_MAX_BYTES);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw upstreamError("上游响应不是合法 JSON");
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw upstreamError("读取上游响应失败");
    }
  } finally {
    // fetch 本身被拒绝时也必须清掉定时器，避免泄漏。
    clearTimeout(timer);
  }
}

function dedupe(models: RawModel[]): RawModel[] {
  const seen = new Set<string>();
  const result: RawModel[] = [];
  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    result.push(model);
  }
  return result;
}

function parseOpenAi(data: unknown): RawModel[] {
  if (!isRecord(data) || !Array.isArray(data.data)) return [];
  const models: RawModel[] = [];
  for (const item of data.data) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") continue;
    models.push({ id: item.id });
  }
  return dedupe(models);
}

function parseAnthropic(data: unknown): RawModel[] {
  if (!isRecord(data) || !Array.isArray(data.data)) return [];
  const models: RawModel[] = [];
  for (const item of data.data) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") continue;
    const model: RawModel = { id: item.id };
    if (typeof item.display_name === "string" && item.display_name !== "") {
      model.name = item.display_name;
    }
    const contextWindow = positiveInteger(item.max_input_tokens);
    if (contextWindow !== undefined) model.contextWindow = contextWindow;
    const maxTokens = positiveInteger(item.max_tokens);
    if (maxTokens !== undefined) model.maxTokens = maxTokens;
    models.push(model);
  }
  return dedupe(models);
}

function parseGemini(data: unknown): RawModel[] {
  if (!isRecord(data) || !Array.isArray(data.models)) return [];
  const models: RawModel[] = [];
  for (const item of data.models) {
    if (!isRecord(item) || typeof item.name !== "string" || item.name === "") continue;
    const id = item.name.startsWith("models/") ? item.name.slice("models/".length) : item.name;
    if (id === "") continue;
    const model: RawModel = { id };
    if (typeof item.displayName === "string" && item.displayName !== "") {
      model.name = item.displayName;
    }
    const contextWindow = positiveInteger(item.inputTokenLimit);
    if (contextWindow !== undefined) model.contextWindow = contextWindow;
    const maxTokens = positiveInteger(item.outputTokenLimit);
    if (maxTokens !== undefined) model.maxTokens = maxTokens;
    models.push(model);
  }
  return dedupe(models);
}

function parseProviderModels(api: ProviderApi, data: unknown): RawModel[] {
  switch (api) {
    case "openai-completions":
    case "openai-responses":
    case "azure-openai-responses":
      return parseOpenAi(data);
    case "anthropic-messages":
      return parseAnthropic(data);
    case "google-generative-ai":
      return parseGemini(data);
  }
}

function pick(
  value: number | undefined,
  source: SourceKind,
): { value: number; source: SourceKind } | null {
  return value === undefined ? null : { value, source };
}

function primarySource(
  sources: Partial<Record<SourceField, SourceKind>>,
): SourceKind {
  const kinds = Object.values(sources);
  if (kinds.includes("provider")) return "provider";
  if (kinds.includes("catalog")) return "catalog";
  return "default";
}

/** 三层来源：供应商 > models.dev 目录 > pi 默认。目录冲突字段留空并给出警告。 */
function applySources(
  raw: RawModel,
  hit: CatalogLookup | null,
  warnings: string[],
): FetchedModel {
  const catalog = hit?.values ?? {};
  if (hit?.ambiguous === true) {
    const fields = hit.ambiguousFields.length > 0
      ? `字段 ${hit.ambiguousFields.join("、")}`
      : "元数据";
    warnings.push(`目录中模型 ${raw.id} 的${fields}在不同供应商下不一致，未自动填入`);
  }

  const model: FetchedModel = { id: raw.id, source: "default" };
  if (raw.name !== undefined) model.name = raw.name;
  const sources: Partial<Record<SourceField, SourceKind>> = {};

  const context = pick(raw.contextWindow, "provider")
    ?? pick(catalog.contextWindow, "catalog");
  if (context !== null) {
    model.contextWindow = context.value;
    sources.contextWindow = context.source;
  } else {
    model.contextWindow = PI_DEFAULT_CONTEXT_WINDOW;
    sources.contextWindow = "default";
  }

  const maxTokens = pick(raw.maxTokens, "provider")
    ?? pick(catalog.maxTokens, "catalog");
  if (maxTokens !== null) {
    model.maxTokens = maxTokens.value;
    sources.maxTokens = maxTokens.source;
  } else {
    model.maxTokens = PI_DEFAULT_MAX_TOKENS;
    sources.maxTokens = "default";
  }

  if (raw.input !== undefined) {
    model.input = raw.input;
    sources.input = "provider";
  } else if (catalog.input !== undefined) {
    model.input = catalog.input;
    sources.input = "catalog";
  }

  if (raw.reasoning !== undefined) {
    model.reasoning = raw.reasoning;
    sources.reasoning = "provider";
  } else if (catalog.reasoning !== undefined) {
    model.reasoning = catalog.reasoning;
    sources.reasoning = "catalog";
  }

  if (raw.cost !== undefined) {
    model.cost = raw.cost;
    sources.cost = "provider";
  } else if (catalog.cost !== undefined) {
    model.cost = catalog.cost;
    sources.cost = "catalog";
  }

  model.sources = sources;
  model.source = primarySource(sources);
  return model;
}

/**
 * 拉取供应商的模型列表，并合并三层来源（供应商 > models.dev > pi 默认）。
 * 凭据的 `!command` 与未解析的 `$ENV` 不会发起无认证请求。
 */
export async function fetchModelsFromProvider(
  request: FetchModelsRequest,
  options: FetchModelsOptions = {},
): Promise<FetchModelsResult> {
  const { api, baseUrl } = request;
  if (api === undefined) {
    throw new HttpError(400, "validation-failed", "请选择供应商协议");
  }
  if (baseUrl === undefined || baseUrl.trim() === "") {
    throw new HttpError(400, "validation-failed", "请填写 Base URL");
  }

  const env = options.env ?? process.env;
  const key = resolveApiKey(request.apiKey, env);
  const warnings: string[] = [];
  if (key.warning !== undefined) warnings.push(key.warning);
  if (request.apiKey !== undefined && request.apiKey !== "" && key.value === null) {
    // 有凭据写法但无法解析：不要退化成无认证请求。
    return { models: [], warnings };
  }

  const url = buildModelsUrl(api, baseUrl.trim(), key.value);
  const headers = buildHeaders(api, key.value);
  const data = await requestJson(url, headers, options.fetchImpl ?? globalThis.fetch);
  const rawModels = parseProviderModels(api, data);

  const models: FetchedModel[] = [];
  for (const raw of rawModels) {
    const hit = options.catalog === undefined
      ? null
      : await options.catalog.lookup(raw.id);
    models.push(applySources(raw, hit, warnings));
  }
  return { models, warnings };
}

export interface TestProviderModelOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** 默认 30 秒；测试可缩短。 */
  timeoutMs?: number;
}

export type TestProviderModelFn = (
  provider: ProviderConfig,
  modelId: string,
  options?: TestProviderModelOptions,
) => Promise<TestModelResponse>;

class TestTimeoutError extends Error {}

/** 先脱敏再截断，避免 key 跨过截断边界时泄漏前缀。 */
function redactTestSecrets(text: string, key: string | null): string {
  let out = text;
  out = out.replace(/([?&](?:key|api_key|api-key)=)[^&\s"']*/gi, "$1***");
  out = out.replace(
    /((?:authorization|x-api-key|api-key)\s*[:=]\s*)(?:Bearer\s+)?[^\s"',}]+/gi,
    "$1***",
  );
  out = out.replace(/(Bearer\s+)[^\s"',}]+/gi, "$1***");
  if (key !== null && key !== "") out = out.split(key).join("***");
  return out;
}

function truncateError(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 错误文本脱敏：去掉 key 原文与查询串/头里的凭据。 */
function sanitizeTestError(text: string, key: string | null): string {
  return truncateError(redactTestSecrets(text.trim(), key), 300);
}

function buildTestUrl(
  api: ProviderApi,
  baseUrl: string,
  modelId: string,
  key: string | null,
): URL {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new HttpError(400, "validation-failed", "Base URL 不是合法的 URL");
  }
  assertSafeProviderUrl(url);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.hash = "";

  switch (api) {
    case "openai-completions":
      url.pathname = `${basePath}/chat/completions`;
      return url;
    case "openai-responses":
    case "azure-openai-responses":
      url.pathname = `${basePath}/responses`;
      return url;
    case "anthropic-messages":
      url.pathname = `${basePath}/messages`;
      return url;
    case "google-generative-ai":
      url.pathname = `${basePath}/models/${encodeURIComponent(modelId)}:generateContent`;
      if (key !== null) url.searchParams.set("key", key);
      return url;
  }
}

function buildTestBody(api: ProviderApi, modelId: string): unknown {
  switch (api) {
    case "openai-completions":
      return {
        model: modelId,
        messages: [{ role: "user", content: TEST_MODEL_PROMPT }],
        max_tokens: TEST_MODEL_MAX_TOKENS,
        stream: false,
      };
    case "openai-responses":
    case "azure-openai-responses":
      return {
        model: modelId,
        input: TEST_MODEL_PROMPT,
        max_output_tokens: TEST_MODEL_MAX_TOKENS,
      };
    case "anthropic-messages":
      return {
        model: modelId,
        max_tokens: TEST_MODEL_MAX_TOKENS,
        messages: [{ role: "user", content: TEST_MODEL_PROMPT }],
      };
    case "google-generative-ai":
      return {
        contents: [{ parts: [{ text: TEST_MODEL_PROMPT }] }],
        generationConfig: { maxOutputTokens: TEST_MODEL_MAX_TOKENS },
      };
  }
}

/** 从各协议的响应里取第一段文本；拼合同一响应里的多段文本。 */
function extractTestReply(api: ProviderApi, data: unknown): string {
  if (!isRecord(data)) return "";
  const collect = (value: unknown): string => (typeof value === "string" ? value : "");

  switch (api) {
    case "openai-completions": {
      if (!Array.isArray(data.choices)) return "";
      const first = data.choices[0];
      if (!isRecord(first) || !isRecord(first.message)) return "";
      return collect(first.message.content);
    }
    case "openai-responses":
    case "azure-openai-responses": {
      if (!Array.isArray(data.output)) return "";
      const parts: string[] = [];
      for (const item of data.output) {
        if (!isRecord(item) || !Array.isArray(item.content)) continue;
        for (const piece of item.content) {
          if (isRecord(piece)) parts.push(collect(piece.text));
        }
      }
      return parts.join("");
    }
    case "anthropic-messages": {
      if (!Array.isArray(data.content)) return "";
      const parts: string[] = [];
      for (const item of data.content) {
        if (isRecord(item)) parts.push(collect(item.text));
      }
      return parts.join("");
    }
    case "google-generative-ai": {
      if (!Array.isArray(data.candidates)) return "";
      const first = data.candidates[0];
      if (!isRecord(first) || !isRecord(first.content)) return "";
      if (!Array.isArray(first.content.parts)) return "";
      const parts: string[] = [];
      for (const piece of first.content.parts) {
        if (isRecord(piece)) parts.push(collect(piece.text));
      }
      return parts.join("");
    }
  }
}

/** 上游错误响应里的可读原因；非 JSON 原文先脱敏再截断。 */
function upstreamErrorMessage(text: string, key: string | null): string {
  try {
    const data = JSON.parse(text) as unknown;
    if (isRecord(data)) {
      if (isRecord(data.error) && typeof data.error.message === "string") {
        return data.error.message;
      }
      if (typeof data.message === "string") return data.message;
    }
  } catch {
    // 非 JSON 响应，按原文处理。
  }
  return truncateError(redactTestSecrets(text.trim(), key), 200);
}

/**
 * 由 m-pi 服务直接向供应商发一次最小请求，验证 endpoint、key 与 model 能响应。
 *
 * 只读连接信息，不写盘；失败统一返回 `{ ok: false, error }`，错误文本不含
 * API Key 与带 `?key=` 的完整 URL。超时默认 30 秒。
 */
export async function testProviderModel(
  provider: ProviderConfig,
  modelId: string,
  options: TestProviderModelOptions = {},
): Promise<TestModelResponse> {
  const { api, baseUrl } = provider;
  const env = options.env ?? process.env;
  const key = resolveApiKey(provider.apiKey, env);
  if (provider.apiKey !== undefined && provider.apiKey !== "" && key.value === null) {
    return {
      ok: false,
      model: modelId,
      error: key.warning ?? "API Key 无法解析",
    };
  }
  if (modelId.trim() === "") {
    return { ok: false, model: modelId, error: "模型 ID 不能为空" };
  }

  let url: URL;
  let requestBody: unknown;
  try {
    url = buildTestUrl(api, baseUrl, modelId, key.value);
    requestBody = buildTestBody(api, modelId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "测试请求参数不合法";
    return { ok: false, model: modelId, error: sanitizeTestError(message, key.value) };
  }

  const headers = { ...buildHeaders(api, key.value), "content-type": "application/json" };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? TEST_MODEL_TIMEOUT_MS;
  const started = Date.now();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TestTimeoutError());
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        redirect: "manual",
        signal: controller.signal,
      }),
      timeout,
    ]);

    if (response.status >= 300 && response.status < 400) {
      throw new Error("上游返回重定向，已拒绝跟随");
    }
    const text = await readLimited(response, PROVIDER_MAX_BYTES);
    if (!response.ok) {
      const detail = upstreamErrorMessage(text, key.value);
      throw new Error(
        `上游返回 HTTP ${response.status}${detail === "" ? "" : `：${detail}`}`,
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      throw new Error("上游响应不是合法 JSON");
    }
    const reply = extractTestReply(api, data);
    if (reply === "") throw new Error("响应中没有可读取的文本内容");
    return { ok: true, reply, latencyMs: Date.now() - started, model: modelId };
  } catch (error) {
    const message = error instanceof TestTimeoutError || controller.signal.aborted
      ? "测试超时"
      : error instanceof Error && error.message !== ""
        ? error.message
        : "测试请求失败";
    return { ok: false, model: modelId, error: sanitizeTestError(message, key.value) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
