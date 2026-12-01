import type { ContextUsage } from "../../shared/session.js";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

/** 只接受有限的非负数；其余一律按缺失处理。 */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 按 tokens/contextWindow 补齐百分比，保留一位小数。
 * 舍入前先判断溢出：比例本身不可表示时返回 null，只有乘 10 溢出时保留未舍入的真实值。
 */
function derivePercent(tokens: number, contextWindow: number): number | null {
  const ratio = (tokens / contextWindow) * 100;
  if (!Number.isFinite(ratio)) return null;
  const scaled = ratio * 10;
  if (!Number.isFinite(scaled)) return ratio;
  return Math.round(scaled) / 10;
}

/**
 * 解析 pi `get_session_stats` 返回对象上的 `contextUsage` 字段。
 * `contextWindow` 必须为正数，否则整条统计不可用；`tokens` 与 `percent` 可以是 null。
 */
export function parseContextUsage(value: unknown): ContextUsage | null {
  const item = record(value);
  if (item === null) return null;
  const contextWindow = count(item.contextWindow);
  if (contextWindow === null || contextWindow <= 0) return null;
  const tokens = count(item.tokens);
  const given = count(item.percent);
  const percent = given ?? (tokens === null ? null : derivePercent(tokens, contextWindow));
  return { tokens, contextWindow, percent };
}
