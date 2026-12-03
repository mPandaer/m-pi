import {
  createServer, request as httpRequest, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { SESSION_COOKIE, verifySessionToken } from "../auth.js";
import { magpieThemeCss, THEME_PATH } from "./theme.js";

export interface MagpieProxyOptions {
  pageUrl: string;
  pageKey: string;
  port: number;
  host?: string;
  cookieSecret: string;
  now(): number;
}

export interface MagpieProxy { port: number; close(): Promise<void> }

/** 上游 page 端口推导出的 cookie 名，例如 magpie_web_3430。 */
export function pageCookieName(pageUrl: string): string {
  const { port, protocol } = new URL(pageUrl);
  return `magpie_web_${port || (protocol === "https:" ? "443" : "80")}`;
}

const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
];
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const THEME_LINK = `<link rel="stylesheet" href="${THEME_PATH}">`;

function endToEndHeaders(headers: IncomingMessage["headers"]): OutgoingHttpHeaders {
  const result = { ...headers };
  for (const name of HOP_BY_HOP) delete result[name];
  for (const name of headers.connection?.split(",") ?? []) delete result[name.trim().toLowerCase()];
  return result;
}

function cookieValue(cookie: string | undefined, name: string): string | undefined {
  for (const part of cookie?.split(";") ?? []) {
    const equals = part.indexOf("=");
    if (equals >= 0 && part.slice(0, equals).trim() === name) return part.slice(equals + 1).trim();
  }
  return undefined;
}

function hasSameOrigin(req: IncomingMessage): boolean {
  const source = req.headers.origin ?? req.headers.referer;
  const url = source === undefined ? null : URL.parse(source);
  return !!url?.host && url.host === req.headers.host;
}

function sendMessage(res: ServerResponse, status: number, title: string, hint = ""): void {
  const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{margin:2rem;background:#1e1f22;color:#dfe1e5;font:1rem system-ui,sans-serif}</style><h1>${title}</h1>${hint}</html>`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  }).end(body);
}

function relayResponse(req: IncomingMessage, res: ServerResponse, upstream: IncomingMessage): void {
  const headers = endToEndHeaders(upstream.headers);
  const cookies = upstream.headers["set-cookie"]?.filter((cookie) =>
    !cookie.split("=", 1)[0]?.trim().startsWith("magpie_web_"));
  if (headers["set-cookie"] && cookies?.length) headers["set-cookie"] = cookies;
  else delete headers["set-cookie"];

  const status = upstream.statusCode ?? 502;
  const mediaType = upstream.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  const encoding = upstream.headers["content-encoding"]?.trim().toLowerCase();
  if (mediaType !== "text/html" || req.method === "HEAD" || status === 204 || status === 206 || status === 304 ||
      (encoding && encoding !== "identity")) {
    res.writeHead(status, headers);
    upstream.pipe(res);
    return;
  }

  const chunks: Buffer[] = [];
  upstream.on("data", (chunk: Buffer) => chunks.push(chunk));
  upstream.on("end", () => {
    const body = Buffer.concat(chunks);
    // latin1 保证字符偏移等于字节偏移，仅插入 ASCII 链接，不转码原页面。
    const headEnd = /<\/head>/i.exec(body.toString("latin1"))?.index;
    const rewritten = headEnd === undefined ? body
      : Buffer.concat([body.subarray(0, headEnd), Buffer.from(THEME_LINK), body.subarray(headEnd)]);
    if (headEnd !== undefined) delete headers.etag;
    headers["content-length"] = rewritten.length;
    res.writeHead(status, headers).end(rewritten);
  });
}

export async function startMagpieProxy(options: MagpieProxyOptions): Promise<MagpieProxy> {
  const upstream = new URL(options.pageUrl);
  const magpieCookie = pageCookieName(options.pageUrl);
  const makeRequest = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const server = createServer((req, res) => {
    if (!verifySessionToken(options.cookieSecret, cookieValue(req.headers.cookie, SESSION_COOKIE), options.now())) {
      sendMessage(res, 401, "请先登录 m-pi");
      return;
    }
    if (!READ_METHODS.has(req.method ?? "") && !hasSameOrigin(req)) {
      sendMessage(res, 403, "请求来源不匹配");
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && req.url === THEME_PATH) {
      const body = magpieThemeCss();
      res.writeHead(200, {
        "content-type": "text/css; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
      }).end(body);
      return;
    }

    const headers = endToEndHeaders(req.headers);
    delete headers["accept-encoding"];
    headers.host = upstream.host;
    if (headers.origin !== undefined) headers.origin = upstream.origin;
    if (headers.referer !== undefined) headers.referer = `${upstream.origin}/`;
    const cookie = typeof headers.cookie === "string" ? headers.cookie : "";
    if (cookieValue(cookie, magpieCookie) === undefined) {
      headers.cookie = `${cookie ? `${cookie}; ` : ""}${magpieCookie}=${options.pageKey}`;
    }
    if (headers["content-length"] === undefined &&
        (req.headers["transfer-encoding"] !== undefined || req.headers["content-length"] !== undefined)) {
      // 上一跳的分帧已经被 Node 解开；为下一跳有请求体的消息重新分帧。
      headers["transfer-encoding"] = "chunked";
    }

    const fail = () => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendMessage(res, 502, "magpie 未运行", "<p>请运行 <code>magpie serve --web</code> 启动。</p>");
    };
    try {
      const outgoing = makeRequest(upstream, { method: req.method, path: req.url, headers }, (incoming) => {
        incoming.on("error", fail);
        relayResponse(req, res, incoming);
      });
      outgoing.on("error", fail);
      res.on("close", () => { if (!res.writableFinished) outgoing.destroy(); });
      req.on("error", () => outgoing.destroy());
      req.pipe(outgoing);
    } catch {
      // 请求构造错误可能带有请求头信息，不对外返回或记录原始异常。
      fail();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("magpie 反代未监听 TCP 端口");
  return {
    port: address.port,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
