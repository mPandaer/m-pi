import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkPi, startupWarnings } from "../src/server/diagnostics.js";

it("绑定 0.0.0.0 时提示口令是唯一防线", () => {
  const warnings = startupWarnings({
    host: "0.0.0.0", staticRoot: "/opt/m-pi/dist/client", distClient: "/opt/m-pi/dist/client",
    pi: { ok: true, version: "1.6.0" },
  });
  expect(warnings.join("\n")).toContain("口令是唯一防线");
});

it("静态产物回落到 public 时提示先构建", () => {
  const warnings = startupWarnings({
    host: "10.8.0.2", staticRoot: "/opt/m-pi/public", distClient: "/opt/m-pi/dist/client",
    pi: { ok: true, version: "1.6.0" },
  });
  expect(warnings.join("\n")).toContain("npm run build");
});

it("pi 版本过低时提示升级到 1.6", () => {
  const warnings = startupWarnings({
    host: "10.8.0.2", staticRoot: "/x", distClient: "/x",
    pi: { ok: false, version: "1.4.0", message: "pi 版本过低：1.4.0" },
  });
  expect(warnings.join("\n")).toContain("1.6");
});

it("checkPi 解析假 pi 的版本并拒绝 1.4.0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-diag-"));
  const script = join(dir, "fake-pi.mjs");
  writeFileSync(script, "console.log('1.4.0');\n");
  const status = await checkPi({ path: process.execPath, args: [script] });
  expect(status).toMatchObject({ ok: false, version: "1.4.0" });
  expect(status.message).toContain("1.6");
});

it("checkPi 在超时后返回超时提示，不阻塞启动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-diag-"));
  const script = join(dir, "hanging-pi.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const started = Date.now();
  const status = await checkPi({ path: process.execPath, args: [script] }, { timeoutMs: 50 });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(status.ok).toBe(false);
  expect(status.message).toContain("pi 版本检查超时");
  expect(status.message).toContain("piPath");
});
