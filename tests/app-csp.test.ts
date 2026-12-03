import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildApp } from "../src/server/app.js";
import { defaultConfig, type MagpieConfig } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { hashPassword } from "../src/server/password.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const magpie = { pageUrl: "http://127.0.0.1:3430", pageKey: "0123456789abcdef" };

async function htmlCsp(magpie: MagpieConfig | null, proxyPort: number | null, host = "192.168.9.101:8787", secureCookie = false) {
  const staticRoot = mkdtempSync(join(tmpdir(), "m-pi-csp-"));
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>m-pi</title>");
  const config = { ...defaultConfig({ HOME: staticRoot }), magpie, secureCookie, password: hashPassword("test password") };
  const db = openDatabase(":memory:");
  const now = () => 0;
  const manager = createSessionManager({ config, db, now });
  const app = buildApp({ config, db, now, staticRoot, manager, magpieRuntime: { proxyPort } });
  try {
    const response = await app.inject({ method: "GET", url: "/", headers: { host } });
    expect(response.statusCode).toBe(200);
    return response.headers["content-security-policy"];
  } finally {
    await app.close();
    db.close();
    rmSync(staticRoot, { recursive: true, force: true });
  }
}

function frameSrc(csp: string | string[] | number | undefined) {
  expect(typeof csp).toBe("string");
  return String(csp).split(";").map((part) => part.trim()).filter((part) => part.startsWith("frame-src "));
}

it("magpie 已监听时 CSP 只放开请求主机上的反代端口", async () => {
  const csp = await htmlCsp(magpie, 8788);
  expect(frameSrc(csp)).toEqual(["frame-src http://192.168.9.101:8788"]);
  expect(csp).not.toContain("*");
});

it("配置同主机 publicOrigin 时 CSP 只允许 iframe 实际使用的源", async () => {
  const csp = await htmlCsp({ ...magpie, publicOrigin: "http://[::1]:18788/" }, 8788, "[::1]:8787");
  expect(frameSrc(csp)).toEqual(["frame-src http://[::1]:18788"]);
});

it("HTML CSP 允许 blob 图片预览，未配置 magpie 时不放开 frame-src", async () => {
  await expect(htmlCsp(null, 8788)).resolves.toBe(
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
});

it("已配置但反代未监听时不放开 frame-src", async () => {
  await expect(htmlCsp(magpie, null)).resolves.not.toContain("frame-src");
});

it("CSP 不使用 Host 里的通配字符", async () => {
  await expect(htmlCsp(magpie, 8788, "*.example:8787")).resolves.not.toContain("frame-src");
});

it("publicOrigin 与请求主机不符时不放开 frame-src", async () => {
  await expect(htmlCsp({ ...magpie, publicOrigin: "http://other.example:8788" }, 8788)).resolves.not.toContain("frame-src");
});

it("HTTPS 部署不放开 frame-src", async () => {
  await expect(htmlCsp(magpie, 8788, "192.168.9.101:8787", true)).resolves.not.toContain("frame-src");
});
