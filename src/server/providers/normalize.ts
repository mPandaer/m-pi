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
/** 只认字面小数点：`[1.5m]` 是窗口标签，`[1-5m]` 不是。 */
const WINDOW_TAG = /\[(\d+(?:\.\d+)?)([km])\]$/;
const LONG_DATE = /-(\d{8})$/;
const SHORT_DATE = /-(\d{6})$/;
const AT_DATE = /@(\d{8})$/;

const WINDOW_UNITS = { k: 1_000, m: 1_000_000 } as const;

const DAYS_PER_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** 当月天数；月 2 按闰年取 29。调用方先保证月、日在合法范围。 */
function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_PER_MONTH[month - 1] ?? 0;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/** `-YYYYMMDD`：必须是真实日历日期。 */
function isLongDateTag(digits: string): boolean {
  const year = Number(digits.slice(0, 4));
  return isValidCalendarDate(year, Number(digits.slice(4, 6)), Number(digits.slice(6, 8)));
}

/** `-YYMMDD`：两位年份只认 23–39（20yy），避免把四位发布号误当日期。 */
function isShortDateTag(digits: string): boolean {
  const year = Number(digits.slice(0, 2));
  if (year < 23 || year > 39) return false;
  return isValidCalendarDate(2000 + year, Number(digits.slice(2, 4)), Number(digits.slice(4, 6)));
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
  // 表格要求 `__proto__` 原样保留；若走分隔符折叠它会变成 `proto`，那就不是同一个 id 了。
  if (rest === "__proto__") return { key: "__proto__" };
  const slash = rest.lastIndexOf("/");
  if (slash >= 0) rest = rest.slice(slash + 1);
  rest = rest.replace(SEPARATOR_RUN, "-");
  // 折叠是逐字符替换，长度不变：保存折叠前的原文，标签按它的原始写法识别。
  const original = rest;
  rest = rest.replace(VERSION_DOT, "-");

  let levelFromTag: string | undefined;
  const level = LEVEL_TAG.exec(original.slice(0, rest.length));
  const levelValue = level?.at(1);
  if (level && levelValue !== undefined) {
    levelFromTag = levelValue;
    rest = rest.slice(0, level.index);
  }

  let windowFromTag: number | undefined;
  const window = WINDOW_TAG.exec(original.slice(0, rest.length));
  const windowSize = window?.at(1);
  const windowUnit = window?.at(2);
  if (window && windowSize !== undefined && (windowUnit === "k" || windowUnit === "m")) {
    windowFromTag = Number(windowSize) * WINDOW_UNITS[windowUnit];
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
