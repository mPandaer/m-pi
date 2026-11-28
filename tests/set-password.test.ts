import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { loadConfig } from "../src/server/config.js";
import { runSetPassword } from "../src/server/cli/index.js";
import { PasswordTooShortError, verifyPassword } from "../src/server/password.js";

const stdout = { write() {} } as never;

function newConfigPath(): string {
  return join(mkdtempSync(join(tmpdir(), "m-pi-sp-")), "config.json");
}

async function withStdin<T>(stream: PassThrough, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { value: stream, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "stdin", descriptor);
  }
}

it("创建配置、写入 scrypt 哈希、权限 600", async () => {
  const file = newConfigPath();
  await runSetPassword({ configPath: file, password: "correct horse", stdout });
  const cfg = loadConfig(file);
  expect(verifyPassword("correct horse", cfg.password)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("保留已有配置字段", async () => {
  const file = newConfigPath();
  writeFileSync(file, JSON.stringify({ host: "10.8.0.2", port: 9000, cookieSecret: "s" }), { mode: 0o600 });
  await runSetPassword({ configPath: file, password: "correct horse", stdout });
  const raw = JSON.parse(readFileSync(file, "utf8"));
  expect(raw.host).toBe("10.8.0.2");
  expect(raw.port).toBe(9000);
});

it("拒绝短口令", async () => {
  const file = newConfigPath();
  await expect(runSetPassword({ configPath: file, password: "short" })).rejects.toThrow(PasswordTooShortError);
});

it("从 M_PI_PASSWORD 读取口令", async () => {
  const file = newConfigPath();
  await runSetPassword({ configPath: file, env: { HOME: "/home/me", M_PI_PASSWORD: "correct horse" }, stdout });
  expect(verifyPassword("correct horse", loadConfig(file).password)).toBe(true);
});

it("向 stdout 打印写入的配置文件路径", async () => {
  const file = newConfigPath();
  let output = "";
  const sink = { write(chunk: string) { output += chunk; return true; } } as never;
  await runSetPassword({ configPath: file, password: "correct horse", stdout: sink });
  expect(output).toContain(file);
});

it("非 TTY 时从 stdin 读取一行口令", async () => {
  const file = newConfigPath();
  const input = new PassThrough();
  input.end("correct horse\n");
  await withStdin(input, () => runSetPassword({ configPath: file, stdout }));
  expect(verifyPassword("correct horse", loadConfig(file).password)).toBe(true);
});

it("TTY 下隐藏输入并读取两次一致的口令", async () => {
  const file = newConfigPath();
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode(mode: boolean) { modes.push(mode); },
  });
  input.end("correct horse\ncorrect horse\n");
  await withStdin(input, () => runSetPassword({ configPath: file, stdout }));
  expect(verifyPassword("correct horse", loadConfig(file).password)).toBe(true);
  expect(modes[0]).toBe(true);
  expect(modes.at(-1)).toBe(false);
});

it("TTY 下两次输入不一致时报错且不写配置", async () => {
  const file = newConfigPath();
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
  });
  input.end("first password\nsecond password\n");
  await expect(withStdin(input, () => runSetPassword({ configPath: file, stdout })))
    .rejects.toThrow(/不一致/);
  expect(existsSync(file)).toBe(false);
});

const cliPath = fileURLToPath(new URL("../src/server/cli/index.ts", import.meta.url));

it("CLI 从环境变量读取口令并写入默认配置路径", () => {
  const file = newConfigPath();
  execFileSync(process.execPath, ["--import", "tsx", cliPath, "set-password"], {
    env: { ...process.env, M_PI_CONFIG: file, M_PI_PASSWORD: "correct horse" },
    stdio: "pipe",
  });
  expect(verifyPassword("correct horse", loadConfig(file).password)).toBe(true);
});

it("未知命令打印用法并返回退出码 1", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "bogus"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("用法：m-pi set-password");
});
