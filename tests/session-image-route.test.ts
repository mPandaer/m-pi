import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";
import { findPersistedUserImages } from "../src/server/sessions/image-store.js";

function imageLine(id: string, data: string, mimeType = "image/png"): string {
  return JSON.stringify({
    id,
    parentId: null,
    type: "message",
    message: { role: "user", content: [{ type: "image", mimeType, data }] },
  });
}

/** 三个会话：s1/s2 各指向一个真实 JSONL，s3 尚未有会话文件。 */
function seed(ctx: ReturnType<typeof makeTestContext>) {
  const at = "2026-01-01T00:00:00.000Z";
  insertProject(ctx.db, { path: "/srv/a", name: "a", trustProject: false, addedAt: at });
  insertSession(ctx.db, { id: "s1", sessionFile: join(ctx.dir, "s1.jsonl"), projectPath: "/srv/a", title: "s1", createdAt: at, lastActivityAt: at });
  insertSession(ctx.db, { id: "s2", sessionFile: join(ctx.dir, "s2.jsonl"), projectPath: "/srv/a", title: "s2", createdAt: at, lastActivityAt: at });
  insertSession(ctx.db, { id: "s3", sessionFile: null, projectPath: "/srv/a", title: "s3", createdAt: at, lastActivityAt: at });
  writeFileSync(join(ctx.dir, "s1.jsonl"), `${imageLine("u1", "AAAA")}\n${imageLine("u2", "AQID")}\n`);
  writeFileSync(join(ctx.dir, "s2.jsonl"), `${imageLine("u9", "AAAA")}\n`);
}

it("按 imageRef 与下标返回图片字节", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);

  const res = await ctx.app.inject({
    method: "GET",
    url: "/api/sessions/s1/images/u2/0",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toBe("image/png");
  expect(res.headers["cache-control"]).toContain("immutable");
  expect(res.rawPayload.equals(Buffer.from("AQID", "base64"))).toBe(true);
  await ctx.close();
});

it("未知条目、越界下标、别的会话的 imageRef 与无会话文件都是 404", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);

  const cases = [
    "/api/sessions/s1/images/nope/0", // 未知 imageRef
    "/api/sessions/s1/images/u1/5", // 越界下标
    "/api/sessions/s1/images/u9/0", // 别的会话的 imageRef
    "/api/sessions/s3/images/u1/0", // 会话尚无会话文件
    "/api/sessions/s1/images/u1/abc", // 非数字下标
    "/api/sessions/s1/images/u1/-1", // 负数下标
  ];
  for (const url of cases) {
    const res = await ctx.app.inject({ method: "GET", url, headers: { cookie } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("not-found");
  }
  await ctx.close();
});

it("会话文件变化后读到新字节", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);

  const first = await ctx.app.inject({
    method: "GET",
    url: "/api/sessions/s1/images/u1/0",
    headers: { cookie },
  });
  expect(first.rawPayload.equals(Buffer.from("AAAA", "base64"))).toBe(true);

  const file = join(ctx.dir, "s1.jsonl");
  // 同一大小、仅 mtime 变化也应重新解析。
  writeFileSync(file, `${imageLine("u1", "AQID")}\n`);
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
  const sameSize = await ctx.app.inject({
    method: "GET",
    url: "/api/sessions/s1/images/u1/0",
    headers: { cookie },
  });
  expect(sameSize.statusCode).toBe(200);
  expect(sameSize.rawPayload.equals(Buffer.from("AQID", "base64"))).toBe(true);

  // 大小变化也必须使缓存失效。
  writeFileSync(file, `${imageLine("u1", "AQIDBA==")}\n`);
  const bigger = await ctx.app.inject({
    method: "GET",
    url: "/api/sessions/s1/images/u1/0",
    headers: { cookie },
  });
  expect(bigger.statusCode).toBe(200);
  expect(bigger.rawPayload.equals(Buffer.from("AQIDBA==", "base64"))).toBe(true);
  await ctx.close();
});

it("按需读取长历史末尾和追加的图片，支持顶层 content 回退", async () => {
  const ctx = makeTestContext();
  try {
    seed(ctx);
    const file = join(ctx.dir, "s1.jsonl");
    const overlongLine = JSON.stringify({ id: "oversized", content: "x".repeat(17 * 1024 * 1024) });
    const trailing = JSON.stringify({ id: "tail", message: { role: "user" }, content: [
      { type: "image", mimeType: "image/png", data: "AQID" },
    ] });
    writeFileSync(file, `${imageLine("u1", "AAAA")}\n${overlongLine}\n${trailing}\n`);
    const cookie = await login(ctx.app);
    const get = (id: string) => ctx.app.inject({ url: `/api/sessions/s1/images/${id}/0`, headers: { cookie } });
    const tail = await get("tail");
    expect(tail.statusCode).toBe(200);
    expect(tail.rawPayload).toEqual(Buffer.from("AQID", "base64"));
    appendFileSync(file, `${imageLine("new", "BAUG")}\n`);
    expect((await get("new")).rawPayload).toEqual(Buffer.from("BAUG", "base64"));
    expect((await get("u1")).rawPayload).toEqual(Buffer.from("AAAA", "base64"));
  } finally {
    await ctx.close();
  }
});


it("HTTP 读取没有末尾换行的完整图片记录", async () => {
  const ctx = makeTestContext();
  try {
    seed(ctx);
    const file = join(ctx.dir, "s1.jsonl");
    // 最后一条记录跨过读取块边界，且文件未以换行结束。
    const data = "AQID".repeat(20_000);
    appendFileSync(file, imageLine("tail", data));
    const cookie = await login(ctx.app);
    const res = await ctx.app.inject({ url: "/api/sessions/s1/images/tail/0", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload).toEqual(Buffer.from(data, "base64"));
  } finally {
    await ctx.close();
  }
});

it("实时图片对账只接受换行提交后的完整记录", async () => {
  const ctx = makeTestContext();
  try {
    const file = join(ctx.dir, "live.jsonl");
    const observed = { timestamp: 123, content: [{ type: "image", mimeType: "image/png", data: "AQID" }] };
    const line = JSON.stringify({ id: "live", type: "message", message: { role: "user", ...observed } });
    writeFileSync(file, `${imageLine("prior", "AAAA")}\n${line.slice(0, -1)}`);
    expect(await findPersistedUserImages(file, observed)).toBeNull();
    appendFileSync(file, "}");
    expect(await findPersistedUserImages(file, observed)).toBeNull();
    appendFileSync(file, "\n");
    expect(await findPersistedUserImages(file, observed)).toEqual({
      imageRef: "live", images: [{ mimeType: "image/png", bytes: 3 }],
    });
  } finally {
    await ctx.close();
  }
});
