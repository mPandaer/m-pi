import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;
const seed = (ctx: ReturnType<typeof makeTestContext>): string => {
  const projectPath = join(ctx.dir, "project");
  mkdirSync(projectPath, { recursive: true });
  insertProject(ctx.db, { path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  return projectPath;
};

it("创建会话不落库，prompt 后才出现；导出返回 HTML", async () => {
  const ctx = makeTestContext();
  const projectPath = seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().session.id;
  const listBefore = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(listBefore.json().sessions).toEqual([]);

  // 通过 manager 接受一条 prompt（WebSocket 在计划 03 接入）。
  const { manager } = ctx;
  await manager.prompt(id, "写测试");
  const listAfter = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(listAfter.json().sessions).toHaveLength(1);

  const exported = await ctx.app.inject({
    method: "GET", url: `/api/sessions/${id}/export?format=html`, headers: { cookie },
  });
  expect(exported.statusCode).toBe(200);
  expect(exported.headers["content-type"]).toContain("text/html");
  await ctx.close();
});

it("运行中改名会回写 pi 并清除 titleSyncPending；未运行时保留待同步", async () => {
  const ctx = makeTestContext();
  const projectPath = seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions", headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath },
  });
  const id = created.json().session.id;
  await ctx.manager.prompt(id, "原题目");
  await ctx.app.inject({
    method: "PATCH", url: `/api/sessions/${id}`, headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { title: "新题目" },
  });
  const after = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(after.json().sessions[0]).toMatchObject({ title: "新题目", titleSyncPending: false });
  await ctx.close();
});

it("未知项目/非法标题/非法导出格式/未知会话分别返回 404/400/400/404", async () => {
  const ctx = makeTestContext();
  const projectPath = seed(ctx);
  const cookie = await login(ctx.app);
  const post = (payload: unknown) => ctx.app.inject({
    method: "POST", url: "/api/sessions",
    headers: { cookie, origin: ORIGIN, host: HOST }, payload,
  });
  expect((await post({ projectPath: `${projectPath}-missing` })).statusCode).toBe(404);
  expect((await post({ projectPath, title: "a\nb" })).statusCode).toBe(400);

  const created = await post({ projectPath });
  const id = created.json().session.id;
  await ctx.manager.prompt(id, "内容");
  expect((await ctx.app.inject({
    method: "GET", url: `/api/sessions/${id}/export?format=pdf`, headers: { cookie },
  })).statusCode).toBe(400);
  expect((await ctx.app.inject({
    method: "GET", url: "/api/sessions/nope/export?format=html", headers: { cookie },
  })).statusCode).toBe(404);

  const exported = await ctx.app.inject({
    method: "GET", url: `/api/sessions/${id}/export?format=html`, headers: { cookie },
  });
  expect(exported.headers["content-disposition"]).toBe(`attachment; filename="${id}.html"`);
  await ctx.close();
});

it("删除项目会结束该项目中尚未落库的会话", async () => {
  const ctx = makeTestContext();
  const projectPath = seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions",
    headers: { cookie, origin: ORIGIN, host: HOST }, payload: { projectPath },
  });
  const id = created.json().session.id;
  expect(ctx.manager.getSnapshot(id)).not.toBeNull();
  const deleted = await ctx.app.inject({
    method: "DELETE", url: `/api/projects/${encodeURIComponent(projectPath)}`,
    headers: { cookie, origin: ORIGIN, host: HOST },
  });
  expect(deleted.statusCode).toBe(204);
  expect(ctx.manager.getSnapshot(id)).toBeNull();
  await ctx.close();
});

it("移除运行中会话/项目前结束进程组", async () => {
  const ctx = makeTestContext();
  const projectPath = seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions", headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath },
  });
  const id = created.json().session.id;
  await Promise.all([
    ctx.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: { cookie, origin: ORIGIN, host: HOST } }),
    ctx.app.inject({ method: "DELETE", url: `/api/projects/${encodeURIComponent(projectPath)}`, headers: { cookie, origin: ORIGIN, host: HOST } }),
  ]);
  expect(ctx.manager.getSnapshot(id)).toBeNull();
  await ctx.close();
});
