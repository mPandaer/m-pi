import { mkdtempSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("添加、列出、改名、删除项目", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const real = await realpath(dir);
  const created = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  expect(created.statusCode).toBe(201);
  expect(created.json().project).toMatchObject({ path: real, name: basename(real), trustProject: false });

  const list = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(list.json().projects).toHaveLength(1);

  const patched = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST }, payload: { name: "新名字", trustProject: true } });
  expect(patched.statusCode).toBe(200);
  expect(patched.json().project).toMatchObject({ name: "新名字", trustProject: true });

  const deleted = await ctx.app.inject({ method: "DELETE", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(deleted.statusCode).toBe(204);
  const empty = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(empty.json().projects).toEqual([]);
  await ctx.close();
});

it("重复添加 409，无效路径 400，未知项目 404", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const add = () => ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  await add();
  expect((await add()).statusCode).toBe(409);
  const bad = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: "relative" } });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error.code).toBe("invalid-path");
  const missing = await ctx.app.inject({ method: "DELETE", url: "/api/projects/%2Fno%2Fsuch", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(missing.statusCode).toBe(404);
  await ctx.close();
});

it("编码的 .. 路径不会误删其他项目", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  const res = await ctx.app.inject({ method: "DELETE", url: "/api/projects/%2E%2E%2F%2E%2E%2Fetc", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(res.statusCode).toBe(404);
  const list = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(list.json().projects).toHaveLength(1);
  await ctx.close();
});

it("名称含换行或超长返回 400", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const real = await realpath(dir);
  await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  for (const name of ["a\nb", "x".repeat(101)]) {
    const res = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST }, payload: { name } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid-body");
  }
  await ctx.close();
});

it("未登录 401，写操作缺 Origin 403", async () => {
  const ctx = makeTestContext();
  expect((await ctx.app.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(401);
  const res = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { host: HOST }, payload: { path: "/tmp" } });
  expect(res.statusCode).toBe(403);
  await ctx.close();
});

it("请求体类型校验与名称 trim、addedAt", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const real = await realpath(dir);
  const headers = { cookie, origin: ORIGIN, host: HOST };
  const badPath = await ctx.app.inject({ method: "POST", url: "/api/projects", headers, payload: { path: 42 } });
  expect(badPath.statusCode).toBe(400);
  expect(badPath.json().error.code).toBe("invalid-body");
  const badTrust = await ctx.app.inject({ method: "POST", url: "/api/projects", headers, payload: { path: dir, trustProject: "yes" } });
  expect(badTrust.statusCode).toBe(400);
  expect(badTrust.json().error.code).toBe("invalid-body");

  const created = await ctx.app.inject({ method: "POST", url: "/api/projects", headers, payload: { path: dir, trustProject: true } });
  expect(created.statusCode).toBe(201);
  expect(created.json().project).toMatchObject({ name: basename(real), trustProject: true, addedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z")).toISOString() });

  const emptyPatch = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers, payload: {} });
  expect(emptyPatch.statusCode).toBe(400);
  expect(emptyPatch.json().error.code).toBe("invalid-body");
  const badPatchTrust = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers, payload: { trustProject: "yes" } });
  expect(badPatchTrust.statusCode).toBe(400);
  expect(badPatchTrust.json().error.code).toBe("invalid-body");
  const trimmed = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers, payload: { name: "  名称  " } });
  expect(trimmed.statusCode).toBe(200);
  expect(trimmed.json().project.name).toBe("名称");
  await ctx.close();
});
