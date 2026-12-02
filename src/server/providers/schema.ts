import { MODEL_COST_FIELDS } from "../../shared/providers.js";
import type {
  ModelCost,
  ProviderApi,
  ProviderConfig,
  ProviderKind,
  ProviderModel,
  ProviderWrite,
  ValidationIssue,
} from "../../shared/providers.js";
import { BUILTIN_META, builtinMeta } from "./builtin-meta.js";
import type { PiCatalogProvider } from "./pi-catalog.js";

export const PROVIDER_APIS: readonly ProviderApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "azure-openai-responses",
];

export const DEFAULT_MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

/** 旧版保留的内置供应商标识。 */
export const CORE_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "xai",
  "groq",
  "mistral",
  "openrouter",
  "deepseek",
  "zai",
  "qwen",
  "moonshot",
  "together",
  "fireworks",
  "cerebras",
]);

const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);


export const BUILTIN_OVERRIDE_KEYS = ["apiKey", "baseUrl", "name"] as const;
const PROVIDER_FORM_KEYS = new Set(["name", "api", "baseUrl", "apiKey", "models"]);
const PROVIDER_ADVANCED_FORBIDDEN = [
  "name",
  "api",
  "baseUrl",
  "apiKey",
  "models",
  // 结构性键也不能藏进高级 JSON。
  "providers",
] as const;
const MODEL_FORM_KEYS = new Set([
  "id",
  "name",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "thinkingLevelMap",
  "advanced",
]);
const MODEL_ADVANCED_FORBIDDEN = [
  "id",
  "name",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "thinkingLevelMap",
] as const;

// 新自定义标识不能占用目录路由 /api/providers/builtin；已有条目允许保留。
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PROVIDER_ID_MAX_LENGTH = 64;
const MODEL_ID_MAX_LENGTH = 200;

/** 会污染对象原型或与原型属性混淆的保留标识。 */
const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

type UnknownRecord = Record<string, unknown>;

/** models.json 结构性错误；Task 4 的读写层复用该类型。 */
export class ModelsFileError extends Error {
  constructor(
    public readonly code: "invalid" = "invalid",
    message = "models.json 不是有效的配置对象",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ModelsFileError";
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

interface NormalizeOptions {
  managed: boolean;
  isTakeoverReservedId?: (id: string) => boolean;
  kinds?: Readonly<Record<string, ProviderKind>>;
  builtinProviders?: ReadonlyMap<string, PiCatalogProvider>;
}

export interface NormalizeModelsFileResult {
  providers: ProviderConfig[];
  dropped: string[];
  overrides: string[];
  schema?: string;
}

/**
 * 把 models.json 归一化为 m-pi 建模的供应商列表。
 *
 * 已确认的内置条目在接管时保留覆盖字段、列出丢弃的额外字段；
 * 无身份记录、也未被目录识别的保留 id 按 V1 整条进入 `overrides`。
 */
export function normalizeModelsFile(
  parsed: unknown,
  options: NormalizeOptions,
): NormalizeModelsFileResult {
  if (!isRecord(parsed)) {
    throw new ModelsFileError("invalid", "models.json 顶层必须是对象");
  }
  const rawProviders = parsed.providers;
  if (!isRecord(rawProviders)) {
    throw new ModelsFileError("invalid", "models.json 的 providers 必须是对象");
  }

  const dropped: string[] = [];
  const overrides: string[] = [];
  const providers: ProviderConfig[] = [];

  for (const [id, rawProvider] of Object.entries(rawProviders)) {
    const kind = resolveProviderKind(id, options.kinds, options.builtinProviders);
    if (kind !== "builtin" && !Object.hasOwn(options.kinds ?? {}, id) && options.isTakeoverReservedId?.(id)) {
      overrides.push(id);
      continue;
    }
    if (!isRecord(rawProvider)) {
      dropped.push(`providers.${id}`);
      continue;
    }
    providers.push(kind === "builtin"
      ? normalizeBuiltinProvider(id, rawProvider, options, dropped)
      : normalizeProvider(id, rawProvider, options.managed, dropped));
  }

  if (!options.managed) {
    for (const key of Object.keys(parsed)) {
      if (key !== "$schema" && key !== "$m-pi" && key !== "providers") {
        dropped.push(key);
      }
    }
  }

  const schema = typeof parsed.$schema === "string" ? parsed.$schema : undefined;
  return schema === undefined
    ? { providers, dropped, overrides }
    : { providers, dropped, overrides, schema };
}

export function resolveProviderKind(
  id: string,
  kinds: Readonly<Record<string, ProviderKind>> | undefined,
  builtinProviders: ReadonlyMap<string, PiCatalogProvider> | undefined,
): ProviderKind {
  const kind = kinds !== undefined && Object.hasOwn(kinds, id) ? kinds[id] : undefined;
  return kind ?? (builtinProviders?.has(id) ? "builtin" : "custom");
}

function normalizeBuiltinProvider(
  id: string,
  raw: UnknownRecord,
  options: NormalizeOptions,
  dropped: string[],
): ProviderConfig {
  const firstChat = options.builtinProviders?.get(id)?.models[0];
  const provider: ProviderConfig = {
    id,
    kind: "builtin",
    api: (typeof raw.api === "string" ? raw.api : firstChat?.api ?? "") as ProviderApi,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : firstChat?.baseUrl ?? "",
    name: typeof raw.name === "string" ? raw.name : builtinMeta(id).name,
    models: [],
  };
  if (typeof raw.apiKey === "string") provider.apiKey = raw.apiKey;
  const entries = Object.entries(raw).filter(([key]) => !BUILTIN_OVERRIDE_KEYS.some((field) => field === key));
  if (options.managed && entries.length > 0) provider.advanced = Object.fromEntries(entries);
  if (!options.managed) {
    for (const [key] of entries) dropped.push(`providers.${id}.${key}`);
  }
  return provider;
}

function normalizeProvider(
  id: string,
  raw: UnknownRecord,
  managed: boolean,
  dropped: string[],
): ProviderConfig {
  const provider: ProviderConfig = {
    id,
    kind: "custom",
    api: typeof raw.api === "string" ? raw.api as ProviderApi : "" as ProviderApi,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
    models: [],
  };
  if (typeof raw.name === "string") provider.name = raw.name;
  if (typeof raw.apiKey === "string") provider.apiKey = raw.apiKey;

  if (Array.isArray(raw.models)) {
    raw.models.forEach((rawModel, index) => {
      if (!isRecord(rawModel)) {
        dropped.push(`providers.${id}.models[${index}]`);
        return;
      }
      provider.models.push(normalizeModel(id, rawModel, index, managed, dropped));
    });
  } else if (raw.models !== undefined) {
    dropped.push(`providers.${id}.models`);
  }

  const advanced: UnknownRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    if (PROVIDER_FORM_KEYS.has(key)) continue;
    if (managed) {
      advanced[key] = value;
    } else {
      dropped.push(`providers.${id}.${key}`);
    }
  }
  if (managed && Object.keys(advanced).length > 0) {
    provider.advanced = advanced;
  }

  return provider;
}

function normalizeModel(
  providerId: string,
  raw: UnknownRecord,
  index: number,
  managed: boolean,
  dropped: string[],
): ProviderModel {
  const path = `providers.${providerId}.models[${index}]`;
  const dropMalformed = (key: string): void => {
    if (!managed) dropped.push(`${path}.${key}`);
  };
  const model: ProviderModel = {
    id: typeof raw.id === "string" ? raw.id : "",
  };
  if (raw.id !== undefined && typeof raw.id !== "string") dropMalformed("id");
  if (raw.name !== undefined) {
    if (typeof raw.name === "string") model.name = raw.name;
    else dropMalformed("name");
  }
  if (raw.reasoning !== undefined) {
    if (typeof raw.reasoning === "boolean") model.reasoning = raw.reasoning;
    else dropMalformed("reasoning");
  }
  if (raw.input !== undefined) {
    if (Array.isArray(raw.input)) model.input = raw.input as Array<"text" | "image">;
    else dropMalformed("input");
  }
  if (raw.contextWindow !== undefined) {
    if (typeof raw.contextWindow === "number") model.contextWindow = raw.contextWindow;
    else dropMalformed("contextWindow");
  }
  if (raw.maxTokens !== undefined) {
    if (typeof raw.maxTokens === "number") model.maxTokens = raw.maxTokens;
    else dropMalformed("maxTokens");
  }
  const cost = normalizeCost(raw.cost);
  if (cost !== undefined) {
    if (Object.keys(cost.cost).length > 0) model.cost = cost.cost;
    if (!managed) {
      for (const field of cost.malformed) dropped.push(`${path}.cost.${field}`);
    }
  } else if (raw.cost !== undefined) {
    dropMalformed("cost");
  }
  const thinkingLevelMap = normalizeThinkingLevelMap(raw.thinkingLevelMap);
  if (thinkingLevelMap !== undefined) model.thinkingLevelMap = thinkingLevelMap;
  else if (raw.thinkingLevelMap !== undefined) dropMalformed("thinkingLevelMap");

  const advanced: UnknownRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    if (MODEL_FORM_KEYS.has(key)) continue;
    if (managed) {
      advanced[key] = value;
    } else {
      dropped.push(`${path}.${key}`);
    }
  }
  if (managed && Object.keys(advanced).length > 0) {
    model.advanced = advanced;
  }

  return model;
}

interface NormalizedCost {
  cost: ModelCost;
  /** 存在但不是非负数字的字段，供接管试运行提示。 */
  malformed: Array<(typeof MODEL_COST_FIELDS)[number]>;
}

function normalizeCost(value: unknown): NormalizedCost | undefined {
  if (!isRecord(value)) return undefined;
  const present = MODEL_COST_FIELDS.some((field) => Object.hasOwn(value, field));
  if (!present) return undefined;

  const cost: ModelCost = {};
  const malformed: NormalizedCost["malformed"] = [];
  for (const field of MODEL_COST_FIELDS) {
    const entry = value[field];
    if (isNonNegativeNumber(entry)) {
      cost[field] = entry;
    } else if (Object.hasOwn(value, field)) {
      malformed.push(field);
    }
  }
  return { cost, malformed };
}

function normalizeThinkingLevelMap(
  value: unknown,
): Record<string, string | null> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && typeof entry !== "string") return undefined;
    result[key] = entry;
  }
  return result;
}

/**
 * 序列化为 m-pi 管理的 models.json 文本。
 * 先写表单字段，再浅合并 `advanced`；调用方负责保证两者不冲突。
 */
export function serializeModelsFile(
  providers: readonly ProviderWrite[],
  schema: string = DEFAULT_MODELS_SCHEMA_URL,
  builtinPassThrough: ReadonlyMap<string, UnknownRecord> = new Map(),
): string {
  // 空原型：非法标识（如 constructor）不能改写对象原型。
  const providerMap: Record<string, unknown> = Object.create(null);
  for (const provider of providers) {
    providerMap[provider.id] = provider.kind === "builtin"
      ? serializeBuiltinProvider(provider, builtinPassThrough.get(provider.id))
      : serializeProvider(provider);
  }
  const document = {
    "$schema": schema,
    "$m-pi": { managed: true, version: 1 },
    providers: providerMap,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

function serializeBuiltinProvider(provider: ProviderWrite, original?: UnknownRecord): UnknownRecord {
  const body: UnknownRecord = { ...original };
  for (const key of BUILTIN_OVERRIDE_KEYS) {
    const value = provider[key];
    if (value === "") delete body[key];
    else if (value !== undefined) body[key] = value;
  }
  return body;
}

function serializeProvider(provider: ProviderConfig): UnknownRecord {
  const body: UnknownRecord = Object.create(null);
  if (provider.name !== undefined) body.name = provider.name;
  body.baseUrl = provider.baseUrl;
  body.api = provider.api;
  if (provider.apiKey !== undefined) body.apiKey = provider.apiKey;
  body.models = provider.models.map(serializeModel);
  if (provider.advanced !== undefined) Object.assign(body, provider.advanced);
  return body;
}

function serializeModel(model: ProviderModel): UnknownRecord {
  const body: UnknownRecord = Object.create(null);
  body.id = model.id;
  if (model.name !== undefined) body.name = model.name;
  if (model.reasoning !== undefined) body.reasoning = model.reasoning;
  if (model.input !== undefined) body.input = model.input;
  if (model.contextWindow !== undefined) body.contextWindow = model.contextWindow;
  if (model.maxTokens !== undefined) body.maxTokens = model.maxTokens;
  if (hasModelCost(model.cost)) {
    // pi 的自定义模型定义要求四项齐全；缺失项只在这个写盘边界补零。
    body.cost = Object.fromEntries(MODEL_COST_FIELDS.map((field) => [field, model.cost?.[field] ?? 0]));
  }
  if (model.thinkingLevelMap !== undefined) body.thinkingLevelMap = model.thinkingLevelMap;
  if (model.advanced !== undefined) Object.assign(body, model.advanced);
  return body;
}

/** 小写、非 `[a-z0-9._-]` 变 `-`、去首尾 `-`、截断 64。 */
export function slugifyProviderName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PROVIDER_ID_MAX_LENGTH);
}

/** 自定义标识不能占用已登记或由 pi 内置目录确认的标识。 */
export function isBuiltinIdForCustomValidation(
  id: string,
  kinds: Readonly<Record<string, ProviderKind>> | undefined,
  builtinProviders: ReadonlyMap<string, PiCatalogProvider> | undefined,
): boolean {
  return (kinds !== undefined && Object.hasOwn(kinds, id) && kinds[id] === "builtin")
    || Object.hasOwn(BUILTIN_META, id) || builtinProviders?.has(id) === true;
}

export interface ValidateProviderOptions {
  reservedIds: ReadonlySet<string>;
  existingIds: ReadonlySet<string>;
  currentId?: string;
  kinds?: Readonly<Record<string, ProviderKind>>;
  builtinProviders?: ReadonlyMap<string, PiCatalogProvider>;
  /** 更新时空字符串可以清除已有的名称、地址覆盖。 */
  updatingBuiltin?: boolean;
}

export function validateBuiltinApiKey(value: unknown): ValidationIssue[] {
  return typeof value === "string" && value.trim() !== "" ? [] : [{
    level: "error", path: "apiKey", message: "内置供应商的 API Key 不能为空；如需清除，请用「移除配置」",
  }];
}

export function validateBuiltinWriteKeys(provider: ProviderWrite): ValidationIssue[] {
  const allowed = new Set<string>(["id", "kind", ...BUILTIN_OVERRIDE_KEYS]);
  return Object.keys(provider).filter((key) => !allowed.has(key)).map((path) => ({
    level: "error", path, message: "内置供应商仅发送 id、kind 和需要修改的 apiKey、baseUrl、name",
  }));
}

/** 保存前的本地校验；返回空数组表示可以写入。 */
export function validateProviderConfig(
  provider: ProviderWrite,
  options: ValidateProviderOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const error = (path: string, message: string): void => {
    issues.push({ level: "error", path, message });
  };
  const warning = (path: string, message: string): void => {
    issues.push({ level: "warning", path, message });
  };

  validateProviderId(provider, options, error);
  if (provider.kind !== undefined && provider.kind !== "builtin" && provider.kind !== "custom") {
    error("kind", "供应商类型必须是 builtin 或 custom");
  }
  if (provider.kind === "builtin") {
    if (options.builtinProviders === undefined) error("id", "pi 内置目录不可用");
    else if (!options.builtinProviders.has(provider.id)) error("id", "pi 内置目录中没有该供应商");
    issues.push(...validateBuiltinApiKey(provider.apiKey));
    if (provider.name !== "" || !options.updatingBuiltin) validateProviderName(provider, error);
    if (provider.baseUrl !== undefined && (provider.baseUrl !== "" || !options.updatingBuiltin)) {
      validateBaseUrl(provider.baseUrl, error);
    }
    issues.push(...validateBuiltinWriteKeys(provider));
    return issues;
  }
  validateProviderName(provider, error);
  validateBaseUrl(provider.baseUrl, error);
  if (!PROVIDER_APIS.includes(provider.api)) {
    error("api", "协议不在支持列表内");
  }
  validateModels(provider.models, error, warning);
  validateAdvanced(provider.advanced, "advanced", PROVIDER_ADVANCED_FORBIDDEN, error);

  return issues;
}

type ErrorFn = (path: string, message: string) => void;
type WarningFn = (path: string, message: string) => void;

function validateProviderId(
  provider: ProviderWrite,
  options: ValidateProviderOptions,
  error: ErrorFn,
): void {
  const id = provider.id;
  if (typeof id !== "string" || id.length === 0) {
    error("id", "标识不能为空");
    return;
  }
  if (id.length > PROVIDER_ID_MAX_LENGTH) {
    error("id", `标识最长 ${PROVIDER_ID_MAX_LENGTH} 个字符`);
    return;
  }
  if (!PROVIDER_ID_PATTERN.test(id)) {
    error("id", "标识只能包含小写字母、数字、点、下划线和连字符，且必须以字母或数字开头");
    return;
  }
  if (RESERVED_PROVIDER_IDS.has(id)) {
    error("id", "标识不能使用保留字");
    return;
  }
  if (provider.kind !== "builtin") {
    if (id === "builtin" && !options.existingIds.has(id)) {
      error("id", "标识 builtin 保留给内置目录路径 /api/providers/builtin");
      return;
    }
    const recordedCustom = id === options.currentId && options.existingIds.has(id)
      && options.kinds?.[id] === "custom";
    if (!recordedCustom && isBuiltinIdForCustomValidation(id, options.kinds, options.builtinProviders)) {
      error("id", "该标识属于 pi 内置供应商，请用「添加内置供应商」");
      return;
    }
    if (!recordedCustom && options.reservedIds.has(id)) {
      error("id", "该标识已被内置或扩展供应商占用");
      return;
    }
  }
  if (id !== options.currentId && options.existingIds.has(id)) {
    error("id", "已存在同名供应商");
  }
}

function validateProviderName(provider: Pick<ProviderWrite, "name">, error: ErrorFn): void {
  if (provider.name === undefined) return;
  if (typeof provider.name !== "string" || provider.name.length === 0
    || provider.name.length > 100) {
    error("name", "名称长度必须在 1 到 100 个字符之间");
  }
}

function validateBaseUrl(baseUrl: string, error: ErrorFn): void {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    error("baseUrl", "Base URL 不能为空");
    return;
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    error("baseUrl", "Base URL 必须是合法的绝对地址");
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    error("baseUrl", "Base URL 只支持 http 或 https");
    return;
  }
  if (url.host === "") {
    error("baseUrl", "Base URL 必须包含主机名");
    return;
  }
  if (url.username !== "" || url.password !== "") {
    error("baseUrl", "Base URL 不能包含用户名或密码");
  }
  if (url.hash !== "") {
    error("baseUrl", "Base URL 不能包含片段（#）");
  }
}

function validateModels(
  models: ProviderModel[],
  error: ErrorFn,
  warning: WarningFn,
): void {
  if (!Array.isArray(models)) {
    error("models", "模型列表必须是数组");
    return;
  }
  const seen = new Set<string>();
  models.forEach((model, index) => {
    const path = `models[${index}]`;
    if (!isRecord(model)) {
      error(path, "模型配置必须是对象");
      return;
    }
    validateModelId(model, path, seen, error);
    checkPositiveInteger(model.contextWindow, `${path}.contextWindow`, "上下文窗口", error);
    checkPositiveInteger(model.maxTokens, `${path}.maxTokens`, "最大输出", error);
    if (typeof model.contextWindow === "number" && typeof model.maxTokens === "number"
      && model.maxTokens > model.contextWindow) {
      warning(`${path}.maxTokens`, "最大输出大于上下文窗口");
    }
    validateInput(model.input, `${path}.input`, error);
    validateCost(model.cost, `${path}.cost`, error);
    validateThinkingLevelMap(model.thinkingLevelMap, `${path}.thinkingLevelMap`, error);
    validateAdvanced(model.advanced, `${path}.advanced`, MODEL_ADVANCED_FORBIDDEN, error);
  });
}

function validateModelId(
  model: ProviderModel,
  path: string,
  seen: Set<string>,
  error: ErrorFn,
): void {
  const id: unknown = model.id;
  if (typeof id !== "string" || id.trim().length === 0) {
    error(`${path}.id`, "模型标识不能为空");
    return;
  }
  if (id.length > MODEL_ID_MAX_LENGTH) {
    error(`${path}.id`, `模型标识最长 ${MODEL_ID_MAX_LENGTH} 个字符`);
  }
  if (seen.has(id)) {
    error(`${path}.id`, "模型标识在供应商内重复");
  }
  seen.add(id);
}

function checkPositiveInteger(
  value: unknown,
  path: string,
  label: string,
  error: ErrorFn,
): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    error(path, `${label}必须是正整数`);
  }
}

function validateInput(value: unknown, path: string, error: ErrorFn): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0) {
    error(path, "输入类型必须是非空数组");
    return;
  }
  if (value.some((item) => item !== "text" && item !== "image")) {
    error(path, "输入类型只能包含 text 或 image");
  }
}

export function hasModelCost(cost: ModelCost | undefined): boolean {
  return cost !== undefined && MODEL_COST_FIELDS.some((field) => Object.hasOwn(cost, field));
}

function validateCost(value: unknown, path: string, error: ErrorFn): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    error(path, "价格必须是对象");
    return;
  }
  for (const [field, price] of Object.entries(value)) {
    if (!MODEL_COST_FIELDS.some((supported) => supported === field)) {
      error(`${path}.${field}`, "未知价格字段");
    } else if (typeof price !== "number" || !Number.isFinite(price)) {
      error(`${path}.${field}`, "价格字段不是数字");
    } else if (price < 0) {
      error(`${path}.${field}`, "价格不能为负数");
    }
  }
}

function validateThinkingLevelMap(value: unknown, path: string, error: ErrorFn): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    error(path, "思考档位映射必须是对象");
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!THINKING_LEVELS.has(key)) {
      error(`${path}.${key}`, "不支持的思考档位");
    }
    if (entry !== null && typeof entry !== "string") {
      error(`${path}.${key}`, "思考档位映射值必须是字符串或 null");
    }
  }
}

function validateAdvanced(
  value: unknown,
  path: string,
  forbidden: readonly string[],
  error: ErrorFn,
): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    error(path, "高级 JSON 必须是对象");
    return;
  }
  for (const key of forbidden) {
    if (key in value) {
      error(`${path}.${key}`, `高级 JSON 不能覆盖表单字段 ${key}`);
    }
  }
}
