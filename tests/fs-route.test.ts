import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("列出子目录（含隐藏目录），按名称排序，返回 parent", async () => {
  const ctx = makeTestContext();
  const base = mkdtempSync(join(tmpdir(), "m-pi-fs-"));
  mkdirSync(join(base, "b"));
  mkdirSync(join(base, ".hidden"));
  writeFileSync(join(base, "file.txt"), "x");
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "GET", url: `/api/fs/list?path=${encodeURIComponent(base)}`, headers: { cookie } });
  const real = await realpath(base);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ path: real, parent: dirname(real), directories: [{ name: ".hidden" }, { name: "b" }] });
  await ctx.close();
});

it("相对路径返回 400，文件返回 400，NUL 返回 400", async () => {
  const ctx = makeTestContext();
  const base = mkdtempSync(join(tmpdir(), "m-pi-fs-"));
  const file = join(base, "file.txt");
  writeFileSync(file, "x");
  const cookie = await login(ctx.app);
  const rel = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=relative", headers: { cookie } });
  expect(rel.statusCode).toBe(400);
  expect(rel.json().error.code).toBe("invalid-path");
  const regularFile = await ctx.app.inject({ method: "GET", url: `/api/fs/list?path=${encodeURIComponent(file)}`, headers: { cookie } });
  expect(regularFile.statusCode).toBe(400);
  expect(regularFile.json().error.code).toBe("invalid-path");
  const nul = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=%2Ftmp%00x", headers: { cookie } });
  expect(nul.statusCode).toBe(400);
  await ctx.close();
});

it("未登录 401", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=%2Ftmp" });
  expect(res.statusCode).toBe(401);
  await ctx.close();
});
