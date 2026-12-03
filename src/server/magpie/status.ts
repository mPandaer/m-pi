import type { MagpieStatus } from "../../shared/magpie.js";
import type { ConfigFile, MagpieConfig } from "../config.js";
import { pageCookieName } from "./proxy.js";

export interface MagpieRuntime { proxyPort: number | null }
export interface ProbeResult { pageReachable: boolean; gatewayReachable: boolean; version?: string }

const PROBE_TIMEOUT_MS = 2000;
const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425";
const VERIFIED_VERSION = [0, 1, 5447];

async function probePage({ pageUrl, pageKey }: MagpieConfig, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    // 只向配置的页面端口发送 key；页面返回 30x 即视为可达，不跟随跳转。
    const response = await fetchImpl(new URL("/", pageUrl), {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { cookie: `${pageCookieName(pageUrl)}=${pageKey}` },
    });
    await response.body?.cancel();
    return response.status === 200 || (response.status >= 300 && response.status < 400);
  } catch {
    return false;
  }
}

async function probeGateway(gatewayUrl: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(new URL("/api/hello", gatewayUrl), {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const hello = await response.json() as { name?: unknown; version?: unknown } | null;
    if (hello?.name === "magpie" && typeof hello.version === "string" && hello.version.trim() !== "") {
      return hello.version;
    }
  } catch {
    return undefined;
  }
}

export async function probeMagpie(cfg: MagpieConfig, fetchImpl: typeof fetch = fetch): Promise<ProbeResult> {
  const [pageReachable, version] = await Promise.all([
    probePage(cfg, fetchImpl),
    probeGateway(cfg.gatewayUrl ?? DEFAULT_GATEWAY_URL, fetchImpl),
  ]);
  return { pageReachable, gatewayReachable: version !== undefined, ...(version === undefined ? {} : { version }) };
}

export function magpieRequestHostname(host: string): string | undefined {
  // Host 必须是纯主机地址，不能把通配符或 CSP 分隔符拼进响应头。
  if (!/^(?:[a-z\d._-]+|\[[\da-f:.]+\])(?::\d+)?$/i.test(host)) return undefined;
  return URL.parse(`http://${host}`)?.hostname;
}

export function magpiePublicOrigin(publicOrigin: string | undefined): URL | null {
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
  const hostname = magpieRequestHostname(requestHost);
  const publicOrigin = magpiePublicOrigin(config.magpie.publicOrigin);
  if (config.secureCookie) {
    notices.push("HTTPS 部署暂不支持嵌入 magpie。");
  } else if (config.magpie.publicOrigin !== undefined && publicOrigin?.hostname !== hostname) {
    notices.push("magpie 的 publicOrigin 与访问 m-pi 的地址必须是同一主机。");
  } else if (!hostname) {
    notices.push("请求的 Host 无效，无法确定 magpie 反代地址。");
  } else if (proxyPort !== null) {
    status.embedUrl = `${publicOrigin?.origin ?? `http://${hostname}:${proxyPort}`}/?theme=dark`;
  }
  if (!status.proxyListening) notices.push("magpie 反代未监听；请检查反代端口和启动日志。");
  if (!status.pageReachable) notices.push("magpie 未运行；请运行 magpie serve --web 启动。");
  if (probe?.version !== undefined) {
    status.version = probe.version;
    if (isOlderVersion(probe.version)) notices.push("magpie 嵌入未在该版本上验证。");
  }
  if (notices.length > 0) status.notice = notices.join(" ");
  return status;
}
