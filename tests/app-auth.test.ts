import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("未登录访问 /api/me 返回 401", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/api/me" });
  expect(res.statusCode).toBe(401);
  expect(res.json().error.code).toBe("unauthorized");
  await ctx.close();
});

it("正确口令登录后可访问 /api/me，Cookie 为 HttpOnly + Lax + 7 天", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies[0]!;
  expect(cookie.name).toBe("m_pi_session");
  expect(res.headers["set-cookie"]).toContain("HttpOnly");
  expect(res.headers["set-cookie"]).toContain("SameSite=Lax");
  expect(res.headers["set-cookie"]).toContain("Max-Age=604800");
  const me = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie: `m_pi_session=${cookie.value}` } });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toEqual({ authenticated: true });
  await ctx.close();
});

it("错误口令 401，5 次后 429，其他 IP 不受影响", async () => {
  const ctx = makeTestContext();
  for (let i = 0; i < 5; i++) {
    const res = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "1.2.3.4", headers: { origin: ORIGIN, host: HOST }, payload: { password: "wrong" } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid-credentials");
  }
  const blocked = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "1.2.3.4", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(blocked.statusCode).toBe(429);
  const other = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "5.6.7.8", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(other.statusCode).toBe(200);
  await ctx.close();
});

it("Cookie 过期或缺失返回 401 且不是 500", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  ctx.setNow(Date.parse("2026-01-01T00:00:00.000Z") + 604_800_000);
  const res = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  expect(res.statusCode).toBe(401);
  await ctx.close();
});

it("畸形 Cookie 返回 401", async () => {
  const ctx = makeTestContext();
  const longToken = `v1.${"1".repeat(10_000)}.2.3`;
  for (const value of ["", "v1.x", "a.b.c.d.e", "v1.1.2.3", longToken]) {
    const res = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie: `m_pi_session=${encodeURIComponent(value)}` } });
    expect(res.statusCode).toBe(401);
  }
  await ctx.close();
});

it("退出登录清除 Cookie", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "POST", url: "/api/logout", headers: { origin: ORIGIN, host: HOST, cookie } });
  expect(res.statusCode).toBe(200);
  expect(res.cookies[0]?.value).toBe("");
  await ctx.close();
});

it("非对象、缺少 password 或非 JSON body 返回 400", async () => {
  const ctx = makeTestContext();
  const nullPassword = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { origin: ORIGIN, host: HOST }, payload: { password: null } });
  expect(nullPassword.statusCode).toBe(400);
  expect(nullPassword.json().error.code).toBe("invalid-body");
  const brokenJson = await ctx.app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin: ORIGIN, host: HOST, "content-type": "application/json" },
    payload: "{not json",
  });
  expect(brokenJson.statusCode).toBe(400);
  expect(brokenJson.json().error.code).toBe("invalid-body");
  await ctx.close();
});
