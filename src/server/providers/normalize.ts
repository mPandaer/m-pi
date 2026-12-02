/** pi 的思考档位标签，末尾 `(high)` 这类后缀只能取这些值。 */
export const THINKING_LEVEL_TAGS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

export interface NormalizedModelId {
  /** 归一化后的模型 id：小写、去厂商前缀、统一分隔、去快照日期、去档位后缀与窗口标签 */
  key: string;
  /** 从 `[1m]` / `[200k]` 这类标签读出的上下文窗口 */
  windowFromTag?: number;
  /** 从 `(high)` 这类后缀读出的档位 */
  levelFromTag?: string;
}

const SEPARATOR_RUN = /[\s_-]+/g;
const VERSION_DOT = /(?<=\d)[.p](?=\d)/g;
const LEVEL_TAG = new RegExp(`\\((${THINKING_LEVEL_TAGS.join("|")})\\)$`);
/** 版本点号折叠在前，`[1.5m]` 到这一步已是 `[1-5m]`，所以小数分隔符也接受 `-`。 */
const WINDOW_TAG = /\[(\d+(?:[.-]\d+)?)([km])\]$/;
const LONG_DATE = /-(\d{8})$/;
const SHORT_DATE = /-(\d{6})$/;
const AT_DATE = /@(\d{8})$/;

const WINDOW_UNITS = { k: 1_000, m: 1_000_000 } as const;

function isValidMonthDay(month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/** `-YYYYMMDD`：只认 20xx，月日必须合法。 */
function isLongDateTag(digits: string): boolean {
  if (!digits.startsWith("20")) return false;
  return isValidMonthDay(Number(digits.slice(4, 6)), Number(digits.slice(6, 8)));
}

/** `-YYMMDD`：两位数年份只认 23–39，避免把四位发布号误当日期。 */
function isShortDateTag(digits: string): boolean {
  const year = Number(digits.slice(0, 2));
  if (year < 23 || year > 39) return false;
  return isValidMonthDay(Number(digits.slice(2, 4)), Number(digits.slice(4, 6)));
}

/** 尾部日期标签：命中且年份/月日校验通过时去掉，否则原样返回。 */
function stripDateTag(key: string, pattern: RegExp, isValid: (digits: string) => boolean): string {
  const match = pattern.exec(key);
  const digits = match?.at(1);
  if (!match || digits === undefined || !isValid(digits)) return key;
  return key.slice(0, match.index);
}

/**
 * 归一化模型 id，供 pi 内置目录与 models.dev 按「同一个模型」查找。
 * 纯函数：不去 dashed 日期（`-2024-08-06`）与四位发布号（`-2507`），它们是不同的模型。
 */
export function normalizeModelId(id: string): NormalizedModelId {
  let rest = id.toLowerCase().trim();
  const slash = rest.lastIndexOf("/");
  if (slash >= 0) rest = rest.slice(slash + 1);
  rest = rest.replace(SEPARATOR_RUN, "-").replace(VERSION_DOT, "-");

  let levelFromTag: string | undefined;
  const level = LEVEL_TAG.exec(rest);
  const levelValue = level?.at(1);
  if (level && levelValue !== undefined) {
    levelFromTag = levelValue;
    rest = rest.slice(0, level.index);
  }

  let windowFromTag: number | undefined;
  const window = WINDOW_TAG.exec(rest);
  const windowSize = window?.at(1);
  const windowUnit = window?.at(2);
  if (window && windowSize !== undefined && (windowUnit === "k" || windowUnit === "m")) {
    windowFromTag = Number(windowSize.replace("-", ".")) * WINDOW_UNITS[windowUnit];
    rest = rest.slice(0, window.index);
  }

  rest = stripDateTag(rest, LONG_DATE, isLongDateTag);
  rest = stripDateTag(rest, SHORT_DATE, isShortDateTag);
  rest = stripDateTag(rest, AT_DATE, isLongDateTag);

  const result: NormalizedModelId = { key: rest.replace(/^-+|-+$/g, "") };
  if (windowFromTag !== undefined) result.windowFromTag = windowFromTag;
  if (levelFromTag !== undefined) result.levelFromTag = levelFromTag;
  return result;
}
