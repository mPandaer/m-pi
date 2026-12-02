import { expect, it } from "vitest";
import { normalizeModelId, THINKING_LEVEL_TAGS } from "../src/server/providers/normalize.js";

/** 同一模型的各种写法必须归一化成同一个 key，标签读出的值一并断言。 */
const CASES: Array<{ input: string; expected: ReturnType<typeof normalizeModelId> }> = [
  { input: "anthropic/claude-sonnet-5", expected: { key: "claude-sonnet-5" } },
  { input: "DeepSeek V4.1 Flash", expected: { key: "deepseek-v4-1-flash" } },
  { input: "glm-5.3-flash", expected: { key: "glm-5-3-flash" } },
  { input: "deepseek-v4p1", expected: { key: "deepseek-v4-1" } },
  { input: "claude-opus-5-5-20260801", expected: { key: "claude-opus-5-5" } },
  { input: "glm-5-3-flash-260910", expected: { key: "glm-5-3-flash" } },
  { input: "glm-5.3-flash@20260801", expected: { key: "glm-5-3-flash" } },
  { input: "deepseek-flash(high)", expected: { key: "deepseek-flash", levelFromTag: "high" } },
  { input: "claude-opus-5[1m]", expected: { key: "claude-opus-5", windowFromTag: 1_000_000 } },
  { input: "glm-4.6[200K]", expected: { key: "glm-4-6", windowFromTag: 200_000 } },
  { input: "gpt-4o-2024-08-06", expected: { key: "gpt-4o-2024-08-06" } },
  { input: "qwen3-coder-2507", expected: { key: "qwen3-coder-2507" } },
];

it.each(CASES)("归一化 $input", ({ input, expected }) => {
  expect(normalizeModelId(input)).toEqual(expected);
});

it("同一个模型的多种写法得到同一个 key", () => {
  const keys = [
    "DeepSeek V4.1 Flash",
    "deepseek-v4.1-flash",
    "DEEPSEEK_V4P1_FLASH",
    "deepseek-v4-1-flash@20260101",
  ].map((input) => normalizeModelId(input).key);
  expect(new Set(keys).size).toBe(1);
});

it("没有标签时省略可选字段，而不是给 undefined", () => {
  expect(Object.keys(normalizeModelId("glm-5.3-flash"))).toEqual(["key"]);
  expect(normalizeModelId("claude-opus-5[1m]")).toEqual({ key: "claude-opus-5", windowFromTag: 1_000_000 });
  expect(normalizeModelId("gpt-4o-2024-08-06").key).toBe("gpt-4o-2024-08-06");
});

it("窗口标签只认字面小数点", () => {
  expect(normalizeModelId("m[128k]")).toEqual({ key: "m", windowFromTag: 128_000 });
  expect(normalizeModelId("m[1.5m]")).toEqual({ key: "m", windowFromTag: 1_500_000 });
  expect(normalizeModelId("m[64K]")).toEqual({ key: "m", windowFromTag: 64_000 });
  // 连字符不是小数点：`[1-5m]` 不是窗口标签，后缀原样留在 key 里
  expect(normalizeModelId("m[1-5m]")).toEqual({ key: "m[1-5m]" });
  // 版本点号照旧按顺序折叠，标签从折叠前原文读出
  expect(normalizeModelId("glm-4.6[1m]")).toEqual({ key: "glm-4-6", windowFromTag: 1_000_000 });
});

it("只认表内档位标签，其余括号原样保留", () => {
  expect(THINKING_LEVEL_TAGS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  expect(normalizeModelId("m(xhigh)")).toEqual({ key: "m", levelFromTag: "xhigh" });
  expect(normalizeModelId("m(banana)")).toEqual({ key: "m(banana)" });
});

it("日期的年份、月、日不合法时不当快照日期去掉", () => {
  // yy 只认 23–39：22 与 40 不是合法年份
  expect(normalizeModelId("m-221201").key).toBe("m-221201");
  expect(normalizeModelId("m-401201").key).toBe("m-401201");
  // 月份 13、日期 32 不合法
  expect(normalizeModelId("m-261301").key).toBe("m-261301");
  expect(normalizeModelId("m-260132").key).toBe("m-260132");
  // 要按当月天数判断：2026 年不是闰年，2 月 31 日不存在
  expect(normalizeModelId("m-260231").key).toBe("m-260231");
  expect(normalizeModelId("m-230229").key).toBe("m-230229");
  expect(normalizeModelId("m-240229")).toEqual({ key: "m" });
  // `@YYYYMMDD` 不限年份，只要求是真实日期
  expect(normalizeModelId("m@19991231")).toEqual({ key: "m" });
  expect(normalizeModelId("m@19990229").key).toBe("m@19990229");
});

it("异常输入不抛错：空串得空 key，__proto__ 原样保留", () => {
  expect(() => normalizeModelId("__proto__")).not.toThrow();
  expect(normalizeModelId("__proto__")).toStrictEqual({ key: "__proto__" });
  expect(normalizeModelId("")).toEqual({ key: "" });
  expect(normalizeModelId("   ")).toEqual({ key: "" });
});
