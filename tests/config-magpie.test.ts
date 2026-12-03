import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isLoopbackOrPrivateHost, validateMagpie, magpieProxyPort } from "../src/server/config.js";
import { runSetMagpie } from "../src/server/cli/index.js";

describe("validateMagpie", () => {
  const ok = { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef" };
  it("接受合法配置并补默认值", () => {
    expect(validateMagpie(ok, 8787)).toEqual({
      pageUrl: "http://127.0.0.1:3430",
      pageKey: "0123456789abcdef",
      gatewayUrl: "http://127.0.0.1:3425",
      proxyPort: 8788,
    });
  });
  it("缺省或 null 视为未配置", () => {
    expect(validateMagpie(undefined, 8787)).toBeNull();
    expect(validateMagpie(null, 8787)).toBeNull();
  });
  it("pageKey 短于 16 字符报错", () => {
    expect(() => validateMagpie({ ...ok, pageKey: "short" }, 8787)).toThrow(/pageKey/);
  });
  it("pageUrl 非 http(s) 报错", () => {
    expect(() => validateMagpie({ ...ok, pageUrl: "ftp://127.0.0.1/" }, 8787)).toThrow(/pageUrl/);
  });
  it("proxyPort 不能等于主端口，也不接受越界值", () => {
    expect(() => validateMagpie({ ...ok, proxyPort: 8787 }, 8787)).toThrow(/proxyPort/);
    expect(() => validateMagpie({ ...ok, proxyPort: 70000 }, 8787)).toThrow(/proxyPort/);
  });
  it("pageUrl 只接受回环或私网主机", () => {
    const pageUrl = "http://8.8.8.8:3430";
    expect(() => validateMagpie({ ...ok, pageUrl }, 8787)).toThrow(/pageUrl.*回环或私网.*http:\/\/8\.8\.8\.8/);
    expect(validateMagpie({ ...ok, pageUrl: "https://[::1]:3430" }, 8787)?.pageUrl)
      .toBe("https://[::1]:3430");
  });
  it("接受显式 gatewayUrl、proxyPort 和 publicOrigin", () => {
    const config = { ...ok, gatewayUrl: "https://127.0.0.1:3440", proxyPort: 9000, publicOrigin: "https://example.com:9000" };
    expect(validateMagpie(config, 8787)).toEqual(config);
  });
  it("拒绝非 HTTP(S) 的 gatewayUrl，错误不打印用户名或口令", () => {
    let message = "";
    try {
      validateMagpie({ ...ok, gatewayUrl: "ftp://user:secret@127.0.0.1/path" }, 8787);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/gatewayUrl.*ftp:\/\/127\.0\.0\.1/);
    expect(message).not.toMatch(/user|secret|\/path/);
  });
  it("拒绝非法对象、越界默认端口和非整数端口", () => {
    expect(() => validateMagpie([], 8787)).toThrow(/magpie/);
    expect(() => validateMagpie(ok, 65535)).toThrow(/proxyPort/);
    expect(() => validateMagpie({ ...ok, proxyPort: 0 }, 8787)).toThrow(/proxyPort/);
    expect(() => validateMagpie({ ...ok, proxyPort: 9000.5 }, 8787)).toThrow(/proxyPort/);
  });
  it("publicOrigin 为 null 时不返回该字段", () => {
    expect(validateMagpie({ ...ok, publicOrigin: null }, 8787)).not.toHaveProperty("publicOrigin");
  });
  it.each([
    9000, [], "", "ftp://example.com", "https://example.com/path", "https://example.com/path/..", "https://example.com/?q=1",
    "https://example.com/#hash", "https://user:secret@example.com/", "https://example.com/?", "https://example.com/#",
  ].map((publicOrigin) => ({ publicOrigin })))("拒绝非法 publicOrigin：$publicOrigin", ({ publicOrigin }) => {
    expect(() => validateMagpie({ ...ok, publicOrigin }, 8787)).toThrow(/publicOrigin/);
  });
});

describe("isLoopbackOrPrivateHost", () => {
  it.each([
    "127.0.0.1", "localhost", "192.168.9.101", "10.0.0.5", "172.20.1.1", "169.254.1.1",
    "::1", "fd00::1", "fe80::1",
  ])("接受回环或私网主机 %s", (host) => {
    expect(isLoopbackOrPrivateHost(host)).toBe(true);
  });
  it.each(["8.8.8.8", "magpie.example.com", "172.32.0.1", "::", "2001:4860::1"])("拒绝其他主机 %s", (host) => {
    expect(isLoopbackOrPrivateHost(host)).toBe(false);
  });
});

describe("magpieProxyPort", () => {
  it("未配置时为 null", () => {
    expect(magpieProxyPort({} as never)).toBeNull();
  });
  it("使用配置值或默认 mainPort + 1", () => {
    expect(magpieProxyPort({ port: 8787, magpie: { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef" } } as never)).toBe(8788);
    expect(magpieProxyPort({ port: 8787, magpie: { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef", proxyPort: 9000 } } as never)).toBe(9000);
  });
});

describe("runSetMagpie", () => {
  const pageUrl = "http://127.0.0.1:3430";
  const pageKey = "0123456789abcdef";
  const cliPath = fileURLToPath(new URL("../src/server/cli/index.ts", import.meta.url));
  let dir: string | undefined;

  function newConfigPath(): string {
    dir = mkdtempSync(join(tmpdir(), "m-pi-magpie-"));
    return join(dir, "config.json");
  }

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("创建配置并将 pageKey 写入权限为 600 的文件，不打印 pageKey", async () => {
    const configPath = newConfigPath();
    let output = "";
    const stdout = { write(chunk: string) { output += chunk; return true; } } as never;
    await runSetMagpie({ pageUrl, pageKey, configPath, stdout });
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw.magpie).toEqual({ pageUrl, pageKey, gatewayUrl: "http://127.0.0.1:3425", proxyPort: 8788 });
    expect(raw.cookieSecret).toEqual(expect.any(String));
    expect(raw.password).toBeUndefined();
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(output).toContain(configPath);
    expect(output).not.toContain(pageKey);
  });

  it("仅更新 magpie 页面地址和 key，保留口令、cookieSecret 和其余配置", async () => {
    const configPath = newConfigPath();
    const existing = {
      port: 9000,
      password: { algo: "scrypt", salt: "c2FsdA", hash: "aGFzaA" },
      cookieSecret: "existing-cookie-secret",
      dbPath: "~/.local/state/custom.db",
      newSessionDefaults: { provider: "relay", modelId: "m1", extra: true },
      futureField: true,
      magpie: {
        pageUrl: "https://localhost:8443", pageKey: "fedcba9876543210", gatewayUrl: "http://127.0.0.1:3440",
        proxyPort: 9005, publicOrigin: "http://example.com:9005", futureField: true,
      },
    };
    writeFileSync(configPath, JSON.stringify(existing));
    await runSetMagpie({ pageUrl, pageKey, env: { M_PI_CONFIG: configPath }, stdout: { write() {} } as never });
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      ...existing,
      magpie: { ...existing.magpie, pageUrl, pageKey },
    });
  });

  it("修正已有页面配置时不写入原先缺省的可选字段", async () => {
    const configPath = newConfigPath();
    writeFileSync(configPath, JSON.stringify({ cookieSecret: "s", magpie: { pageUrl: "bad", pageKey: "bad", publicOrigin: null } }));
    await runSetMagpie({ pageUrl, pageKey, configPath, stdout: { write() {} } as never });
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ cookieSecret: "s", magpie: { pageUrl, pageKey } });
  });

  it("拒绝无效的新配置，不改动原文件", async () => {
    const configPath = newConfigPath();
    const before = JSON.stringify({ port: 9000 });
    writeFileSync(configPath, before);
    await expect(runSetMagpie({ pageUrl, pageKey: "short", configPath })).rejects.toThrow(/pageKey/);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("CLI 接受 --page-url 和 --page-key", () => {
    const configPath = newConfigPath();
    const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "set-magpie", "--page-url", pageUrl, "--page-key", pageKey], {
      encoding: "utf8", env: { ...process.env, M_PI_CONFIG: configPath },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).magpie).toMatchObject({ pageUrl, pageKey });
    expect(result.stdout).not.toContain(pageKey);
  });

  it.each([["--page-url", pageUrl], ["--page-key", pageKey], ["--page-url", "--page-key", pageKey]])("CLI 缺参数时打印用法并返回 1：%j", (...args) => {
    const configPath = newConfigPath();
    const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "set-magpie", ...args], {
      encoding: "utf8", env: { ...process.env, M_PI_CONFIG: configPath },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("用法：m-pi set-magpie --page-url <url> --page-key <key>");
    expect(existsSync(configPath)).toBe(false);
  });
});
