import { expect, it } from "vitest";
import { makeTestContext } from "./helpers/app.js";

it("写操作缺少 Origin/Referer 返回 403 origin-required", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { host: "localhost:8787" }, payload: { password: "x" } });
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("origin-required");
  await ctx.close();
});

it("Origin 与 Host 不一致返回 403 forbidden-origin", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { host: "localhost:8787", origin: "http://evil.example" }, payload: { password: "x" } });
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("forbidden-origin");
  await ctx.close();
});

it("伪造 X-Forwarded-For 不能绕过登录限速", async () => {
  const ctx = makeTestContext();
  for (let i = 0; i < 5; i++) {
    await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "9.9.9.9", headers: { host: "localhost:8787", origin: "http://localhost:8787", "x-forwarded-for": `10.0.0.${i}` }, payload: { password: "wrong" } });
  }
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "9.9.9.9", headers: { host: "localhost:8787", origin: "http://localhost:8787", "x-forwarded-for": "10.0.0.99" }, payload: { password: "correct horse battery" } });
  expect(res.statusCode).toBe(429);
  await ctx.close();
});
