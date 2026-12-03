import {
  createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders,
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
  timeoutMs?: number;
  now(): number;
}

export interface MagpieProxy { port: number; close(): Promise<void> }

/** 上游 page 端口推导出的 cookie 名，例如 magpie_web_3430。 */
export function pageCookieName(pageUrl: string): string {
  const { port, protocol } = new URL(pageUrl);
  return `magpie_web_${port || (protocol === "https:" ? "443" : "80")}`;
}

export const UPSTREAM_TIMEOUT_MS = 30_000;
export const MAX_HTML_BYTES = 4_194_304;

const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
];
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const THEME_LINK = `<link rel="stylesheet" href="${THEME_PATH}">`;
const UNINSPECTABLE = "magpie 返回了无法检查的页面响应，已阻断";

function pageKeyForms(key: string): string[] {
  const forms = [...new Set([key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])];
  // 若较短的形式已能命中，则无需再搜索包含它的较长形式。
  return forms.filter((form) => !forms.some((other) => form !== other && form.includes(other)));
}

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

function relayResponse(
  req: IncomingMessage, res: ServerResponse, upstream: IncomingMessage, keyForms: string[], needles: Buffer[],
  rejectUpstream: (title: string) => void,
): void {
  const containsKey = (value: string) => keyForms.some((form) => value.includes(form));
  const block = (title = UNINSPECTABLE) => {
    rejectUpstream(title);
    upstream.destroy();
  };
  if (upstream.headers.location && containsKey(upstream.headers.location)) {
    block("magpie 回显了页面密钥，已阻断");
    return;
  }
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(endToEndHeaders(upstream.headers))) {
    if (name === "set-cookie" && Array.isArray(value)) {
      const cookies = value.filter((cookie) =>
        !cookie.split("=", 1)[0]?.trim().startsWith("magpie_web_") && !containsKey(cookie));
      if (cookies.length) headers[name] = cookies;
    } else if (value !== undefined && !(Array.isArray(value) ? value : [String(value)]).some(containsKey)) {
      headers[name] = value;
    }
  }

  const status = upstream.statusCode ?? 502;
  const isHtml = upstream.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() === "text/html";
  if (isHtml && req.method === "HEAD") delete headers["content-length"];
  if (req.method === "HEAD" || status === 204 || status === 304) {
    res.writeHead(status, headers);
    upstream.pipe(res);
    return;
  }

  const encoding = upstream.headers["content-encoding"]?.trim().toLowerCase();
  if (encoding !== undefined && encoding !== "identity") {
    block();
    return;
  }

  const chunks: Buffer[] = [];
  let htmlBytes = 0;
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const hasKey = (buffer: Buffer) => needles.some((needle) => buffer.includes(needle));
  let tail = Buffer.alloc(0);
  let blocked = false;
  upstream.on("data", (chunk: Buffer) => {
    if (blocked || res.destroyed) return;
    const window = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    // 检查每种响应体；保留窗口尾部，避免把跨块密钥的任何部分发给浏览器。
    const tooLarge = isHtml && (htmlBytes += chunk.length) > MAX_HTML_BYTES;
    if (tooLarge || (isHtml && status === 206) || hasKey(window)) {
      blocked = true;
      block(tooLarge ? "magpie 页面过大，无法检查，已阻断" : UNINSPECTABLE);
      return;
    }
    const safeBytes = Math.max(0, window.length - overlap);
    tail = Buffer.from(window.subarray(safeBytes));
    if (isHtml) {
      chunks.push(chunk);
    } else if (safeBytes > 0) {
      if (!res.headersSent) res.writeHead(status, headers);
      if (!res.write(window.subarray(0, safeBytes))) {
        upstream.pause();
        res.once("drain", () => upstream.resume());
      }
    }
  });
  upstream.on("end", () => {
    if (blocked || res.destroyed || res.writableEnded) return;
    if (!isHtml || status === 206) {
      if (!res.headersSent) res.writeHead(status, headers);
      res.end(tail);
      return;
    }
    const body = Buffer.concat(chunks, htmlBytes);
    // latin1 保证字符偏移等于字节偏移，仅插入 ASCII 链接，不转码原页面。
    const headEnd = /<\/head>/i.exec(body.toString("latin1"))?.index;
    const rewritten = headEnd === undefined ? body
      : Buffer.concat([body.subarray(0, headEnd), Buffer.from(THEME_LINK), body.subarray(headEnd)]);
    if (hasKey(rewritten) || containsKey(rewritten.toString("latin1"))) {
      block();
      return;
    }
    if (headEnd !== undefined) delete headers.etag;
    headers["content-length"] = rewritten.length;
    res.writeHead(status, headers).end(rewritten);
  });
}

export async function startMagpieProxy(options: MagpieProxyOptions): Promise<MagpieProxy> {
  const upstream = new URL(options.pageUrl);
  const magpieCookie = pageCookieName(options.pageUrl);
  const makeRequest = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const keyForms = pageKeyForms(options.pageKey);
  const needles = keyForms.map((form) => Buffer.from(form));
  const cancelUpstreamRequests = new Set<() => void>();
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
    const cookies = typeof headers.cookie === "string" ? headers.cookie.split(";") : [];
    const cookie = cookies.map((part) => part.trim())
      .filter((part) => part && part.split("=", 1)[0]?.trim() !== SESSION_COOKIE).join("; ");
    headers.cookie = cookieValue(cookie, magpieCookie) === undefined
      ? `${cookie ? `${cookie}; ` : ""}${magpieCookie}=${options.pageKey}` : cookie;
    if (headers["content-length"] === undefined &&
        (req.headers["transfer-encoding"] !== undefined || req.headers["content-length"] !== undefined)) {
      // 上一跳的分帧已经被 Node 解开；为下一跳有请求体的消息重新分帧。
      headers["transfer-encoding"] = "chunked";
    }

    const offline = "magpie 未运行";
    const startHint = "<p>请运行 <code>magpie serve --web</code> 启动。</p>";
    let outgoing: ClientRequest;
    try {
      outgoing = makeRequest(upstream, { method: req.method, path: req.url, headers });
    } catch {
      // 请求构造错误可能带有请求头信息，不对外返回或记录原始异常。
      sendMessage(res, 502, offline, startHint);
      return;
    }

    let responseDone = false;
    let settled = false;
    const settle = () => {
      if (settled || !responseDone || (!req.readableEnded && !req.destroyed)) return;
      settled = true;
      clearTimeout(timer);
      cancelUpstreamRequests.delete(cancel);
    };
    const stopUpstream = () => {
      req.unpipe(outgoing);
      outgoing.destroy();
    };
    const cancel = () => {
      responseDone = true;
      stopUpstream();
      if (!req.readableEnded) req.destroy();
      settle();
    };
    const finishResponse = (abandonUpstream = false) => {
      if (responseDone) return;
      responseDone = true;
      if (abandonUpstream || !outgoing.writableFinished) stopUpstream();
      if (req.readableEnded || req.destroyed) {
        settle();
        return;
      }
      // 上游提前应答：等响应写完再销毁共享客户端连接的请求。
      if (res.writableFinished || res.destroyed) cancel();
      else res.once("finish", cancel);
    };
    const rejectUpstream = (title: string, hint?: string) => {
      if (!res.destroyed && !res.writableFinished) {
        if (res.headersSent) res.destroy();
        else sendMessage(res, 502, title, hint);
      }
      if (responseDone) cancel();
      else finishResponse(true);
    };
    // 期限覆盖上传和响应，不因持续收到部分数据而延长。
    const timer = setTimeout(() => rejectUpstream("magpie 响应超时"), timeoutMs);
    cancelUpstreamRequests.add(cancel);
    const fail = () => { if (!responseDone) rejectUpstream(offline, startHint); };
    outgoing.once("response", (incoming) => {
      incoming.once("error", fail);
      relayResponse(req, res, incoming, keyForms, needles, rejectUpstream);
      incoming.once("end", () => finishResponse());
    });
    outgoing.on("error", fail);
    res.once("close", () => { if (!res.writableFinished) cancel(); });
    req.once("end", settle);
    req.once("error", cancel);
    req.pipe(outgoing);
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
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      for (const cancel of cancelUpstreamRequests) cancel();
      server.closeAllConnections();
    }),
  };
}
