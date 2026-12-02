import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { NewSessionDefaults } from "../shared/session.js";

export type { NewSessionDefaults };

export interface PasswordRecord { algo: "scrypt"; salt: string; hash: string }

export interface ConfigFile {
  host: string; port: number; password?: PasswordRecord; cookieSecret: string;
  piPath: string; dbPath: string; logDir: string; secureCookie: boolean;
  piAgentDir: string; piInstallDir?: string; newSessionDefaults?: NewSessionDefaults | null;
  protectBackgroundWork?: boolean;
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

function baseConfig(): ConfigFile {
  return {
    host: "127.0.0.1",
    port: 8787,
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

export function loadConfig(configPath?: string, options: LoadConfigOptions = {}): ConfigFile {
  const env = options.env ?? process.env;
  const path = configPath ?? defaultConfigPath(env);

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

  const port = parsed.port === undefined ? defaults.port : parsed.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid(path, "port 必须是 1 至 65535 的整数");
  }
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
    host, port, dbPath, logDir, piPath, secureCookie, cookieSecret, piAgentDir, protectBackgroundWork,
    ...(piInstallDir === undefined ? {} : { piInstallDir }),
    ...(newSessionDefaults === undefined ? {} : { newSessionDefaults }),
    ...(password ? { password } : {}),
  };
  if (missingSecret) saveConfig(path, config);
  return config;
}

export function saveConfig(configPath: string, config: ConfigFile): void {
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
