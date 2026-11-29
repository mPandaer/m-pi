import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { Config } from "../src/server/config.js";
import { createModelProbe } from "../src/server/providers/probe.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 把可执行包装脚本写到临时目录，让探针像启动真实 pi 一样启动假 pi。 */
function writeLauncher(dir: string, script: string, args: string[]): string {
  const path = join(dir, "pi");
  const command = [process.execPath, script, ...args].map(shellQuote).join(" ");
  writeFileSync(path, `#!/bin/sh\nexec ${command} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

function testConfig(options: { scenario?: unknown; piPath?: string } = {}): Config {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-probe-"));
  dirs.push(dir);
  let piPath = options.piPath;
  if (piPath === undefined) {
    const scenarioPath = join(dir, "scenario.json");
    writeFileSync(scenarioPath, JSON.stringify(options.scenario ?? {}));
    piPath = writeLauncher(dir, fakePi, [scenarioPath]);
  }
  return {
    host: "127.0.0.1",
    port: 8787,
    password: { algo: "scrypt", salt: "salt", hash: "hash" },
    cookieSecret: "test-secret",
    piPath,
    dbPath: join(dir, "state", "m-pi.db"),
    logDir: join(dir, "logs"),
    secureCookie: false,
    piAgentDir: join(dir, "agent"),
  };
}

it("回读返回 provider/modelId 集合", async () => {
  const probe = createModelProbe(testConfig({
    scenario: {
      steps: [{
        match: "get_available_models",
        repeat: true,
        response: { models: [{ provider: "relay", id: "m1" }, { provider: "openai", id: "gpt-5" }] },
      }],
    },
  }));
  await expect(probe.probeAvailableModels()).resolves.toEqual(new Set(["relay/m1", "openai/gpt-5"]));
}, 20_000);

it("忽略缺字段的模型条目，只保留 provider/id 都是非空字符串的项", async () => {
  const probe = createModelProbe(testConfig({
    scenario: {
      steps: [{
        match: "get_available_models",
        repeat: true,
        response: {
          models: [
            { provider: "relay", id: "m1" },
            { provider: "", id: "empty-provider" },
            { provider: "relay" },
            { id: "missing-provider" },
            { provider: "relay", id: "" },
            "junk",
            null,
            { provider: "openai", id: "gpt-5" },
          ],
        },
      }],
    },
  }));
  await expect(probe.probeAvailableModels()).resolves.toEqual(new Set(["relay/m1", "openai/gpt-5"]));
}, 20_000);

it("pi 返回空模型列表时返回空集合，而不是抛错", async () => {
  const probe = createModelProbe(testConfig({
    scenario: {
      steps: [{ match: "get_available_models", repeat: true, response: { models: [] } }],
    },
  }));
  await expect(probe.probeAvailableModels()).resolves.toEqual(new Set());
}, 20_000);

it("pi 启动失败时抛出描述性错误", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-probe-"));
  dirs.push(dir);
  const probe = createModelProbe(testConfig({ piPath: join(dir, "missing-pi") }));
  await expect(probe.probeAvailableModels()).rejects.toThrow(/无法启动 pi 探针/);
}, 20_000);

it("10 秒内无响应时抛错并结束子进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-probe-"));
  dirs.push(dir);
  const pidFile = join(dir, "child.pid");
  const silent = join(dir, "silent.mjs");
  writeFileSync(silent, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.stdin.resume();
    process.stdin.on("end", () => {});
  `);
  const piPath = writeLauncher(dir, silent, []);
  const probe = createModelProbe(testConfig({ piPath }));

  const started = Date.now();
  await expect(probe.probeAvailableModels()).rejects.toThrow(/超时/);
  expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);

  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  expect(alive).toBe(false);
}, 25_000);
