import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { defaultConfig, type MagpieConfig } from "../src/server/config.js";
import * as magpieStatus from "../src/server/magpie/status.js";
import { login, makeTestContext } from "./helpers/app.js";

const { buildMagpieStatus, probeMagpie } = magpieStatus;
const magpie = {
  pageUrl: "http://127.0.0.1:3430",
  pageKey: "0123456789abcdef",
} satisfies MagpieConfig;
const healthy = { pageReachable: true, gatewayReachable: true, version: "0.1.5447" };
const input = {
  config: { ...defaultConfig({ HOME: "/tmp" }), magpie },
  runtime: { proxyPort: 8788 },
  probe: healthy,
  requestHost: "192.168.9.101:8787",
  foreignProviders: 2,
};

describe("buildMagpieStatus", () => {
  it("未配置时提供配置指引并保留旧供应商计数", () => {
    expect(buildMagpieStatus({ ...input, config: { ...input.config, magpie: null }, probe: null })).toEqual({
      configured: false, pageReachable: false, gatewayReachable: false, proxyListening: false, foreignProviders: 2,
      notice: expect.stringMatching(/magpie 未配置.*set-magpie/),
    });
  });

  it("页面不可达时提示启动 magpie，并保留反代的错误页入口", () => {
    expect(buildMagpieStatus({ ...input, probe: { ...healthy, pageReachable: false } })).toMatchObject({
      pageReachable: false,
      embedUrl: "http://192.168.9.101:8788/?theme=dark",
      notice: expect.stringMatching(/magpie 未运行.*magpie serve --web/),
    });
  });

  it("启用 Secure Cookie 时不提供 iframe 地址", () => {
    const status = buildMagpieStatus({ ...input, config: { ...input.config, secureCookie: true } });
    expect(status.notice).toContain("HTTPS 部署暂不支持");
    expect(status).not.toHaveProperty("embedUrl");
  });

  it("publicOrigin 与访问地址不同主机时不提供 iframe 地址", () => {
    const config = { ...input.config, magpie: { ...magpie, publicOrigin: "http://other.example:8788" } };
    const status = buildMagpieStatus({ ...input, config });
    expect(status.notice).toContain("必须是同一主机");
    expect(status).not.toHaveProperty("embedUrl");
  });

  it("正常时用请求主机名和实际监听端口拼接地址", () => {
    expect(buildMagpieStatus(input)).toEqual({
      configured: true, ...healthy, proxyListening: true, foreignProviders: 2,
      embedUrl: "http://192.168.9.101:8788/?theme=dark",
    });
  });

  it("反代未监听时提供说明且没有 iframe 地址", () => {
    const status = buildMagpieStatus({ ...input, runtime: { proxyPort: null } });
    expect(status.proxyListening).toBe(false);
    expect(status.notice).toContain("反代未监听");
    expect(status).not.toHaveProperty("embedUrl");
  });

  it("IPv6 直连不推导 iframe 地址，提示配置 publicOrigin", () => {
    const status = buildMagpieStatus({ ...input, requestHost: "[::1]:8787" });
    expect(status.proxyListening).toBe(true);
    expect(status).not.toHaveProperty("embedUrl");
    expect(status.notice).toMatch(/仅监听 IPv4.*publicOrigin/);
  });

  it("IPv6 使用同主机的 publicOrigin，旧版本只提示不阻止使用", () => {
    const config = { ...input.config, magpie: { ...magpie, publicOrigin: "http://[::1]:18788/" } };
    expect(buildMagpieStatus({ ...input, config, requestHost: "[::1]:8787", probe: { ...healthy, version: "0.1.999" } }))
      .toMatchObject({ embedUrl: "http://[::1]:18788/?theme=dark", version: "0.1.999", notice: expect.stringContaining("未在该版本上验证") });
  });

  it("验证版本的预发行版也只提示，不阻止使用", () => {
    const status = buildMagpieStatus({ ...input, probe: { ...healthy, version: "0.1.5447-rc.1" } });
    expect(status.notice).toContain("未在该版本上验证");
    expect(status.embedUrl).toBeDefined();
  });

  it("Host 不是有效的主机地址时不抛错，也不提供 iframe 地址", () => {
    const status = buildMagpieStatus({ ...input, requestHost: "*.example:8787" });
    expect(status).not.toHaveProperty("embedUrl");
    expect(status.notice).toContain("Host");
  });
});

describe("probeMagpie", () => {
  it("并行 GET 页面与默认网关，只给页面探测发送 key，不跟随重定向", async () => {
    let finishPage!: (response: Response) => void;
    const page = new Promise<Response>((resolve) => { finishPage = resolve; });
    const fetchImpl = vi.fn<typeof fetch>((url) => {
      if (String(url) === "http://127.0.0.1:3430/") return page;
      expect(String(url)).toBe("http://127.0.0.1:3425/api/hello");
      finishPage(new Response(null, { status: 302 }));
      return Promise.resolve(Response.json({ name: "magpie", version: healthy.version }));
    });
    await expect(probeMagpie(magpie, fetchImpl)).resolves.toEqual(healthy);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({
      method: "GET", redirect: "manual", signal: expect.any(AbortSignal),
      headers: { cookie: `magpie_web_3430=${magpie.pageKey}` },
    }));
    expect(fetchImpl).toHaveBeenNthCalledWith(2, expect.anything(), {
      method: "GET", redirect: "manual", signal: expect.any(AbortSignal),
    });
  });

  it.each([401, 403])("页面返回 %i 时单独提示密钥被拒绝，不显示上游响应", async (code) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/api/hello")
      ? Response.json({ name: "magpie", version: healthy.version })
      : new Response(`上游诊断：${magpie.pageKey}`, { status: code }));
    const probe = await probeMagpie(magpie, fetchImpl);
    const status = buildMagpieStatus({ ...input, probe });
    expect(status.pageReachable).toBe(false);
    expect(status.notice).toContain("MAGPIE_WEB_KEY 可能已变更，请与 magpie 的启动参数核对");
    expect(status.notice).not.toContain("magpie 未运行");
    expect(status.notice).not.toContain(magpie.pageKey);
    expect(status.notice).not.toContain("上游诊断");
  });

  it("页面返回 403 后响应体出错，仍提示密钥被拒绝", async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      pull() { throw new Error("上游响应体中断"); },
    }), { status: 403 });
    const reader = response.body!.getReader();
    await expect(reader.read()).rejects.toThrow("上游响应体中断");
    reader.releaseLock();
    const fetchImpl = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/api/hello")
      ? Response.json({ name: "magpie", version: healthy.version })
      : response);
    const probe = await probeMagpie(magpie, fetchImpl);
    const status = buildMagpieStatus({ ...input, probe });
    expect(probe).toMatchObject({ pageReachable: false, pageKeyRejected: true });
    expect(status.notice).toContain("MAGPIE_WEB_KEY 可能已变更");
    expect(status.notice).not.toContain("magpie 未运行");
  });

  it("页面连接被拒绝时提示 magpie 未运行，而不是密钥被拒绝", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("连接被拒绝"));
    const probe = await probeMagpie(magpie, fetchImpl);
    const status = buildMagpieStatus({ ...input, probe });
    expect(status.pageReachable).toBe(false);
    expect(status.notice).toContain("magpie 未运行");
    expect(status.notice).not.toContain("MAGPIE_WEB_KEY");
  });

  it("页面超时和网关拒绝都返回 false", async () => {
    const signal = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal.signal);
    try {
      const fetchImpl = vi.fn<typeof fetch>((url, options) => {
        if (String(url).endsWith("/api/hello")) return Promise.reject(new TypeError("连接被拒绝"));
        return new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
        });
      });
      const result = probeMagpie(magpie, fetchImpl);
      signal.abort(new DOMException("请求超时", "TimeoutError"));
      const probe = await result;
      expect(probe).toEqual({ pageReachable: false, gatewayReachable: false });
      expect(buildMagpieStatus({ ...input, probe }).notice).toContain("magpie 未运行");
      expect(timeout).toHaveBeenCalledWith(2000);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    () => Response.json({ name: "magpie" }),
    () => Response.json({ name: "other", version: "0.1.5447" }),
    () => Response.json({ name: "magpie", version: "0.1.5447\t" }),
    () => Response.json({ name: "magpie", version: "v".repeat(33) }),
    () => Response.json({ name: "magpie", version: `v0.1.${magpie.pageKey}` }),
    () => new Response("不是 JSON"),
  ])("自定义网关的无效 hello 不影响页面可达性", async (hello) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url) === "http://127.0.0.1:3430/") return new Response("页面");
      expect(String(url)).toBe("http://127.0.0.1:12345/api/hello");
      return hello();
    });
    await expect(probeMagpie({ ...magpie, gatewayUrl: "http://127.0.0.1:12345" }, fetchImpl))
      .resolves.toEqual({ pageReachable: true, gatewayReachable: false });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toContain("http://127.0.0.1:12345/api/hello");
  });

  it("网关实际读取超过 64 KiB 时取消探测，不等待上游结束", async () => {
    const gateway = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write(`${JSON.stringify({ name: "magpie", version: healthy.version })}${" ".repeat(1024 * 1024)}`);
      // 不提供 Content-Length，也不主动结束；必须按实际收到的字节取消。
    });
    try {
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      const address = gateway.address();
      if (!address || typeof address === "string") throw new Error("没有网关监听端口");
      const fetchImpl = vi.fn<typeof fetch>(async (url, options) => String(url).endsWith("/api/hello")
        ? fetch(url, options) : new Response("页面"));
      const started = performance.now();
      await expect(probeMagpie({ ...magpie, gatewayUrl: `http://127.0.0.1:${address.port}` }, fetchImpl))
        .resolves.toEqual({ pageReachable: true, gatewayReachable: false });
      expect(performance.now() - started).toBeLessThan(2000);
    } finally {
      await new Promise<void>((resolve, reject) => {
        gateway.close((error) => error ? reject(error) : resolve());
        gateway.closeAllConnections();
      });
    }
  });
});

it("GET /api/magpie 不回显网关伪装成版本的页面密钥", async () => {
  const ctx = makeTestContext();
  ctx.config.magpie = magpie;
  const probe = vi.spyOn(magpieStatus, "probeMagpie").mockResolvedValue({ ...healthy, version: `v0.1.${magpie.pageKey}` });
  try {
    const cookie = await login(ctx.app);
    const response = await ctx.app.inject({ method: "GET", url: "/api/magpie", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(probe).toHaveBeenCalledWith(magpie);
    expect(response.body).not.toContain(magpie.pageKey);
    expect(response.json()).not.toHaveProperty("version");
  } finally {
    probe.mockRestore();
    await ctx.close();
  }
});
