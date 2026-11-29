import type { ModelOption } from "./session.js";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

/** 只接受有限正数；0 或负数（例如未配置的上下文窗口）不写入。 */
function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 单价允许为 0；只拒绝非数字与负数。 */
function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function inputList(value: unknown): Array<"text" | "image"> | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
  return list.length > 0 ? list : undefined;
}

function costObject(value: unknown): ModelOption["cost"] | undefined {
  const cost = record(value);
  if (cost === null) return undefined;
  const input = nonNegativeNumber(cost.input);
  const output = nonNegativeNumber(cost.output);
  const cacheRead = nonNegativeNumber(cost.cacheRead);
  const cacheWrite = nonNegativeNumber(cost.cacheWrite);
  // 四个价格缺一不可：不完整的 cost 无法在模型选择器里展示，整段丢弃。
  if (input === undefined || output === undefined
    || cacheRead === undefined || cacheWrite === undefined) {
    return undefined;
  }
  return { input, output, cacheRead, cacheWrite };
}

function thinkingMap(value: unknown): Record<string, string | null> | undefined {
  const map = record(value);
  if (map === null) return undefined;
  const result: Record<string, string | null> = {};
  for (const [key, entry] of Object.entries(map)) {
    // `off: null` 是合法值；其他非字符串值说明结构不符合预期，整段丢弃。
    if (entry !== null && typeof entry !== "string") return undefined;
    result[key] = entry;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * 从 pi 的真实 Model（或历史适配层条目）里提取可选元数据字段。
 * 缺失或类型不合法的字段一律不写入，调用方据此保持原有的降级行为；
 * 本函数不负责 provider/modelId/label，那三者由调用方按各自兼容策略归一化。
 */
export function normalizeModelFields(raw: unknown): Partial<ModelOption> {
  const model = record(raw);
  if (model === null) return {};
  const fields: Partial<ModelOption> = {};
  const contextWindow = positiveNumber(model.contextWindow);
  if (contextWindow !== undefined) fields.contextWindow = contextWindow;
  const maxTokens = positiveNumber(model.maxTokens);
  if (maxTokens !== undefined) fields.maxTokens = maxTokens;
  if (typeof model.reasoning === "boolean") fields.reasoning = model.reasoning;
  const input = inputList(model.input);
  if (input !== undefined) fields.input = input;
  const cost = costObject(model.cost);
  if (cost !== undefined) fields.cost = cost;
  const thinkingLevelMap = thinkingMap(model.thinkingLevelMap);
  if (thinkingLevelMap !== undefined) fields.thinkingLevelMap = thinkingLevelMap;
  return fields;
}
