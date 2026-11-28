import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, openWs } from "./helpers/ws.js";

it("无 Cookie 的升级请求被拒绝", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, "");
  await expect(nextMessage(socket)).rejects.toThrow();
  await server.close();
  await ctx.close();
});

it("Origin 与 Host 不一致被拒绝", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const cookie = await login(ctx.app);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie, "http://evil.example");
  await expect(nextMessage(socket)).rejects.toThrow();
  await server.close();
  await ctx.close();
});

it("第二个连接接管旧连接", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const cookie = await login(ctx.app);
  const first = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(first); // 连接建立后 Hub 发送的首帧 sessionsChanged
  const second = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  const taken = await nextMessage(first);
  expect(taken).toMatchObject({ type: "error", code: "taken-over" });
  await server.close();
  await ctx.close();
});
