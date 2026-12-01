import { expect, it } from "vitest";
import { parseContextUsage } from "../src/server/sessions/context-usage.js";

it("原样保留 pi 返回的 tokens 与 percent", () => {
  expect(parseContextUsage({ tokens: 82400, contextWindow: 200000, percent: 41.2 }))
    .toEqual({ tokens: 82400, contextWindow: 200000, percent: 41.2 });
});

it("percent 缺失时按 tokens/contextWindow 补齐一位小数", () => {
  expect(parseContextUsage({ tokens: 500, contextWindow: 2000 }))
    .toEqual({ tokens: 500, contextWindow: 2000, percent: 25 });
  expect(parseContextUsage({ tokens: 1, contextWindow: 3 }))
    .toEqual({ tokens: 1, contextWindow: 3, percent: 33.3 });
});

it("刚压缩后 tokens 为 null：保留 null，不补 0", () => {
  expect(parseContextUsage({ tokens: null, contextWindow: 200000, percent: null }))
    .toEqual({ tokens: null, contextWindow: 200000, percent: null });
  expect(parseContextUsage({ contextWindow: 200000 }))
    .toEqual({ tokens: null, contextWindow: 200000, percent: null });
});

it("contextWindow 非法或不是对象时返回 null", () => {
  expect(parseContextUsage(null)).toBeNull();
  expect(parseContextUsage("x")).toBeNull();
  expect(parseContextUsage({})).toBeNull();
  expect(parseContextUsage({ tokens: 10 })).toBeNull();
  expect(parseContextUsage({ contextWindow: 0 })).toBeNull();
  expect(parseContextUsage({ contextWindow: -1 })).toBeNull();
  expect(parseContextUsage({ contextWindow: Number.NaN })).toBeNull();
});

it("超过 100 的 percent 保留真实值，只在展示时截断", () => {
  expect(parseContextUsage({ tokens: 300000, contextWindow: 200000, percent: 150 }))
    .toEqual({ tokens: 300000, contextWindow: 200000, percent: 150 });
});

it("补齐 percent 时不在中间乘法处溢出", () => {
  const large = parseContextUsage({ tokens: 1e306, contextWindow: 1 });
  expect(large).not.toBeNull();
  expect(Number.isFinite(large!.percent!)).toBe(true);
  expect(large!.percent!).toBeGreaterThan(1e307);

  expect(parseContextUsage({ tokens: Number.MAX_VALUE, contextWindow: 1 })?.percent).toBeNull();
});
