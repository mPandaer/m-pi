#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { defaultConfig, defaultConfigPath, loadConfig, saveConfig, saveMagpiePage, type ConfigFile } from "../config.js";
import { hashPassword, MIN_PASSWORD_LENGTH, PasswordTooShortError } from "../password.js";

export interface SetMagpieOptions {
  pageUrl: string;
  pageKey: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
}

export interface SetPasswordOptions {
  configPath?: string;
  password?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
}

class StdinReader {
  private readonly iterator: AsyncIterator<unknown>;
  private buffer = "";

  constructor(input: NodeJS.ReadableStream) {
    this.iterator = input[Symbol.asyncIterator]();
  }

  private async nextChunk(): Promise<string | undefined> {
    const { value, done } = await this.iterator.next();
    if (done) return undefined;
    return typeof value === "string" ? value : String(value);
  }

  async line(): Promise<string> {
    while (!this.buffer.includes("\n")) {
      const chunk = await this.nextChunk();
      if (chunk === undefined) break;
      this.buffer += chunk;
    }
    const end = this.buffer.indexOf("\n");
    const line = (end < 0 ? this.buffer : this.buffer.slice(0, end)).replace(/\r$/, "");
    this.buffer = end < 0 ? "" : this.buffer.slice(end + 1);
    return line;
  }

  async hiddenLine(): Promise<string> {
    let value = "";
    for (;;) {
      const char = this.buffer.charAt(0);
      if (char) this.buffer = this.buffer.slice(1);
      else {
        const chunk = await this.nextChunk();
        if (chunk === undefined) break;
        this.buffer += chunk;
        continue;
      }
      if (char === "\n" || char === "\r") break;
      if (char === "\b" || char === "\u007f") value = value.slice(0, -1);
      else value += char;
    }
    return value;
  }
}

async function readHiddenPassword(reader: StdinReader, stdout: NodeJS.WritableStream, prompt: string): Promise<string> {
  const input = process.stdin;
  stdout.write(prompt);
  if (input.isTTY) input.setRawMode(true);
  try {
    return await reader.hiddenLine();
  } finally {
    if (input.isTTY) input.setRawMode(false);
    stdout.write("\n");
  }
}

async function promptPassword(reader: StdinReader, stdout: NodeJS.WritableStream, hidden: boolean): Promise<string> {
  if (!hidden) {
    stdout.write("请输入口令：");
    return reader.line();
  }
  return readHiddenPassword(reader, stdout, "请输入口令：");
}

async function choosePassword(options: SetPasswordOptions): Promise<string> {
  if (options.password !== undefined) return options.password;
  const fromEnv = options.env?.M_PI_PASSWORD;
  if (fromEnv !== undefined) return fromEnv;

  const stdout = options.stdout ?? process.stdout;
  const reader = new StdinReader(process.stdin);
  const hidden = Boolean(process.stdin.isTTY);
  const first = await promptPassword(reader, stdout, hidden);
  if (!hidden) return first;

  const second = await readHiddenPassword(reader, stdout, "请再次输入口令：");
  if (first !== second) throw new Error("两次输入的口令不一致");
  return first;
}

export async function runSetMagpie(options: SetMagpieOptions): Promise<void> {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultConfigPath(env);
  saveMagpiePage(configPath, { pageUrl: options.pageUrl, pageKey: options.pageKey }, env);
  (options.stdout ?? process.stdout).write(`已写入配置文件：${configPath}\n`);
}

export async function runSetPassword(options: SetPasswordOptions = {}): Promise<void> {
  const password = await choosePassword(options);
  if (password.length < MIN_PASSWORD_LENGTH) throw new PasswordTooShortError();

  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultConfigPath(env);
  const config: ConfigFile = existsSync(configPath)
    ? loadConfig(configPath, { requirePassword: false, env })
    : defaultConfig(env);
  config.password = hashPassword(password);
  if (!config.cookieSecret) config.cookieSecret = randomBytes(32).toString("base64url");
  saveConfig(configPath, config);

  const stdout = options.stdout ?? process.stdout;
  stdout.write(`已写入配置文件：${configPath}\n`);
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "set-password") {
    await runSetPassword({ env: process.env });
    return 0;
  }
  const setMagpieUsage = "m-pi set-magpie --page-url <url> --page-key <key>（传 - 从标准输入读取）";
  if (argv[0] === "set-magpie") {
    let pageUrl: string | undefined;
    let pageKey: string | undefined;
    try {
      const { values } = parseArgs({
        args: argv.slice(1),
        options: { "page-url": { type: "string" }, "page-key": { type: "string" } },
      });
      pageUrl = values["page-url"];
      pageKey = values["page-key"];
    } catch {
      // 只打印用法，不回显可能含 pageKey 的命令行参数。
    }
    if (!pageUrl || !pageKey) {
      process.stderr.write(`用法：${setMagpieUsage}\n`);
      return 1;
    }
    const key = pageKey === "-"
      ? await new StdinReader(process.stdin.setEncoding("utf8")).line()
      : pageKey;
    await runSetMagpie({ pageUrl, pageKey: key, env: process.env });
    return 0;
  }
  process.stderr.write(`用法：m-pi set-password\n      ${setMagpieUsage}\n`);
  return 1;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
