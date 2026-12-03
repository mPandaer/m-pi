// 反代以滑动窗口检查每种响应体，安全的非 HTML 响应仍逐字节透传。
import {
  createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server,
} from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken, SESSION_COOKIE, SESSION_TTL_MS } from "../src/server/auth.js";
import { MAX_HTML_BYTES, pageCookieName, startMagpieProxy, type MagpieProxy } from "../src/server/magpie/proxy.js";
import { magpieThemeCss, THEME_PATH } from "../src/server/magpie/theme.js";

const host = "127.0.0.1";
const cookieSecret = "secret";
const pageKey = "test-server-page-key";
const now = Date.now();
const sessionCookie = `${SESSION_COOKIE}=${createSessionToken(cookieSecret, now)}`;
const html = '<!doctype html><html><head><title>模型</title></head><body></body></html>';
const binary = Buffer.from([0, 255, 128, 10, 13]);
const css = "body { color: red }";
const largeJson = Buffer.from(JSON.stringify({ models: "模型".repeat(34_000) }));
const fixtureKey = 'test page"key\\value';

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function send(port: number, path: string, options: {
  method?: string; headers?: OutgoingHttpHeaders; body?: Buffer; signal?: AbortSignal;
} = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const { method, headers, signal } = options;
    const req = request({ host, port, path, method, headers, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe("startMagpieProxy", () => {
  let upstream: Server;
  let proxy: MagpieProxy | undefined;
  let port: number;
  let upstreamOrigin: string;
  let upstreamCookie: string;
  let stalled: ReturnType<typeof Promise.withResolvers<void>>;
  let stalledUpstreamClosed: ReturnType<typeof Promise.withResolvers<void>>;
  let releaseKey: ReturnType<typeof Promise.withResolvers<void>>;
  let earlyUpstreamClosed: ReturnType<typeof Promise.withResolvers<void>>;
  const hits: { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];

  beforeEach(async () => {
    hits.length = 0;
    stalled = Promise.withResolvers<void>();
    stalledUpstreamClosed = Promise.withResolvers<void>();
    earlyUpstreamClosed = Promise.withResolvers<void>();
    releaseKey = Promise.withResolvers<void>();
    upstream = createServer(async (req, res) => {
      if (req.url === "/early-response") {
        req.socket.once("close", () => earlyUpstreamClosed.resolve());
        res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(html) }).end(html);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });

      let body: string | Buffer;
      let contentType: string;
      let status = 200;
      const responseHeaders: OutgoingHttpHeaders = {};
      const receivedKey = req.headers.cookie?.split(/;\s*/)
        .find((cookie) => cookie.startsWith(`${upstreamCookie}=`))?.slice(upstreamCookie.length + 1);
      switch (req.url?.split("?", 1)[0]) {
        case "/api/state":
          body = JSON.stringify({ origin: req.headers.origin });
          contentType = "application/json";
          break;
        case "/echo-json":
          body = JSON.stringify({ key: receivedKey });
          contentType = "application/json";
          break;
        case "/echo-encoded":
          body = encodeURIComponent(receivedKey!);
          contentType = "text/plain";
          break;
        case "/echo-split":
        case "/echo-after-headers": {
          const fragment = receivedKey!.slice(0, 8);
          res.once("close", () => stalledUpstreamClosed.resolve());
          if (req.url === "/echo-after-headers") {
            res.write(".".repeat(2 * pageKey.length));
            await releaseKey.promise;
            if (res.destroyed) return;
          }
          // 不提供 Content-Type，并将密钥拆到两个 HTTP 数据块。
          res.write(fragment);
          res.write(receivedKey!.slice(fragment.length));
          if (req.url === "/echo-split") res.end();
          return;
        }
        case "/large-json":
          body = largeJson;
          contentType = "application/json";
          break;
        case "/large-html": {
          res.writeHead(200, { "content-type": "text/html" });
          const chunk = Buffer.alloc(64 * 1024, "x");
          // 写到 5 MiB 或等到反代断开，任一情况都不主动结束响应。
          res.once("close", () => stalledUpstreamClosed.resolve());
          for (let bytes = 0; bytes < 5 * 1024 * 1024 && !res.destroyed; bytes += chunk.length) {
            res.write(chunk);
          }
          return;
        }
        case "/echo-html":
          body = html.replace("</body>", `${receivedKey}</body>`);
          contentType = "text/html";
          break;
        case "/echo-location":
          res.writeHead(302, { location: `/?magpie_web_3430=${receivedKey}` }).end();
          return;
        case "/echo-header":
          body = html;
          contentType = "text/html";
          responseHeaders["x-echo"] = receivedKey;
          responseHeaders["set-cookie"] = [`echo=${receivedKey}`, "preference=dark; Path=/"];
          break;
        case "/gzip-html":
          body = gzipSync(html.replace("</body>", `${receivedKey}</body>`));
          contentType = "text/html";
          responseHeaders["content-encoding"] = "gzip";
          responseHeaders.location = "/not-forwarded";
          break;
        case "/partial-html":
        case "/empty-partial-html":
          status = 206;
          body = req.url === "/partial-html" ? html.slice(0, 10) : "";
          contentType = "text/html";
          break;
        case "/empty-gzip-partial-html":
          status = 206;
          body = "";
          contentType = "text/html";
          responseHeaders["content-encoding"] = "gzip";
          break;
        case "/range-unsatisfiable":
          status = 416;
          body = html;
          contentType = "text/html";
          responseHeaders["content-range"] = "bytes */75";
          break;
        case "/partial-binary":
          status = 206;
          body = binary;
          contentType = "application/octet-stream";
          responseHeaders["content-range"] = `bytes 0-${binary.length - 1}/${binary.length + 1}`;
          break;
        case "/no-content":
          res.writeHead(204, { "content-type": "text/html", "content-encoding": "gzip" }).end();
          return;
        case "/stall":
          res.once("close", () => stalledUpstreamClosed.resolve());
          stalled.resolve();
          return;
        case "/stall-after-headers":
          res.writeHead(200, { "content-type": "application/octet-stream" }).write(Buffer.alloc(64));
          return;
        case "/binary":
          body = binary;
          contentType = "application/octet-stream";
          break;
        case "/style.css":
          body = css;
          contentType = "text/css";
          break;
        default:
          body = html;
          contentType = "text/html; charset=utf-8";
      }
      res.writeHead(status, {
        "content-type": contentType,
        "content-length": Buffer.byteLength(body),
        "set-cookie": [`${upstreamCookie}=${pageKey}; HttpOnly`, "preference=dark; Path=/"],
        connection: "X-Upstream-Only",
        "x-upstream-only": "internal",
        ...responseHeaders,
      }).end(body);
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, host, resolve);
    });
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("假上游未监听 TCP 端口");
    upstreamOrigin = `http://${host}:${address.port}`;
    upstreamCookie = `magpie_web_${address.port}`;
    await startProxy();
  });

  async function startProxy(timeoutMs?: number, key = pageKey): Promise<void> {
    await proxy?.close();
    proxy = await startMagpieProxy({ pageUrl: upstreamOrigin, pageKey: key, port: 0, host, cookieSecret, now: () => now, timeoutMs });
    port = proxy.port;
  }

  afterEach(async () => {
    releaseKey.resolve();
    upstream?.closeAllConnections();
    await proxy?.close();
    proxy = undefined;
    if (upstream?.listening) await closeServer(upstream);
  });

  it("无有效会话时，页面、API 和本地主题都返回 401，不访问上游", async () => {
    const expired = createSessionToken(cookieSecret, now - SESSION_TTL_MS);
    for (const [path, cookie] of [
      ["/", undefined], ["/api/state", `${SESSION_COOKIE}=invalid`],
      ["/", `${SESSION_COOKIE}=${expired}`], [THEME_PATH, undefined],
    ] as const) {
      const res = await send(port, path, { headers: cookie === undefined ? {} : { cookie } });
      expect(res.status).toBe(401);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.body.toString()).toContain("请先登录 m-pi");
      expect(res.body.toString()).not.toContain(pageKey);
    }
    expect(hits).toHaveLength(0);
  });

  it("在 HTML 的 </head> 前注入主题链接，主题路由不访问上游", async () => {
    const headers = { cookie: sessionCookie };
    const res = await send(port, "/?theme=dark", { headers });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(html.replace("</head>", `<link rel="stylesheet" href="${THEME_PATH}"></head>`));
    expect(res.headers["content-length"]).toBe(String(res.body.length));
    expect(res.body.toString()).not.toContain(pageKey);
    expect(hits[0]?.url).toBe("/?theme=dark");

    const theme = await send(port, THEME_PATH, { headers });
    expect(theme.status).toBe(200);
    expect(theme.headers["content-type"]).toMatch(/^text\/css/);
    expect(theme.body.toString()).toBe(magpieThemeCss());
    expect(theme.body.toString()).not.toContain(pageKey);
    expect(hits).toHaveLength(1);
  });

  it("仅当浏览器缺少 magpie Cookie 时注入密钥，不向浏览器设置该 Cookie", async () => {
    const res = await send(port, "/api/state", { headers: { cookie: `${sessionCookie}; preference=dark` } });
    expect(hits[0]?.headers.cookie?.split(/;\s*/)).toEqual(["preference=dark", `${upstreamCookie}=${pageKey}`]);
    expect(res.headers["set-cookie"]).toEqual(["preference=dark; Path=/"]);
    expect(res.body.toString()).not.toContain(pageKey);

    await send(port, "/api/state", { headers: { cookie: `${sessionCookie}; ${upstreamCookie}=browser-key; ${SESSION_COOKIE}=duplicate` } });
    expect(hits[1]?.headers.cookie).toBe(`${upstreamCookie}=browser-key`);
  });

  it.each(["/echo-html", "/echo-json", "/echo-split", "/echo-location"])("阻断上游 %s 回显的页面密钥", async (path) => {
    const res = await send(port, path, { headers: { cookie: sessionCookie } });
    expect(res.status).toBe(502);
    expect(res.body.toString()).toContain(path === "/echo-location"
      ? "magpie 回显了页面密钥，已阻断" : "magpie 返回了无法检查的页面响应，已阻断");
    expect(res.body.toString()).not.toContain(pageKey);
    expect(res.headers.location).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it.each([
    ["/echo-encoded", encodeURIComponent(fixtureKey)],
    ["/echo-json", JSON.stringify(fixtureKey).slice(1, -1)],
  ])("阻断上游 %s 的编码密钥", async (path, encodedKey) => {
    // 直接启动反代，覆盖配置层不再接受的特殊字符。
    await startProxy(undefined, fixtureKey);
    const res = await send(port, path, { headers: { cookie: sessionCookie } });
    expect(hits[0]?.headers.cookie).toBe(`${upstreamCookie}=${fixtureKey}`);
    expect(res.status).toBe(502);
    expect(res.body.toString()).toContain("magpie 返回了无法检查的页面响应，已阻断");
    expect(res.body.toString()).not.toContain(encodedKey);
  });

  it("响应开始后发现密钥时断开两端，客户端未收到密钥片段", async () => {
    const chunks: Buffer[] = [];
    let status: number | undefined;
    const reply = new Promise<void>((resolve, reject) => {
      const req = request({ host, port, path: "/echo-after-headers", headers: { cookie: sessionCookie } }, (res) => {
        status = res.statusCode;
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          releaseKey.resolve();
        });
        res.on("error", reject);
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.end();
    });
    await Promise.all([expect(reply).rejects.toHaveProperty("code", "ECONNRESET"), stalledUpstreamClosed.promise]);
    expect(status).toBe(200);
    expect(Buffer.concat(chunks).toString()).toMatch(/^\.+$/);
  }, 1_000);

  it("超过 4 MiB 的 HTML 在上游结束前返回 502 并断开上游", async () => {
    expect(MAX_HTML_BYTES).toBe(4_194_304);
    const res = await send(port, "/large-html", {
      headers: { cookie: sessionCookie }, signal: AbortSignal.timeout(2_000),
    });
    expect(res.status).toBe(502);
    expect(res.body.toString()).toContain("magpie 页面过大，无法检查，已阻断");
    expect(res.body.toString()).not.toContain(pageKey);
    await stalledUpstreamClosed.promise;
  }, 2_500);

  it("移除回显页面密钥的普通响应头，保留其他内容", async () => {
    const res = await send(port, "/echo-header", { headers: { cookie: sessionCookie } });
    expect(res.status).toBe(200);
    expect(res.headers["x-echo"]).toBeUndefined();
    expect(res.headers["set-cookie"]).toEqual(["preference=dark; Path=/"]);
    expect(res.body.toString()).toContain(THEME_PATH);
  });

  it.each(["/gzip-html", "/partial-html", "/empty-gzip-partial-html"])("阻断无法检查的上游 HTML：%s", async (path) => {
    const res = await send(port, path, { headers: { cookie: sessionCookie } });
    expect(res.status).toBe(502);
    expect(res.body.toString()).toContain("magpie 返回了无法检查的页面响应，已阻断");
    expect(res.body.toString()).not.toContain(pageKey);
    expect(res.headers.location).toBeUndefined();
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("HTML HEAD 不返回响应体或原始 Content-Length", async () => {
    const res = await send(port, "/", { method: "HEAD", headers: { cookie: sessionCookie } });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(0);
    expect(res.headers["content-length"]).toBeUndefined();
  });

  it("不改写无响应体的 204 和 206，以及非 HTML 的 206", async () => {
    const headers = { cookie: sessionCookie };
    const noContent = await send(port, "/no-content", { headers });
    expect(noContent.status).toBe(204);
    expect(noContent.body).toHaveLength(0);
    expect(noContent.headers["content-encoding"]).toBe("gzip");

    const emptyPartial = await send(port, "/empty-partial-html", { headers });
    expect(emptyPartial.status).toBe(206);
    expect(emptyPartial.body).toHaveLength(0);
    expect(emptyPartial.headers["content-length"]).toBe("0");

    const partial = await send(port, "/partial-binary", { headers });
    expect(partial.status).toBe(206);
    expect(partial.body).toEqual(binary);
    expect(partial.headers["content-range"]).toBe(`bytes 0-${binary.length - 1}/${binary.length + 1}`);
    expect(partial.headers["content-length"]).toBe(String(binary.length));
  });

  it("416 HTML 保留 Content-Range 并注入主题", async () => {
    const res = await send(port, "/range-unsatisfiable", { headers: { cookie: sessionCookie } });
    expect(res.status).toBe(416);
    expect(res.headers["content-range"]).toBe("bytes */75");
    expect(res.body.toString()).toContain(THEME_PATH);
  });

  it("上游提前响应时完整返回页面并断开未完成的上传", async () => {
    const clientClosed = Promise.withResolvers<void>();
    const reply = new Promise<Reply>((resolve, reject) => {
      const req = request({ host, port, path: "/early-response", method: "POST", headers: {
        cookie: sessionCookie, origin: `http://${host}:${port}`, "content-length": 100,
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.on("socket", (socket) => socket.once("close", () => clientClosed.resolve()));
      // 不调用 end，故意让代理在上传未完成时收到完整的上游响应。
      req.write("partial");
    });
    const res = await reply;
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(html.replace("</head>", `<link rel="stylesheet" href="${THEME_PATH}"></head>`));
    await Promise.all([clientClosed.promise, earlyUpstreamClosed.promise]);
    await proxy!.close();
    proxy = undefined;
  }, 1_000);

  it("上游未响应时在期限内返回 502 并可关闭反代", async () => {
    await startProxy(50);
    const res = await send(port, "/stall", { headers: { cookie: sessionCookie }, signal: AbortSignal.timeout(1_000) });
    expect(res.status).toBe(502);
    expect(res.body.toString()).toContain("magpie 响应超时");
    expect(res.body.toString()).not.toContain(pageKey);
    await stalledUpstreamClosed.promise;
    await proxy!.close();
    proxy = undefined;
  });

  it("转发响应头之后超时时断开响应", async () => {
    await startProxy(50);
    await expect(send(port, "/stall-after-headers", {
      headers: { cookie: sessionCookie }, signal: AbortSignal.timeout(1_000),
    })).rejects.toHaveProperty("code", "ECONNRESET");
  });

  it("关闭反代会取消未到期限的上游请求", async () => {
    const reply = send(port, "/stall", { headers: { cookie: sessionCookie }, signal: AbortSignal.timeout(1_000) });
    await Promise.all([
      expect(reply).rejects.toHaveProperty("code", "ECONNRESET"),
      stalled.promise.then(() => proxy!.close()),
      stalledUpstreamClosed.promise,
    ]);
    proxy = undefined;
  });

  it("客户端中止时取消上游请求", async () => {
    const controller = new AbortController();
    const reply = send(port, "/stall", { headers: { cookie: sessionCookie }, signal: controller.signal });
    await Promise.all([
      expect(reply).rejects.toHaveProperty("code", "ABORT_ERR"),
      stalled.promise.then(() => controller.abort()),
      stalledUpstreamClosed.promise,
    ]);
  });

  it("改写 Host、Origin 和 Referer，去掉压缩与逐跳请求和响应头", async () => {
    const browserOrigin = `http://${host}:${port}`;
    const res = await send(port, "/api/state", { headers: {
      cookie: sessionCookie, origin: browserOrigin, referer: `${browserOrigin}/?theme=dark`,
      "accept-encoding": "gzip, br", connection: "X-Client-Only, Keep-Alive", "x-client-only": "internal",
      "keep-alive": "timeout=5", "proxy-authorization": "Basic ignored",
    } });
    const seen = hits[0]?.headers;
    expect(seen?.host).toBe(new URL(upstreamOrigin).host);
    expect(seen?.origin).toBe(upstreamOrigin);
    expect(seen?.referer).toBe(`${upstreamOrigin}/`);
    expect(seen?.["accept-encoding"]).toBeUndefined();
    expect(seen?.["x-client-only"]).toBeUndefined();
    expect(seen?.["keep-alive"]).toBeUndefined();
    expect(seen?.["proxy-authorization"]).toBeUndefined();
    expect(res.headers["x-upstream-only"]).toBeUndefined();
    expect(res.headers.connection).not.toContain("X-Upstream-Only");
    expect(JSON.parse(res.body.toString())).toEqual({ origin: upstreamOrigin });
  });

  it("POST 缺少同源 Origin 或 Referer 时返回 403，不访问上游", async () => {
    for (const origin of [undefined, "null", "http://evil.example"]) {
      const res = await send(port, "/api/state", { method: "POST", headers: {
        cookie: sessionCookie, ...(origin === undefined ? {} : { origin }), "x-forwarded-host": "evil.example",
      } });
      expect(res.status).toBe(403);
      expect(res.body.toString()).not.toContain(pageKey);
    }
    expect(hits).toHaveLength(0);
  });

  it("按客户端的 Host 验证 POST 来源，改写后原样转发请求体", async () => {
    const browserHost = `mpi.example:${port}`;
    const browserOrigin = `http://${browserHost}`;
    const headers = { cookie: sessionCookie, host: browserHost };
    const body = Buffer.from([0, 255, 1, 13, 10]);
    const res = await send(port, "/api/state?update=1", {
      method: "POST", headers: { ...headers, origin: browserOrigin }, body,
    });
    expect(res.status).toBe(200);
    expect(hits[0]).toMatchObject({ method: "POST", url: "/api/state?update=1", body });
    expect(hits[0]?.headers.origin).toBe(upstreamOrigin);

    const fallback = await send(port, "/api/state", {
      method: "POST", headers: { ...headers, referer: `${browserOrigin}/page`, "content-length": body.length }, body,
    });
    expect(fallback.status).toBe(200);
    expect(hits[1]?.body).toEqual(body);
    expect(hits[1]?.headers.referer).toBe(`${upstreamOrigin}/`);
  });

  it("JSON、CSS 和二进制响应保持字节与 Content-Length 不变", async () => {
    for (const [path, expected, contentType] of [
      ["/api/state", Buffer.from("{}"), "application/json"],
      ["/large-json", largeJson, "application/json"],
      ["/style.css", Buffer.from(css), "text/css"],
      ["/binary", binary, "application/octet-stream"],
    ] as const) {
      const res = await send(port, path, { headers: { cookie: sessionCookie } });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe(contentType);
      expect(res.headers["content-length"]).toBe(String(expected.length));
      expect(res.body).toEqual(expected);
    }
  });

  it("上游关闭后返回不含密钥的 502 提示页", async () => {
    await closeServer(upstream);
    const res = await send(port, "/", { headers: { cookie: sessionCookie } });
    expect(res.status).toBe(502);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.body.toString()).toContain("magpie 未运行");
    expect(res.body.toString()).toContain("magpie serve --web");
    expect(res.body.toString()).not.toContain(pageKey);
  });
});

it("pageCookieName 使用 magpie 页面端口", () => {
  expect(pageCookieName("http://127.0.0.1:3430")).toBe("magpie_web_3430");
});
