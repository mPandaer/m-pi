import type { MagpieStatus } from "../../shared/magpie.js";
import type { ConfigFile, MagpieConfig } from "../config.js";
import { pageCookieName } from "./proxy.js";

export interface MagpieRuntime { proxyPort: number | null }
export interface ProbeResult {
  pageReachable: boolean;
  pageKeyRejected?: boolean;
  gatewayReachable: boolean;
  version?: string;
}

type PageProbe = "reachable" | "key-rejected" | "unreachable";

const PROBE_TIMEOUT_MS = 2000;
const MAX_GATEWAY_HELLO_BYTES = 64 * 1024;
const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425";
const VERIFIED_VERSION = [0, 1, 5447];

function safeMagpieVersion(value: unknown, pageKey: string): value is string {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(value) && !value.includes(pageKey);
}

async function probePage({ pageUrl, pageKey }: MagpieConfig, fetchImpl: typeof fetch): Promise<PageProbe> {
  try {
    // 只向配置的页面端口发送 key；页面返回 30x 即视为可达，不跟随跳转。
    const response = await fetchImpl(new URL("/", pageUrl), {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { cookie: `${pageCookieName(pageUrl)}=${pageKey}` },
    });
    const { status } = response;
    let result: PageProbe = "unreachable";
    if (status === 401 || status === 403) result = "key-rejected";
    else if (status === 200 || (status >= 300 && status < 400)) result = "reachable";
    // 已收到的 HTTP 状态不因响应体取消失败而改变。
    void response.body?.cancel().catch(() => {});
    return result;
  } catch {
    return "unreachable";
  }
}

async function probeGateway({ gatewayUrl = DEFAULT_GATEWAY_URL, pageKey }: MagpieConfig, fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(new URL("/api/hello", gatewayUrl), {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return undefined;
    }
    // 按实际收到的字节计数，不依赖上游声明的 Content-Length。
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_GATEWAY_HELLO_BYTES) {
          await reader.cancel();
          return undefined;
        }
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    const hello = JSON.parse(body + decoder.decode()) as { name?: unknown; version?: unknown } | null;
    if (hello?.name === "magpie" && safeMagpieVersion(hello.version, pageKey)) return hello.version;
  } catch {
    return undefined;
  }
}

export async function probeMagpie(cfg: MagpieConfig, fetchImpl: typeof fetch = fetch): Promise<ProbeResult> {
  const [page, version] = await Promise.all([probePage(cfg, fetchImpl), probeGateway(cfg, fetchImpl)]);
  return {
    pageReachable: page === "reachable",
    ...(page === "key-rejected" ? { pageKeyRejected: true } : {}),
    gatewayReachable: version !== undefined,
    ...(version === undefined ? {} : { version }),
  };
}

function magpieRequestHostname(host: string): string | undefined {
  // Host 必须是纯主机地址，不能把通配符或 CSP 分隔符拼进响应头。
  if (!/^(?:[a-z\d._-]+|\[[\da-f:.]+\])(?::\d+)?$/i.test(host)) return undefined;
  return URL.parse(`http://${host}`)?.hostname;
}

function magpiePublicOrigin(publicOrigin: string | undefined): URL | null {
  if (publicOrigin === undefined) return null;
  const url = URL.parse(publicOrigin);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !magpieRequestHostname(url.host)) return null;
  return url;
}

function isOlderVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-|\+|$)/.exec(version.trim());
  if (!match) return false;
  for (const [i, verified] of VERIFIED_VERSION.entries()) {
    const actual = Number(match[i + 1]);
    if (actual !== verified) return actual < verified;
  }
  return match[4] === "-";
}

export function embedEligibility(config: ConfigFile, requestHost: string, proxyPort: number | null):
  { eligible: true; origin: string } | { eligible: false; notice?: string } {
  if (!config.magpie) return { eligible: false };
  if (config.secureCookie) {
    return { eligible: false, notice: "HTTPS 部署暂不支持嵌入 magpie。" };
  }
  const hostname = magpieRequestHostname(requestHost);
  if (!hostname) {
    return { eligible: false, notice: "请求的 Host 无效，无法确定 magpie 反代地址。" };
  }
  const publicOrigin = magpiePublicOrigin(config.magpie.publicOrigin);
  if (config.magpie.publicOrigin !== undefined && publicOrigin?.hostname !== hostname) {
    return { eligible: false, notice: "magpie 的 publicOrigin 与访问 m-pi 的地址必须是同一主机。" };
  }
  if (hostname.startsWith("[") && !publicOrigin) {
    return { eligible: false, notice: "magpie 反代仅监听 IPv4；使用 IPv6 访问时，请配置可访问的 publicOrigin。" };
  }
  if (proxyPort === null) return { eligible: false };
  return { eligible: true, origin: publicOrigin?.origin ?? `http://${hostname}:${proxyPort}` };
}

export function buildMagpieStatus(input: {
  config: ConfigFile;
  runtime: MagpieRuntime;
  probe: ProbeResult | null;
  requestHost: string;
  foreignProviders: number;
}): MagpieStatus {
  const { config, runtime, probe, requestHost, foreignProviders } = input;
  const configured = Boolean(config.magpie);
  const { proxyPort } = runtime;
  const status: MagpieStatus = {
    configured,
    pageReachable: configured && (probe?.pageReachable ?? false),
    gatewayReachable: configured && (probe?.gatewayReachable ?? false),
    proxyListening: configured && proxyPort !== null,
    foreignProviders,
  };
  if (!config.magpie) {
    return { ...status, notice: "magpie 未配置；请运行 m-pi set-magpie 完成配置，然后重启 m-pi。" };
  }

  const notices: string[] = [];
  const embedding = embedEligibility(config, requestHost, proxyPort);
  if (embedding.eligible) status.embedUrl = `${embedding.origin}/?theme=dark`;
  else if (embedding.notice) notices.push(embedding.notice);
  if (!status.proxyListening) notices.push("magpie 反代未监听；请检查反代端口和启动日志。");
  if (!status.pageReachable) {
    notices.push(probe?.pageKeyRejected
      ? "magpie 页面拒绝了反代使用的密钥；MAGPIE_WEB_KEY 可能已变更，请与 magpie 的启动参数核对。"
      : "magpie 未运行；请运行 magpie serve --web 启动。");
  }
  if (safeMagpieVersion(probe?.version, config.magpie.pageKey)) {
    status.version = probe.version;
    if (isOlderVersion(probe.version)) notices.push("magpie 嵌入未在该版本上验证。");
  }
  if (notices.length > 0) status.notice = notices.join(" ");
  return status;
}
