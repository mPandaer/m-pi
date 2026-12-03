import { createServer, type IncomingHttpHeaders } from "node:http";

export const FAKE_MAGPIE_PAGE_KEY = "0123456789abcdef0123456789abcdef";
const HOST = "127.0.0.1";
const HTML = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>fake magpie</title></head>
<body><h1>fake magpie providers</h1><script>void fetch("/api/state");</script></body></html>`;

export async function startFakeMagpie(port = 0, pageKey = FAKE_MAGPIE_PAGE_KEY) {
  const hits: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", `http://${HOST}`).pathname;
    const cookie = `magpie_web_${port}=${pageKey}`;
    const authenticated = request.headers.cookie?.split(";").some((part) => part.trim() === cookie);
    if (request.method === "GET" && pathname === "/") {
      if (!authenticated) {
        response.writeHead(401, { "content-type": "text/html; charset=utf-8" })
          .end("<!doctype html><meta charset=utf-8><h1>假 magpie 拒绝了页面密钥</h1>");
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML);
    } else if (request.method === "GET" && pathname === "/api/state") {
      hits.push(request.headers);
      if (!authenticated) {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end('{"providers":[]}');
    } else if (request.method === "GET" && pathname === "/api/hello") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"name":"magpie","version":"0.1.5447"}');
    } else {
      response.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("假 magpie 未监听 TCP 端口");
  port = address.port;

  let closing: Promise<void> | undefined;
  return {
    port,
    url: `http://${HOST}:${port}`,
    hits,
    close: (): Promise<void> => {
      closing ??= new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
