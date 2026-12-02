import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { identityThinkingLevels, MODEL_COST_FIELDS, type ModelCost, type CostSourceField } from "../../shared/providers.js";
import { normalizeModelId, THINKING_LEVEL_TAGS } from "./normalize.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";
/** models.dev 的 api.json 目前约 5.6 MB；给到 16 MiB 足够容纳增长。 */
export const MODELS_DEV_MAX_BYTES = 16 * 1024 * 1024;
export const MODELS_DEV_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MODELS_DEV_TIMEOUT_MS = 10_000;

export interface CatalogModel {
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  thinkingLevels?: string[];
  cost?: ModelCost;
}

export interface CatalogLookup {
  /** 只包含有唯一最高票且无供应商自相矛盾的字段。 */
  values: CatalogModel;
  ambiguous: boolean;
  /** 冲突的字段；调用方据此给出警告，不自动填这些字段。 */
  ambiguousFields: Array<Exclude<keyof CatalogModel, "cost"> | CostSourceField>;
}

export interface ModelCatalog {
  lookup(modelId: string): Promise<CatalogLookup | null>;
}

export interface ModelsDevCatalogOptions {
  cachePath: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  ttlMs?: number;
  url?: string;
}

export const CATALOG_FIELDS = [
  "contextWindow",
  "maxTokens",
  "input",
  "reasoning",
  "thinkingLevels",
  "cost",
] as const satisfies readonly (keyof CatalogModel)[];

type VoteField = CatalogLookup["ambiguousFields"][number];

export interface VoteAccumulator {
  add(field: keyof CatalogModel, vendor: string, value: unknown): void;
  finish(): CatalogLookup;
}

interface FieldVotes {
  byVendor: Map<string, unknown>;
  conflictingVendor: boolean;
}

interface CacheFile {
  fetchedAt: number;
  data: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.trunc(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

export function readCatalogCost(raw: Record<string, unknown>): ModelCost | undefined {
  const cost: ModelCost = {};
  for (const field of MODEL_COST_FIELDS) {
    const price = nonNegativeNumber(raw[field]);
    if (price !== undefined) cost[field] = price;
  }
  return Object.keys(cost).length > 0 ? cost : undefined;
}

export function canonicalThinkingLevels(levels: readonly unknown[]): string[] {
  return THINKING_LEVEL_TAGS.filter((level) => levels.includes(level));
}

function readInput(raw: unknown): Array<"text" | "image"> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const allowed = new Set<"text" | "image">();
  for (const value of raw) {
    if (value === "text" || value === "image") allowed.add(value);
  }
  return allowed.size === 0 ? undefined : [...allowed];
}

/** 把 models.dev 的一条模型记录转换成归一化字段。 */
function toCatalogModel(raw: Record<string, unknown>): CatalogModel {
  const model: CatalogModel = {};
  const limit = isRecord(raw.limit) ? raw.limit : {};
  const contextWindow = positiveInteger(limit.context);
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const maxTokens = positiveInteger(limit.output);
  if (maxTokens !== undefined) model.maxTokens = maxTokens;

  const modalities = isRecord(raw.modalities) ? raw.modalities : {};
  const input = readInput(modalities.input);
  if (input !== undefined) model.input = input;
  if (typeof raw.reasoning === "boolean") model.reasoning = raw.reasoning;
  const rawCost = isRecord(raw.cost) ? raw.cost : {};
  const cost = readCatalogCost({ ...rawCost, cacheRead: rawCost.cache_read, cacheWrite: rawCost.cache_write });
  if (cost !== undefined) model.cost = cost;
  return model;
}

/** 一个归一化 id 的逐字段投票。同一供应商的重复票不增加票数。 */
export function createVoteAccumulator(): VoteAccumulator {
  const fields = new Map<VoteField, FieldVotes>();
  function add(field: VoteField, vendor: string, ballot: unknown): void {
    if (ballot === undefined) return;
    let votes = fields.get(field);
    if (votes === undefined) {
      votes = { byVendor: new Map(), conflictingVendor: false };
      fields.set(field, votes);
    }
    if (!votes.byVendor.has(vendor)) {
      votes.byVendor.set(vendor, ballot);
    } else if (!isDeepStrictEqual(votes.byVendor.get(vendor), ballot)) {
      votes.conflictingVendor = true;
    }
  }
  return {
    add(field, vendor, value) {
      if (field === "cost") {
        if (!isRecord(value)) return;
        for (const component of MODEL_COST_FIELDS) add(`cost.${component}`, vendor, value[component]);
        return;
      }
      // 只对实际能投影到配置的档位计票。
      if (field === "thinkingLevels") {
        const levels = Array.isArray(value) ? identityThinkingLevels(value) : [];
        if (levels.length > 0) add(field, vendor, levels);
        return;
      }
      const ballot = field === "input" && Array.isArray(value)
        ? (["text", "image"] as const).filter((modality) => value.includes(modality))
        : value;
      add(field, vendor, ballot);
    },
    finish() {
      const values: Record<string, unknown> = {};
      const cost: Record<string, unknown> = {};
      const ambiguousFields: VoteField[] = [];
      for (const [field, votes] of fields) {
        if (votes.conflictingVendor) {
          ambiguousFields.push(field);
          continue;
        }
        const counts: Array<{ value: unknown; count: number }> = [];
        for (const value of votes.byVendor.values()) {
          const existing = counts.find((candidate) => isDeepStrictEqual(candidate.value, value));
          if (existing === undefined) counts.push({ value, count: 1 });
          else existing.count += 1;
        }
        counts.sort((a, b) => b.count - a.count);
        const winner = counts[0];
        if (winner === undefined) continue;
        if (winner.count === counts[1]?.count) ambiguousFields.push(field);
        else if (field.startsWith("cost.")) cost[field.slice("cost.".length)] = winner.value;
        else values[field] = winner.value;
      }
      if (Object.keys(cost).length > 0) values.cost = cost;
      return { values, ambiguous: ambiguousFields.length > 0, ambiguousFields };
    },
  };
}

function buildIndex(data: unknown): Map<string, CatalogLookup> {
  const index = new Map<string, CatalogLookup>();
  if (!isRecord(data)) return index;
  const votesById = new Map<string, VoteAccumulator>();
  for (const [vendor, provider] of Object.entries(data)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    for (const [key, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue;
      const id = typeof model.id === "string" && model.id !== "" ? model.id : key;
      const fields = toCatalogModel(model);
      if (Object.keys(fields).length === 0) continue;
      const { key: normalizedId } = normalizeModelId(id);
      if (normalizedId === "") continue;
      let votes = votesById.get(normalizedId);
      if (votes === undefined) {
        votes = createVoteAccumulator();
        votesById.set(normalizedId, votes);
      }
      for (const field of CATALOG_FIELDS) votes.add(field, vendor, fields[field]);
    }
  }
  for (const [id, votes] of votesById) index.set(id, votes.finish());
  return index;
}

function readCache(path: string): CacheFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return null;
    const fetchedAt = typeof parsed.fetchedAt === "number"
      ? parsed.fetchedAt
      : typeof parsed.fetchedAt === "string"
        ? Date.parse(parsed.fetchedAt)
        : Number.NaN;
    if (!Number.isFinite(fetchedAt)) return null;
    return { fetchedAt, data: parsed.data };
  } catch {
    return null;
  }
}

function writeCache(path: string, data: unknown, at: Date): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({
      fetchedAt: at.toISOString(),
      data,
    })}\n`);
  } catch {
    // 缓存写不进去不影响本次查找；下次会重新尝试网络。
  }
}

async function readLimited(response: Response, limit: number): Promise<string> {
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
        throw new Error("models.dev 响应超过大小上限");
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

async function fetchModelsDev(
  url: string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODELS_DEV_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`models.dev 返回 HTTP ${response.status}`);
    const text = await readLimited(response, MODELS_DEV_MAX_BYTES);
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * models.dev 目录：磁盘缓存 TTL 7 天；网络失败时回退到旧缓存，无缓存则所有查找返回 null。
 * 目录只做补充信息，失败不阻断供应商自身的模型列表。
 */
export function createModelsDevCatalog(
  options: ModelsDevCatalogOptions,
): ModelCatalog {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? MODELS_DEV_TTL_MS;
  const url = options.url ?? MODELS_DEV_URL;
  let indexPromise: Promise<Map<string, CatalogLookup> | null> | null = null;

  async function load(): Promise<Map<string, CatalogLookup> | null> {
    const cached = readCache(options.cachePath);
    const current = now();
    if (cached !== null && current.getTime() - cached.fetchedAt <= ttlMs) {
      return buildIndex(cached.data);
    }
    try {
      const data = await fetchModelsDev(url, fetchImpl);
      writeCache(options.cachePath, data, current);
      return buildIndex(data);
    } catch {
      return cached === null ? null : buildIndex(cached.data);
    }
  }

  function getIndex(): Promise<Map<string, CatalogLookup> | null> {
    indexPromise ??= load();
    return indexPromise;
  }

  return {
    async lookup(modelId: string): Promise<CatalogLookup | null> {
      const { key } = normalizeModelId(modelId);
      if (key === "") return null;
      const index = await getIndex();
      return index?.get(key) ?? null;
    },
  };
}
