/** pi `models.json` 支持的供应商协议。 */
export type ProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai"
  | "azure-openai-responses";

export const MODEL_COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type ModelCostField = (typeof MODEL_COST_FIELDS)[number];
export type ModelCost = Partial<Record<ModelCostField, number>>;

/** 拉取后可按恒等映射写入的档位；off 交给 pi 默认。 */
const IDENTITY_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function identityThinkingLevels(levels: readonly unknown[] = []): string[] {
  return IDENTITY_THINKING_LEVELS.filter((level) => levels.includes(level));
}

export interface ProviderModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  thinkingLevelMap?: Record<string, string | null>;
  /** 未建模字段；序列化时浅合并回模型对象。 */
  advanced?: Record<string, unknown>;
}

export type ProviderKind = "builtin" | "custom";

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  name?: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey?: string;
  models: ProviderModel[];
  /** 未建模字段；序列化时浅合并回供应商对象。 */
  advanced?: Record<string, unknown>;
}

/** 内置供应商的写入请求不携带 pi 目录字段。 */
export interface BuiltinProviderWrite {
  id: string;
  kind: "builtin";
  name?: string;
  baseUrl?: string;
  apiKey?: string;
}

export type ProviderWrite = ProviderConfig | BuiltinProviderWrite;

export type ValidationIssueLevel = "error" | "warning";

export interface ValidationIssue {
  level: ValidationIssueLevel;
  /** 例如 `id`、`baseUrl`、`models[0].input`、`advanced.baseUrl`。 */
  path: string;
  message: string;
}

/** 数值字段的来源，仅用于 UI 徽章，不写进 models.json。 */
export type SourceKind = "provider" | "pi-catalog" | "models-dev" | "default" | "manual";

export type CostSourceField = `cost.${ModelCostField}`;
export type SourceField = "contextWindow" | "maxTokens" | "input" | "reasoning" | "thinkingLevelMap"
  | CostSourceField | "cost"; // cost 仅兼容旧状态文件的整组来源。

export type ProviderSources = {
  [providerId: string]: {
    [modelId: string]: Partial<Record<SourceField, SourceKind>>;
  };
};

/** 拉取模型列表后归一化的模型，带主来源与逐字段来源。 */
export interface FetchedModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  chat?: boolean;
  thinkingLevels?: string[];
  source: SourceKind;
  sources?: Partial<Record<SourceField, SourceKind>>;
}

export type ProviderFileState = "absent" | "unmanaged" | "managed" | "drift" | "invalid";

export interface ProviderFileInfo {
  path: string;
  state: ProviderFileState;
  /** 当前文件内容哈希；文件不存在或无法读取时为 null。 */
  revision: string | null;
  /** `invalid` 时的错误信息（已脱敏）。 */
  error?: string;
}

export interface ExternalProvider {
  id: string;
  modelCount: number;
  name?: string;
}

export type BackupReason =
  | "takeover"
  | "save"
  | "overwrite-external"
  | "before-restore"
  | "failed-save";

export interface BackupInfo {
  name: string;
  createdAt: string;
  reason: BackupReason;
  size: number;
  /** 解析失败时为 null，UI 显示「无法解析」。 */
  modelCount: number | null;
}

export interface BuiltinCatalogSummary {
  id: string;
  name: string;
  auth: Array<"apiKey" | "subscription">;
  env?: string;
  requires?: string[];
  configured: boolean;
  available: boolean;
  modelCount: number;
  fromStore?: boolean;
}

export interface BuiltinCatalogDetail {
  id: string;
  models: Array<{
    id: string;
    name?: string;
    api: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: Array<"text" | "image">;
    reasoning?: boolean;
    thinkingLevels?: string[];
    cost?: ModelCost;
  }>;
}

export type BuiltinCatalogState =
  | { available: true; generatedAt?: string; storeCheckedAt?: string; providers: BuiltinCatalogSummary[] }
  | { available: false; reason: string };

export interface ProvidersResponse {
  file: ProviderFileInfo;
  providers: ProviderConfig[];
  external: ExternalProvider[];
  backups: BackupInfo[];
  /** 从 state 文件读，供重开页面后显示来源徽章。 */
  sources: ProviderSources;
  warnings?: string[];
  /** 只含摘要；模型清单由详情端点返回。 */
  builtinCatalog: BuiltinCatalogState;
}

export interface TakeoverPreview {
  file: ProviderFileInfo;
  /** 非空文件试运行的方案指纹，确认时与文件 revision 一起提交。 */
  planHash?: string;
  /** 接管时将丢弃的字段路径。 */
  dropped: string[];
  /** 整条被丢弃的内置/扩展供应商覆盖条目。 */
  overrides: string[];
}

export interface SaveResult {
  file: ProviderFileInfo;
  /** 非致命提示，例如凭据未在服务环境解析。 */
  warnings: string[];
  /** 运行中的会话 id；新配置对它们不立即生效。 */
  affectedSessions: string[];
}

export const FETCH_MODELS_LIMIT = 2000;

export interface FetchModelsRequest {
  api?: ProviderApi;
  baseUrl?: string;
  apiKey?: string;
  /** 已保存的供应商可以只传 id，服务端从当前文件读连接信息。 */
  providerId?: string;
}

export interface TestModelResponse {
  ok: boolean;
  reply?: string;
  latencyMs?: number;
  model?: string;
  error?: string;
}
