import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createModelsDevCatalog } from "../src/server/providers/catalog.js";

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
