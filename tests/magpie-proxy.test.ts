import {
  createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server,
} from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken, SESSION_COOKIE, SESSION_TTL_MS } from "../src/server/auth.js";
import { pageCookieName, startMagpieProxy, type MagpieProxy } from "../src/server/magpie/proxy.js";
import { magpieThemeCss, THEME_PATH } from "../src/server/magpie/theme.js";

const host = "127.0.0.1";
const cookieSecret = "secret";
const pageKey = "test-server-page-key";
const now = Date.now();
const sessionCookie = `${SESSION_COOKIE}=${createSessionToken(cookieSecret, now)}`;
const html = '<!doctype html><html><head><title>模型</title></head><body></body></html>';
const binary = Buffer.from([0, 255, 128, 10, 13]);
const css = "body { color: red }";

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function send(port: number, path: string, options: {
  method?: string; headers?: OutgoingHttpHeaders; body?: Buffer;
} = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method: options.method, headers: options.headers }, (res) => {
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
  const hits: { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];

  beforeEach(async () => {
    hits.length = 0;
    upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });

      let body: string | Buffer;
      let contentType: string;
      switch (req.url?.split("?", 1)[0]) {
        case "/api/state":
          // 只回显 Origin；用 hits 验证 Cookie，不把假密钥返回给客户端。
          body = JSON.stringify({ origin: req.headers.origin });
          contentType = "application/json";
          break;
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
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": Buffer.byteLength(body),
        "set-cookie": [`${upstreamCookie}=${pageKey}; HttpOnly`, "preference=dark; Path=/"],
        connection: "X-Upstream-Only",
        "x-upstream-only": "internal",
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
    proxy = await startMagpieProxy({ pageUrl: upstreamOrigin, pageKey, port: 0, host, cookieSecret, now: () => now });
    port = proxy.port;
  });

  afterEach(async () => {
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
    const res = await send(port, "/api/state", { headers: { cookie: sessionCookie } });
    expect(hits[0]?.headers.cookie?.split(/;\s*/)).toContain(`${upstreamCookie}=${pageKey}`);
    expect(res.headers["set-cookie"]).toEqual(["preference=dark; Path=/"]);
    expect(res.body.toString()).not.toContain(pageKey);

    await send(port, "/api/state", { headers: { cookie: `${sessionCookie}; ${upstreamCookie}=browser-key` } });
    expect(hits[1]?.headers.cookie?.split(/;\s*/)).toContain(`${upstreamCookie}=browser-key`);
    expect(hits[1]?.headers.cookie).not.toContain(pageKey);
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
