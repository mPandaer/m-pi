import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createModelsDevCatalog, createVoteAccumulator } from "../src/server/providers/catalog.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function catalogWithWindows(...vendors: Array<Record<string, number>>) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-providers-catalog-"));
  tempDirs.push(dir);
  const data = Object.fromEntries(vendors.map((windows, i) => [i, {
    models: Object.fromEntries(Object.entries(windows).map(([id, context]) => [
      id, { limit: { context } },
    ])),
  }]));
  return createModelsDevCatalog({
    cachePath: join(dir, "models-dev.json"),
    fetchImpl: async () => Response.json(data),
  });
}

it("models.dev 的同一 id 在三个供应商中按 1_000_000 / 1_000_000 / 272_000 取多数票", async () => {
  const catalog = catalogWithWindows({ m1: 1_000_000 }, { m1: 1_000_000 }, { m1: 272_000 });
  expect(await catalog.lookup("m1")).toEqual({
    values: { contextWindow: 1_000_000 }, ambiguous: false, ambiguousFields: [],
  });
});

it("models.dev 的 1_000_000 / 272_000 各一票时留空并标记 contextWindow", async () => {
  const catalog = catalogWithWindows({ m1: 1_000_000 }, { m1: 272_000 });
  expect(await catalog.lookup("m1")).toEqual({
    values: {}, ambiguous: true, ambiguousFields: ["contextWindow"],
  });
});

it("models.dev 不把归一化为空的供应商前缀当作同一模型", async () => {
  const catalog = catalogWithWindows({ "vendor-a/": 12345, "vendor-a/m1": 23456 });
  expect(await catalog.lookup("vendor-b/")).toBeNull();
  expect(await catalog.lookup("vendor-a/")).toBeNull();
  expect((await catalog.lookup("vendor-b/m1"))?.values.contextWindow).toBe(23456);
});

it("models.dev 归一化查询时同一供应商的别名只计一票", async () => {
  const catalog = catalogWithWindows({ "vendor/M1": 1_000_000, m1: 1_000_000 }, { m1: 272_000 });
  expect(await catalog.lookup("relay/M1[272k](high)")).toEqual({
    values: {}, ambiguous: true, ambiguousFields: ["contextWindow"],
  });
});

it("models.dev 同一供应商的别名数值自相矛盾时标记字段，即使其他供应商一致", async () => {
  const catalog = catalogWithWindows(
    { "vendor/M1": 272_000, m1: 1_000_000 }, { m1: 1_000_000 }, { m1: 1_000_000 },
  );
  expect(await catalog.lookup("m1")).toEqual({
    values: {}, ambiguous: true, ambiguousFields: ["contextWindow"],
  });
});

it("models.dev 的 2/1/1 投票采用唯一最高票，不要求过半", async () => {
  const catalog = catalogWithWindows({ m1: 1_000_000 }, { m1: 1_000_000 }, { m1: 272_000 }, { m1: 128_000 });
  expect(await catalog.lookup("m1")).toEqual({
    values: { contextWindow: 1_000_000 }, ambiguous: false, ambiguousFields: [],
  });
});

it.each(["vendor-a", "vendor-b"])("createVoteAccumulator 不因 %s 的输入模态顺序不同而产生歧义", (vendor) => {
  const votes = createVoteAccumulator();
  votes.add("input", "vendor-a", ["image", "text"]);
  votes.add("input", vendor, ["text", "image"]);
  expect(votes.finish()).toEqual({
    values: { input: ["text", "image"] }, ambiguous: false, ambiguousFields: [],
  });
});

it("createVoteAccumulator 按价格字段值而不是属性顺序计票", () => {
  const votes = createVoteAccumulator();
  const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
  votes.add("cost", "vendor-a", cost);
  votes.add("cost", "vendor-b", { cacheWrite: 0, cacheRead: 0, output: 2, input: 1 });
  expect(votes.finish()).toEqual({ values: { cost }, ambiguous: false, ambiguousFields: [] });
});

it("createVoteAccumulator 对价格逐项投票，对档位按集合投票", () => {
  const votes = createVoteAccumulator();
  votes.add("cost", "vendor-a", { input: 1 });
  votes.add("cost", "vendor-b", { input: 2, output: 3 });
  votes.add("cost", "vendor-c", { output: 3, cacheRead: 4 });
  votes.add("thinkingLevels", "vendor-a", ["max", "low", "low", "off", "ultra"]);
  votes.add("thinkingLevels", "vendor-b", ["low", "max"]);
  votes.add("thinkingLevels", "vendor-c", ["off", "ultra"]);
  votes.add("thinkingLevels", "vendor-d", ["ultra", "off"]);
  expect(votes.finish()).toEqual({
    values: { cost: { output: 3, cacheRead: 4 }, thinkingLevels: ["low", "max"] },
    ambiguous: true, ambiguousFields: ["cost.input"],
  });
});
