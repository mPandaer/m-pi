import { FETCH_MODELS_LIMIT, identityThinkingLevels, MODEL_COST_FIELDS } from "../../shared/providers.js";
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
import { CATALOG_FIELDS, canonicalThinkingLevels, readCatalogCost, type CatalogLookup, type CatalogModel, type ModelCatalog } from "./catalog.js";
import { normalizeModelId } from "./normalize.js";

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
  piCatalog?: ModelCatalog;
  modelsDevCatalog?: ModelCatalog;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface FetchModelsResult {
  models: FetchedModel[];
  warnings: string[];
}

export interface ParsedModelRow {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  thinkingLevels?: string[];
  cost?: ModelCost;
  /** false 表示 embed/rerank/图像/视频/音频，UI 默认不勾选 */
  chat: boolean;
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
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.trunc(value);
}

function supportsClientVersion(api: ProviderApi): boolean {
  return api.startsWith("openai-") || api.startsWith("azure-");
}

/** 统一拼成 `{baseUrl}/models`；除 `client_version` 外保留原有参数（如 Azure 的 `api-version`）。 */
export function buildModelsUrl(
  api: ProviderApi,
  baseUrl: string,
  key: string | null,
  options?: { clientVersion?: boolean },
): URL {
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
  if (options?.clientVersion && supportsClientVersion(api)) {
    url.searchParams.set("client_version", "pi");
  } else if (url.searchParams.has("client_version")) {
    url.searchParams.delete("client_version");
  }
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

function modelItems(data: unknown): { items: unknown[]; container: "data" | "models" } | undefined {
  if (!isRecord(data)) return undefined;
  if (Array.isArray(data.data) && data.data.length > 0) return { items: data.data, container: "data" };
  if (Array.isArray(data.models)) return { items: data.models, container: "models" };
  if (Array.isArray(data.data)) return { items: data.data, container: "data" };
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
}

function readInput(value: unknown): ParsedModelRow["input"] {
  const input = new Set(stringList(value).filter(
    (item): item is "text" | "image" => item === "text" || item === "image",
  ));
  return input.size > 0 ? [...input] : undefined;
}

const NON_CHAT_TYPES = new Set([
  "embedding", "embeddings", "rerank", "image", "video", "audio", "transcription",
]);

function readThinkingLevels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const levels = canonicalThinkingLevels(value.map((item) => isRecord(item) ? item.effort : item));
  return levels.length > 0 ? levels : undefined;
}

function readPrice(value: unknown, scale = 1): number | undefined {
  const number = typeof value === "number" ? value : Number(nonEmptyString(value));
  const price = number * scale;
  return Number.isFinite(price) && price >= 0 ? price : undefined;
}

function readModelCost(item: Record<string, unknown>): ModelCost | undefined {
  const pricing = isRecord(item.pricing) ? item.pricing : {};
  const cost = isRecord(item.cost) ? item.cost : {};
  // CLIProxyAPI 的 input/output/cache_* 已按百万 token 计价；OpenRouter 的别名按单 token 计价。
  const input = readPrice(pricing.input) ?? readPrice(pricing.prompt, 1e6) ?? readPrice(cost.input);
  const output = readPrice(pricing.output) ?? readPrice(pricing.completion, 1e6) ?? readPrice(cost.output);
  const cacheRead = readPrice(pricing.cache_read)
    ?? readPrice(pricing.input_cache_read, 1e6) ?? readPrice(cost.cacheRead);
  const cacheWrite = readPrice(pricing.cache_write)
    ?? readPrice(pricing.input_cache_write, 1e6) ?? readPrice(cost.cacheWrite);
  return readCatalogCost({ input, output, cacheRead, cacheWrite });
}

function parseModelItems(items: unknown[], allowNameId = false): ParsedModelRow[] {
  const models: ParsedModelRow[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isRecord(item)) continue;
    // 仅 Gemini 的 models[] 用 name 存资源路径；其余仍只作为显示名。
    const rawId = nonEmptyString(item.id) ?? nonEmptyString(item.slug) ?? nonEmptyString(item.model)
      ?? (allowNameId ? nonEmptyString(item.name) : undefined);
    if (rawId === undefined) continue;
    const id = rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId;
    if (nonEmptyString(id) === undefined || seen.has(id)) continue;
    seen.add(id);

    const outputs = stringList(item.output_modalities);
    const nonChat = [item.type, item.kind].some(
      (value) => typeof value === "string" && NON_CHAT_TYPES.has(value),
    ) || (outputs.length > 0 && !outputs.includes("text"));
    const row: ParsedModelRow = { id, chat: !nonChat };
    const name = [item.display_name, item.displayName, item.name]
      .map(nonEmptyString).find((value) => value !== undefined && value !== id && value !== rawId);
    if (name !== undefined) row.name = name;

    const contextWindow = positiveInteger(item.context_window) ?? positiveInteger(item.context_length)
      ?? positiveInteger(item.max_context_window) ?? positiveInteger(item.max_input_tokens)
      ?? positiveInteger(item.inputTokenLimit);
    if (contextWindow !== undefined) row.contextWindow = contextWindow;
    const maxTokens = positiveInteger(item.max_output_tokens) ?? positiveInteger(item.max_tokens)
      ?? positiveInteger(item.max_completion_tokens)
      ?? positiveInteger(isRecord(item.top_provider) ? item.top_provider.max_completion_tokens : undefined)
      ?? positiveInteger(item.outputTokenLimit);
    if (maxTokens !== undefined) row.maxTokens = maxTokens;

    const input = readInput(item.input_modalities)
      ?? readInput(isRecord(item.architecture) ? item.architecture.input_modalities : undefined)
      ?? readInput(isRecord(item.modalities) ? item.modalities.input : undefined);
    if (input !== undefined) row.input = input;

    const reportedLevels = readThinkingLevels(item.reasoning_levels);
    const supportedLevels = identityThinkingLevels(readThinkingLevels(item.supported_reasoning_levels));
    const thinkingLevels = supportedLevels.length > 0 ? supportedLevels : identityThinkingLevels(reportedLevels);
    if (thinkingLevels.length > 0) row.thinkingLevels = thinkingLevels;
    const capability = isRecord(item.capabilities) ? item.capabilities.reasoning : undefined;
    const supportsReasoning = reportedLevels !== undefined
      || (Array.isArray(item.supported_reasoning_levels) && item.supported_reasoning_levels.length > 0);
    const reasoning = [item.reasoning, capability, supportsReasoning ? true : undefined, item.supports_reasoning]
      .find((value): value is boolean => typeof value === "boolean");
    if (reasoning !== undefined) row.reasoning = reasoning;

    const cost = readModelCost(item);
    if (cost !== undefined) row.cost = cost;
    models.push(row);
  }
  return models;
}

export function parseModelRows(data: unknown): ParsedModelRow[] {
  return parseModelItems(modelItems(data)?.items ?? []);
}

function applySources(
  raw: ParsedModelRow,
  pi: CatalogLookup | null,
  dev: CatalogLookup | null,
  warnings: string[],
): FetchedModel {
  for (const [label, hit] of [["pi 目录", pi], ["models.dev 目录", dev]] as const) {
    if (hit?.ambiguous) {
      warnings.push(`${label}中模型 ${raw.id} 的字段 ${hit.ambiguousFields.join("、")} 不一致，未采用该目录值`);
    }
  }

  const metadata: CatalogModel = {};
  const sources: Partial<Record<SourceField, SourceKind>> = {};
  let firstSource: SourceKind | undefined;

  const contextFromTag = positiveInteger(normalizeModelId(raw.id).windowFromTag);
  const layers: Array<[SourceKind, CatalogModel | undefined]> = [
    ["provider", { ...raw, contextWindow: raw.contextWindow ?? contextFromTag }],
    ["pi-catalog", pi?.values],
    ["models-dev", dev?.values],
    ["default", { contextWindow: PI_DEFAULT_CONTEXT_WINDOW, maxTokens: PI_DEFAULT_MAX_TOKENS }],
  ];
  function fill<Field extends Exclude<keyof CatalogModel, "cost">>(field: Field, values: CatalogModel, source: SourceKind): void {
    const value = values[field];
    if (value === undefined || metadata[field] !== undefined) return;
    metadata[field] = value;
    const sourceField: SourceField = field === "thinkingLevels" ? "thinkingLevelMap" : field;
    sources[sourceField] = source;
    firstSource ??= source;
  }
  for (const [source, values] of layers) {
    if (values === undefined) continue;
    for (const field of CATALOG_FIELDS) {
      if (field === "thinkingLevels") {
        const thinkingLevels = identityThinkingLevels(values.thinkingLevels);
        if (thinkingLevels.length > 0) fill(field, { thinkingLevels }, source);
        continue;
      }
      if (field !== "cost") {
        fill(field, values, source);
        continue;
      }
      for (const component of MODEL_COST_FIELDS) {
        const price = values.cost?.[component];
        if (price === undefined || metadata.cost?.[component] !== undefined) continue;
        (metadata.cost ??= {})[component] = price;
        sources[`cost.${component}`] = source;
        firstSource ??= source;
      }
    }
  }

  return {
    id: raw.id,
    chat: raw.chat,
    ...(raw.name === undefined ? {} : { name: raw.name }),
    ...metadata,
    sources,
    source: sources.contextWindow ?? firstSource ?? "default",
  };
}

/**
 * 拉取供应商的模型列表，并合并四层来源（供应商 > pi 目录 > models.dev > pi 默认）。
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

  async function readModelsList(
    api: ProviderApi,
    baseUrl: string,
    key: string | null,
    fetchImpl: typeof fetch,
  ): Promise<{ rows: ParsedModelRow[]; variant: "client-version" | "plain" }> {
    const plain = buildModelsUrl(api, baseUrl, key);
    const headers = buildHeaders(api, key);

    async function readVariant(url: URL): Promise<{ rows: ParsedModelRow[]; reason?: string }> {
      const data = await requestJson(url, headers, fetchImpl);
      const list = modelItems(data);
      if (list === undefined) return { rows: [], reason: "上游响应缺少 data 或 models 数组" };
      const rows = parseModelItems(list.items, api === "google-generative-ai" && list.container === "models");
      return rows.length === 0 ? { rows, reason: "供应商没返回模型" } : { rows };
    }

    if (supportsClientVersion(api)) {
      const rich = buildModelsUrl(api, baseUrl, key, { clientVersion: true });
      let reason: string | undefined;
      try {
        const result = await readVariant(rich);
        if (result.reason === undefined) return { rows: result.rows, variant: "client-version" };
        reason = result.reason;
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode !== 502) throw error;
        reason = error.message;
      }
      warnings.push(`完整清单不可用（${reason}），已改用标准 /models`);
    }

    const { rows, reason } = await readVariant(plain);
    if (reason !== undefined) warnings.push(reason);
    return { rows, variant: "plain" };
  }

  const { rows } = await readModelsList(api, baseUrl.trim(), key.value, options.fetchImpl ?? globalThis.fetch);
  const models: FetchedModel[] = [];
  if (rows.length > FETCH_MODELS_LIMIT) warnings.push(`模型列表仅保留前 ${FETCH_MODELS_LIMIT} 条，已截断`);
  for (const raw of rows.slice(0, FETCH_MODELS_LIMIT)) {
    const [pi, dev] = await Promise.all([
      options.piCatalog?.lookup(raw.id),
      options.modelsDevCatalog?.lookup(raw.id),
    ]);
    models.push(applySources(raw, pi ?? null, dev ?? null, warnings));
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
