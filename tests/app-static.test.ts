import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

it("根路径返回 index.html 并带安全头", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/" });
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain("m-pi");
  expect(res.headers["content-security-policy"]).toContain("script-src 'self'");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  await ctx.close();
});

it("非 API 的 HTML 请求回落到 index.html", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/sessions/abc", headers: { accept: "text/html" } });
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain("m-pi");
  await ctx.close();
});

it("未知 API 对已登录用户返回 JSON 404", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "GET", url: "/api/unknown", headers: { cookie } });
  expect(res.statusCode).toBe(404);
  expect(res.json().error.code).toBe("not-found");
  await ctx.close();
});
