import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

function seed(ctx: ReturnType<typeof makeTestContext>) {
  insertProject(ctx.db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(ctx.db, { id: "s1", sessionFile: "/sessions/s1.jsonl", projectPath: "/srv/a", title: "旧标题", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z" });
}

it("列出、改名并标记标题待同步、标记已读、删除", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);

  const list = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(list.json().sessions.map((s: any) => s.id)).toEqual(["s1"]);

  const renamed = await ctx.app.inject({ method: "PATCH", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title: "新标题" } });
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json().session).toMatchObject({ title: "新标题", titleSyncPending: true });

  const read = await ctx.app.inject({ method: "POST", url: "/api/sessions/s1/read", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(read.statusCode).toBe(200);
  expect(read.json().session.lastReadAt).toBe("2026-01-01T00:00:00.000Z");

  const del = await ctx.app.inject({ method: "DELETE", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(del.statusCode).toBe(204);
  const after = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(after.json().sessions).toEqual([]);
  await ctx.close();
});

it("未知会话 404，非法标题 400", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);
  expect((await ctx.app.inject({ method: "PATCH", url: "/api/sessions/nope", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title: "x" } })).statusCode).toBe(404);
  for (const title of ["", "   ", "x".repeat(101), "a\nb", 42]) {
    const res = await ctx.app.inject({ method: "PATCH", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title } });
    expect(res.statusCode).toBe(400);
  }
  await ctx.close();
});

it("未登录 401", async () => {
  const ctx = makeTestContext();
  expect((await ctx.app.inject({ method: "GET", url: "/api/sessions" })).statusCode).toBe(401);
  await ctx.close();
});
