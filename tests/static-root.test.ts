import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveStaticRoot } from "../src/server/start.js";

it("优先使用 dist/client，不存在时回落到 public", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-root-"));
  const dist = join(dir, "dist-client");
  const fallback = join(dir, "public");
  mkdirSync(fallback);
  expect(resolveStaticRoot(dist, fallback)).toBe(fallback);
  mkdirSync(dist);
  expect(resolveStaticRoot(dist, fallback)).toBe(dist);
});
