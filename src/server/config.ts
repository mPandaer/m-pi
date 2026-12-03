import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import type { NewSessionDefaults } from "../shared/session.js";

export type { NewSessionDefaults };

export interface PasswordRecord { algo: "scrypt"; salt: string; hash: string }

export interface MagpieConfig {
  pageUrl: string;
  pageKey: string;
  gatewayUrl?: string;
  proxyPort?: number;
  publicOrigin?: string;
}

export interface ConfigFile {
  host: string; port: number; password?: PasswordRecord; cookieSecret: string;
  piPath: string; dbPath: string; logDir: string; secureCookie: boolean;
  piAgentDir: string; piInstallDir?: string; newSessionDefaults?: NewSessionDefaults | null;
  protectBackgroundWork?: boolean;
  magpie?: MagpieConfig | null;
}

export type Config = ConfigFile & { password: PasswordRecord };

export type ConfigErrorCode = "missing" | "invalid";

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly path: string;

  constructor(code: ConfigErrorCode, path: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.path = path;
  }
}

export interface LoadConfigOptions { env?: NodeJS.ProcessEnv; requirePassword?: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function homeDir(env: NodeJS.ProcessEnv): string {
  const home = env.HOME;
  if (!home) throw new ConfigError("invalid", "", "无法确定 HOME：请设置 HOME 或 M_PI_CONFIG");
  return home;
}

function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  if (value !== "~" && !value.startsWith("~/")) return value;
  const home = homeDir(env);
  const rest = value.slice(2);
  return rest ? join(home, rest) : home;
}

function invalid(path: string, detail: string): ConfigError {
  return new ConfigError("invalid", path, `配置无效（${detail}）：${path}；请修正配置文件，或删除后运行 m-pi set-password`);
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.M_PI_CONFIG) return env.M_PI_CONFIG;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "m-pi", "config.json");
  return join(homeDir(env), ".config", "m-pi", "config.json");
}

const DEFAULT_PORT = 8787;

function baseConfig(): ConfigFile {
  return {
    host: "127.0.0.1",
    port: DEFAULT_PORT,
    piPath: "pi",
    dbPath: "~/.local/state/m-pi/m-pi.db",
    logDir: "~/.local/state/m-pi/logs",
    cookieSecret: randomBytes(32).toString("base64url"),
    secureCookie: false,
    protectBackgroundWork: false,
    // 占位；默认值依赖 HOME 或 PI_CODING_AGENT_DIR，在 defaultConfig/loadConfig 中解析。
    piAgentDir: "",
  };
}

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): ConfigFile {
  const defaults = baseConfig();
  return {
    ...defaults,
    dbPath: expandHome(defaults.dbPath, env),
    logDir: expandHome(defaults.logDir, env),
    piAgentDir: env.PI_CODING_AGENT_DIR ?? join(homeDir(env), ".pi", "agent"),
  };
}

function stringField(raw: Record<string, unknown>, key: string, fallback: string, path: string): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0) throw invalid(path, `${key} 必须是非空字符串`);
  return value;
}

function validatePassword(raw: Record<string, unknown>, path: string, requirePassword: boolean): PasswordRecord | undefined {
  const value = raw.password;
  if (value === undefined) {
    if (requirePassword) throw invalid(path, "缺少 password；请先运行 m-pi set-password 设置口令");
    return undefined;
  }
  if (!isRecord(value) || value.algo !== "scrypt" ||
      typeof value.salt !== "string" || value.salt.length === 0 ||
      typeof value.hash !== "string" || value.hash.length === 0) {
    throw invalid(path, "password 必须是含非空 salt 与 hash 的 scrypt 记录");
  }
  return { algo: "scrypt", salt: value.salt, hash: value.hash };
}

export function validateNewSessionDefaults(raw: unknown, path: string): NewSessionDefaults | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) throw invalid(path, "newSessionDefaults 必须是对象或 null");
  if (typeof raw.provider !== "string" || raw.provider.length === 0) {
    throw invalid(path, "newSessionDefaults.provider 必须是非空字符串");
  }
  if (typeof raw.modelId !== "string" || raw.modelId.length === 0) {
    throw invalid(path, "newSessionDefaults.modelId 必须是非空字符串");
  }
  if (raw.thinkingLevel !== undefined &&
      (typeof raw.thinkingLevel !== "string" || raw.thinkingLevel.length === 0)) {
    throw invalid(path, "newSessionDefaults.thinkingLevel 必须是非空字符串");
  }
  return {
    provider: raw.provider,
    modelId: raw.modelId,
    ...(raw.thinkingLevel === undefined ? {} : { thinkingLevel: raw.thinkingLevel }),
  };
}

export function isLoopbackOrPrivateHost(hostname: string): boolean {
  if (hostname.toLowerCase() === "localhost") return true;
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const family = isIP(host);
  if (family === 4) {
    const [first, second = 0] = host.split(".").map(Number);
    return first === 127 || first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) || (first === 169 && second === 254);
  }
  if (family === 6) {
    const prefix = Number.parseInt(host, 16);
    return (prefix & 0xfe00) === 0xfc00 || (prefix & 0xffc0) === 0xfe80 ||
      URL.parse(`http://[${host}]`)?.hostname === "[::1]";
  }
  return false;
}

function urlHostDetail(url: URL | null): string {
  return url?.host ? `（${url.protocol}//${url.host}）` : "";
}

function magpieHttpUrl(value: unknown, field: string, path: string): { value: string; url: URL } {
  if (typeof value !== "string") throw invalid(path, `${field} 必须是 http(s) URL`);
  const url = URL.parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw invalid(path, `${field} 必须是 http(s) URL${urlHostDetail(url)}`);
  }
  return { value, url };
}

function validateMagpieConfig(raw: unknown, mainPort: number, path: string): MagpieConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalid(path, "magpie 必须是对象或 null");

  const page = magpieHttpUrl(raw.pageUrl, "magpie.pageUrl", path);
  if (!isLoopbackOrPrivateHost(page.url.hostname)) {
    throw invalid(path, `magpie.pageUrl 必须使用回环或私网主机${urlHostDetail(page.url)}`);
  }
  if (typeof raw.pageKey !== "string" || raw.pageKey.length < 16) {
    throw invalid(path, "magpie.pageKey 必须是至少 16 字符的字符串");
  }
  const gatewayUrl = raw.gatewayUrl === undefined ? "http://127.0.0.1:3425"
    : magpieHttpUrl(raw.gatewayUrl, "magpie.gatewayUrl", path).value;
  const proxyPort = raw.proxyPort === undefined ? mainPort + 1 : raw.proxyPort;
  if (typeof proxyPort !== "number" || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535 || proxyPort === mainPort) {
    throw invalid(path, "magpie.proxyPort 必须是 1 至 65535 的整数，且不能等于主端口");
  }
  let publicOrigin: string | undefined;
  if (raw.publicOrigin !== undefined && raw.publicOrigin !== null) {
    const { value, url } = magpieHttpUrl(raw.publicOrigin, "magpie.publicOrigin", path);
    if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) {
      throw invalid(path, `magpie.publicOrigin 只能包含协议、主机和可选端口${urlHostDetail(url)}`);
    }
    publicOrigin = url.origin;
  }
  return { pageUrl: page.value, pageKey: raw.pageKey, gatewayUrl, proxyPort, ...(publicOrigin === undefined ? {} : { publicOrigin }) };
}

export function validateMagpie(raw: unknown, mainPort: number): MagpieConfig | null {
  return validateMagpieConfig(raw, mainPort, "");
}

export function magpieProxyPort(config: ConfigFile): number | null {
  return config.magpie ? config.magpie.proxyPort ?? config.port + 1 : null;
}

function configPort(raw: unknown, path: string): number {
  const port = raw === undefined ? DEFAULT_PORT : raw;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid(path, "port 必须是 1 至 65535 的整数");
  }
  return port;
}

function readConfigFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError("missing", path, `配置文件不存在或无法读取：${path}；请先运行 m-pi set-password 初始化`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(path, "不是合法的 JSON");
  }
  if (!isRecord(parsed)) throw invalid(path, "顶层必须是 JSON 对象");
  return parsed;
}

export function loadConfig(configPath?: string, options: LoadConfigOptions = {}): ConfigFile {
  const env = options.env ?? process.env;
  const path = configPath ?? defaultConfigPath(env);
  const parsed = readConfigFile(path);
  const defaults = baseConfig();
  const host = stringField(parsed, "host", defaults.host, path);
  const piPath = stringField(parsed, "piPath", defaults.piPath, path);
  const dbPath = expandHome(stringField(parsed, "dbPath", defaults.dbPath, path), env);
  const logDir = expandHome(stringField(parsed, "logDir", defaults.logDir, path), env);
  if (!isAbsolute(dbPath)) throw invalid(path, "dbPath 必须是绝对路径或以 ~/ 开头");
  if (!isAbsolute(logDir)) throw invalid(path, "logDir 必须是绝对路径或以 ~/ 开头");

  let piAgentDir: string;
  if (parsed.piAgentDir === undefined) {
    piAgentDir = env.PI_CODING_AGENT_DIR ?? join(homeDir(env), ".pi", "agent");
  } else {
    piAgentDir = expandHome(stringField(parsed, "piAgentDir", "", path), env);
  }
  if (!isAbsolute(piAgentDir)) throw invalid(path, "piAgentDir 必须是绝对路径或以 ~/ 开头");
  const piInstallDir = parsed.piInstallDir === undefined
    ? undefined
    : expandHome(stringField(parsed, "piInstallDir", "", path), env);

  const newSessionDefaults = validateNewSessionDefaults(parsed.newSessionDefaults, path);

  const port = configPort(parsed.port, path);
  const magpie = validateMagpieConfig(parsed.magpie, port, path);
  const secureCookie = parsed.secureCookie === undefined ? defaults.secureCookie : parsed.secureCookie;
  if (typeof secureCookie !== "boolean") throw invalid(path, "secureCookie 必须是布尔值");
  const protectBackgroundWork = parsed.protectBackgroundWork === undefined ? false : parsed.protectBackgroundWork;
  if (typeof protectBackgroundWork !== "boolean") throw invalid(path, "protectBackgroundWork 必须是布尔值");

  const password = validatePassword(parsed, path, options.requirePassword !== false);
  const rawSecret = parsed.cookieSecret;
  const validSecret = typeof rawSecret === "string" && rawSecret.length > 0 ? rawSecret : undefined;
  const cookieSecret = validSecret ?? defaults.cookieSecret;
  const missingSecret = validSecret === undefined;

  const config: ConfigFile = {
    ...defaults,
    ...(parsed as Partial<ConfigFile>),
    host, port, dbPath, logDir, piPath, secureCookie, cookieSecret, piAgentDir, protectBackgroundWork, magpie,
    ...(piInstallDir === undefined ? {} : { piInstallDir }),
    ...(newSessionDefaults === undefined ? {} : { newSessionDefaults }),
    ...(password ? { password } : {}),
  };
  if (missingSecret) saveConfig(path, config);
  return config;
}

export function saveMagpiePage(path: string, page: Pick<MagpieConfig, "pageUrl" | "pageKey">, env: NodeJS.ProcessEnv): void {
  if (!existsSync(path)) {
    const config = defaultConfig(env);
    config.magpie = validateMagpieConfig(page, config.port, path);
    saveConfig(path, config);
    return;
  }

  // 只修改页面连接字段，不把加载时补齐的默认值写回已有配置。
  const original = readConfigFile(path);
  const { publicOrigin, ...currentMagpie } = isRecord(original.magpie) ? original.magpie : {};
  const magpie = { ...currentMagpie, pageUrl: page.pageUrl, pageKey: page.pageKey };
  validateMagpieConfig({ ...magpie, publicOrigin }, configPort(original.port, path), path);
  saveConfig(path, { magpie: { ...magpie, ...(typeof publicOrigin === "string" ? { publicOrigin } : {}) } });
}

export function saveConfig(configPath: string, config: Partial<ConfigFile>): void {
  mkdirSync(dirname(configPath), { recursive: true });

  let original: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (isRecord(parsed)) original = parsed;
  } catch {
    // 文件不存在或不是 JSON 对象时，直接写入完整配置。
  }

  const tmpPath = `${configPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify({ ...original, ...config }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  try {
    renameSync(tmpPath, configPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  chmodSync(configPath, 0o600);
}
