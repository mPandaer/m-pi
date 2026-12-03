import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  defaultConfig,
  defaultConfigPath,
  loadConfig,
  saveConfig,
} from "../src/server/config.js";

const password = { algo: "scrypt" as const, salt: "c2FsdA", hash: "aGFzaA" };

function writeConfig(obj: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-config-"));
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(obj), { mode: 0o600 });
  return file;
}

describe("defaultConfigPath", () => {
  it("优先使用 M_PI_CONFIG", () => {
    expect(defaultConfigPath({ M_PI_CONFIG: "/x/y.json", HOME: "/home/me" })).toBe("/x/y.json");
  });
  it("其次使用 XDG_CONFIG_HOME，最后回落到 ~/.config", () => {
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/me" })).toBe("/xdg/m-pi/config.json");
    expect(defaultConfigPath({ HOME: "/home/me" })).toBe("/home/me/.config/m-pi/config.json");
  });
  it("无法确定路径时报 invalid", () => {
    try {
      defaultConfigPath({});
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe("invalid");
    }
  });
});

describe("defaultConfig", () => {
  it("返回默认值并按 HOME 展开 dbPath 和 logDir", () => {
    const cfg = defaultConfig({ HOME: "/home/me" });
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(8787);
    expect(cfg.piPath).toBe("pi");
    expect(cfg.dbPath).toBe("/home/me/.local/state/m-pi/m-pi.db");
    expect(cfg.logDir).toBe("/home/me/.local/state/m-pi/logs");
    expect(cfg.secureCookie).toBe(false);
    expect(cfg.cookieSecret.length).toBeGreaterThanOrEqual(32);
  });
});

describe("loadConfig", () => {
  it("缺失配置时报 missing 并给出 set-password 指引", () => {
    try {
      loadConfig("/nonexistent/m-pi/config.json");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe("missing");
      expect((err as ConfigError).path).toBe("/nonexistent/m-pi/config.json");
      expect((err as ConfigError).message).toContain("m-pi set-password");
    }
  });

  it("坏 JSON 报 invalid", () => {
    const file = writeConfig({});
    writeFileSync(file, "{not json");
    try {
      loadConfig(file);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe("invalid");
      expect((err as ConfigError).message).toContain(file);
    }
  });

  it("magpie 缺省或为 null 时不启用集成", () => {
    expect(loadConfig(writeConfig({ password, cookieSecret: "s" })).magpie).toBeNull();
    expect(loadConfig(writeConfig({ password, cookieSecret: "s", magpie: null })).magpie).toBeNull();
  });

  it("按生效的主端口补齐 magpie 默认值，并在验证失败时带上配置路径", () => {
    const magpie = { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef" };
    expect(loadConfig(writeConfig({ password, cookieSecret: "s", magpie })).magpie).toEqual({
      ...magpie, gatewayUrl: "http://127.0.0.1:3425", proxyPort: 8788,
    });
    expect(loadConfig(writeConfig({ password, cookieSecret: "s", port: 9000, magpie })).magpie?.proxyPort).toBe(9001);
    const file = writeConfig({ password, cookieSecret: "s", port: 9000, magpie: { ...magpie, proxyPort: 9000 } });
    expect(() => loadConfig(file)).toThrow(expect.objectContaining({
      name: "ConfigError", code: "invalid", path: file, message: expect.stringContaining("magpie.proxyPort"),
    }));
  });

  it("后台保活默认关闭并且只接受布尔配置", () => {
    const env = { HOME: "/home/me" };
    const base = { password, cookieSecret: "s" };
    expect(loadConfig(writeConfig(base), { env }).protectBackgroundWork).toBe(false);
    expect(loadConfig(writeConfig({ ...base, protectBackgroundWork: true }), { env }).protectBackgroundWork).toBe(true);
    expect(() => loadConfig(writeConfig({ ...base, protectBackgroundWork: "true" }), { env }))
      .toThrow("protectBackgroundWork 必须是布尔值");
  });

  it("补默认值并展开 ~", () => {
    const file = writeConfig({ password, cookieSecret: "s", dbPath: "~/.local/state/m-pi/m-pi.db" });
    const cfg = loadConfig(file, { env: { HOME: "/home/me" } });
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(8787);
    expect(cfg.piPath).toBe("pi");
    expect(cfg.secureCookie).toBe(false);
    expect(cfg.dbPath).toBe("/home/me/.local/state/m-pi/m-pi.db");
    expect(cfg.logDir).toBe("/home/me/.local/state/m-pi/logs");
  });

  it("绝对路径配置在 HOME 未设置时仍可加载", () => {
    const file = writeConfig({
      password,
      cookieSecret: "s",
      dbPath: "/var/lib/m-pi/m-pi.db",
      logDir: "/var/log/m-pi",
      piAgentDir: "/var/lib/m-pi/agent",
    });
    const cfg = loadConfig(undefined, { env: { M_PI_CONFIG: file } });
    expect(cfg.dbPath).toBe("/var/lib/m-pi/m-pi.db");
    expect(cfg.logDir).toBe("/var/log/m-pi");
    expect(cfg.piAgentDir).toBe("/var/lib/m-pi/agent");
  });

  it("拒绝相对 dbPath、相对 logDir 和越界端口", () => {
    const rel = writeConfig({ password, cookieSecret: "s", dbPath: "state/m-pi.db" });
    expect(() => loadConfig(rel)).toThrow(ConfigError);
    const relLog = writeConfig({ password, cookieSecret: "s", logDir: "logs" });
    expect(() => loadConfig(relLog)).toThrow(ConfigError);
    const badPort = writeConfig({ password, cookieSecret: "s", port: 70000 });
    expect(() => loadConfig(badPort)).toThrow(ConfigError);
  });

  it("缺少 cookieSecret 时生成并持久化，权限 600", () => {
    const file = writeConfig({ password });
    const cfg = loadConfig(file);
    expect(cfg.cookieSecret.length).toBeGreaterThanOrEqual(32);
    expect(JSON.parse(readFileSync(file, "utf8")).cookieSecret).toBe(cfg.cookieSecret);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("requirePassword=false 允许读取还没有口令的配置", () => {
    const file = writeConfig({ cookieSecret: "s" });
    expect(loadConfig(file, { requirePassword: false }).password).toBeUndefined();
  });

  it("默认要求口令，且损坏的 password 记录一律拒绝", () => {
    const missing = writeConfig({ cookieSecret: "s" });
    expect(() => loadConfig(missing)).toThrow(ConfigError);
    const bad = writeConfig({ cookieSecret: "s", password: { algo: "plaintext", salt: "x", hash: "y" } });
    expect(() => loadConfig(bad, { requirePassword: false })).toThrow(ConfigError);
    const emptyHash = writeConfig({ cookieSecret: "s", password: { algo: "scrypt", salt: "x", hash: "" } });
    expect(() => loadConfig(emptyHash)).toThrow(ConfigError);
  });
});

describe("piAgentDir", () => {
  it("piAgentDir 默认 ~/.pi/agent，可显式覆盖", () => {
    const defaults = defaultConfig({ HOME: "/home/u" } as NodeJS.ProcessEnv);
    expect(defaults.piAgentDir).toBe("/home/u/.pi/agent");
    expect(defaultConfig({ HOME: "/home/u", PI_CODING_AGENT_DIR: "/srv/agent" }).piAgentDir)
      .toBe("/srv/agent");
    const file = writeConfig({
      password, cookieSecret: "s", dbPath: "/tmp/m-pi.db", logDir: "/tmp/m-pi-logs",
      piAgentDir: "~/custom-agent",
    });
    expect(loadConfig(file, { env: { HOME: "/home/u" } as NodeJS.ProcessEnv }).piAgentDir)
      .toBe("/home/u/custom-agent");
  });
});

describe("piInstallDir", () => {
  const env = { HOME: "/home/u" };
  const base = { password, cookieSecret: "s" };

  it("默认未设置，按 HOME 展开显式目录", () => {
    expect(defaultConfig(env).piInstallDir).toBeUndefined();
    expect(loadConfig(writeConfig(base), { env }).piInstallDir).toBeUndefined();
    expect(loadConfig(writeConfig({ ...base, piInstallDir: "~/custom-install" }), { env }).piInstallDir)
      .toBe("/home/u/custom-install");
  });

  it("拒绝非字符串安装目录并报 invalid", () => {
    for (const piInstallDir of [1, null, {}]) {
      expect(() => loadConfig(writeConfig({ ...base, piInstallDir }), { env }))
        .toThrow(expect.objectContaining({ name: "ConfigError", code: "invalid", message: expect.stringContaining("piInstallDir") }));
    }
  });
});

describe("newSessionDefaults", () => {
  it("newSessionDefaults 只接受 provider/modelId/可选 thinkingLevel", () => {
    const ok = writeConfig({
      password, cookieSecret: "s", dbPath: "/tmp/m-pi.db", logDir: "/tmp/m-pi-logs",
      newSessionDefaults: { provider: "relay", modelId: "m1" },
    });
    expect(loadConfig(ok).newSessionDefaults).toEqual({ provider: "relay", modelId: "m1" });
    const withThinking = writeConfig({
      password, cookieSecret: "s", dbPath: "/tmp/m-pi.db", logDir: "/tmp/m-pi-logs",
      newSessionDefaults: { provider: "relay", modelId: "m1", thinkingLevel: "high", extra: true },
    });
    expect(loadConfig(withThinking).newSessionDefaults)
      .toEqual({ provider: "relay", modelId: "m1", thinkingLevel: "high" });
    const bad = writeConfig({
      password, cookieSecret: "s", dbPath: "/tmp/m-pi.db", logDir: "/tmp/m-pi-logs",
      newSessionDefaults: { provider: 1 },
    });
    expect(() => loadConfig(bad)).toThrow(/newSessionDefaults/);
  });
});

describe("saveConfig", () => {
  it("保留未知字段并以 600 写入", () => {
    const file = writeConfig({ password, cookieSecret: "s", futureField: 42 });
    const cfg = loadConfig(file);
    saveConfig(file, cfg);
    expect(JSON.parse(readFileSync(file, "utf8")).futureField).toBe(42);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("加载时补齐 Magpie 默认值，回写 cookieSecret 时保留原始配置段", () => {
    const magpie = { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef", publicOrigin: null, futureField: true };
    const file = writeConfig({ password, magpie });
    const config = loadConfig(file);
    expect(config.magpie).toEqual({
      pageUrl: magpie.pageUrl, pageKey: magpie.pageKey, gatewayUrl: "http://127.0.0.1:3425", proxyPort: 8788,
    });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.cookieSecret).toBe(config.cookieSecret);
    expect(saved.magpie).toEqual(magpie);
    expect(saved).not.toHaveProperty("magpieRaw");
  });

  it("目录不可写时抛错且不改动原文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "m-pi-config-"));
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ password, cookieSecret: "s" }), { mode: 0o600 });
    const before = readFileSync(file, "utf8");
    chmodSync(dir, 0o500);
    expect(() => saveConfig(file, loadConfig(file))).toThrow();
    chmodSync(dir, 0o700);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
