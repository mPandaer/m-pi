# m-pi V1 服务端基础实现计划（01）

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付一个可登录、可管理项目与会话元数据、可浏览服务端目录的 m-pi 服务端，尚不调用 pi。

**Architecture:** 单个 Node/TypeScript 进程，Fastify 提供 HTTP API 与静态资源；`better-sqlite3` 存项目与会话元数据；配置从 `~/.config/m-pi/config.json` 读取；口令用 scrypt 哈希，登录后发放 HMAC 签名的 HttpOnly Cookie；全局默认拒绝未认证请求，写操作校验 Origin。

**Tech Stack:** Node ≥ 22.19、TypeScript、Fastify 5、`@fastify/cookie`、`@fastify/static`、`better-sqlite3`、Vitest。

**Spec:** `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（第 3、4.2、4.7、4.8 的元数据部分、5.1–5.3、5.8–5.11）

## 本计划的范围边界

本计划只覆盖服务端基础。以下属于后续计划，不在本计划实现，也不要提前搭空壳：

- 02：pi RPC 客户端、进程管理、事件归约、快照、`POST /api/sessions`（创建会话）、导出、标题回写。
- 03：WebSocket `/ws`、订阅、`taken-over`、命令表下发。
- 04：前端（登录页、侧栏、聊天、输入区、命令面板、扩展弹窗、未读与通知）。
- 05：helper 扩展、systemd 部署、真实 pi 冒烟。

## Global Constraints

- 服务端目标平台是 Linux + systemd；本计划的测试必须在 macOS/Linux 的 Node 上都能跑。
- Node ≥ 22.19：启动时检查，不满足直接失败，不降级运行。
- 文档、日志、界面文案使用中文；代码标识符用英文。
- 单用户、单口令；仅以 VPN 为边界，不内置 TLS；`secureCookie` 默认 `false`。
- 口令哈希使用 Node `crypto.scrypt`，参数固定 `N=16384, r=8, p=1, keylen=64`，盐 16 字节；比较必须用 `crypto.timingSafeEqual`。
- 登录 Cookie：名称 `m_pi_session`，HttpOnly、SameSite=Lax、Path=/、有效期 7 天；`secureCookie` 为真时加 Secure。
- 登录失败限速：同一 IP 5 分钟内最多 5 次失败，之后拒绝直到窗口过期。
- 所有 POST/PATCH/DELETE 请求必须带 `Origin` 或 `Referer`，且其 host 与请求 `Host` 一致。
- 应用元数据存 SQLite，开启 `journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`；启动执行 `PRAGMA integrity_check`，失败拒绝启动并保留文件。
- 数据库只存元数据，不存任何对话正文。
- 不引入 WebSocket、pi 调用、React；本计划不做前端打包。
- 不把任意用户输入拼进 shell；本计划不启动子进程。

## Review Focus

以下是 spec 隐含、但功能任务自身测试不一定覆盖的输入或故障，最可能伤到实际使用者。每一条都必须在对应任务的测试里落地：

1. 路径参数：`PATCH/DELETE /api/projects/*` 和 `GET /api/fs/list?path=` 收到 URL 编码的 `..`、`%2F`、`%00`、相对路径或指向文件的符号链接时，必须规范化、拒绝或返回 404，且不能产生计划外的文件操作。（Task 8、9）
2. Cookie 与令牌：缺失、被篡改、已过期、`exp == now`、段数错误或超长的 Cookie 必须返回 401，不能抛 500。（Task 4、7）
3. 登录限速的客户端标识：伪造 `X-Forwarded-For` 不能绕过限速；未配置代理时以 socket 地址为准。（Task 7）
4. 配置文件与数据库文件异常：缺字段、坏 JSON、相对 `dbPath`、损坏的 SQLite、不可写目录，进程必须给出明确错误并退出，不静默用默认值或重建数据库。（Task 2、5、11）
5. 请求体与编码：非 JSON body、`null` 字段、超长或含换行的标题/项目名必须被校验为 400 或被安全存储，不能 500、不能写坏数据。（Task 9、10）

---

### Task 1: 工程脚手架与 Node 版本守卫

**Files:**
- Create: `package.json`、`tsconfig.json`、`vitest.config.ts`
- Modify: `.gitignore`
- Create: `src/server/version.ts`
- Test: `tests/version.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces: `assertNodeVersion(version?: string): void`、`UnsupportedNodeError`、`MIN_NODE_VERSION = "22.19.0"`；npm scripts `build`、`test`、`dev`、`start`。

- [ ] **Step 1: 初始化工程并安装依赖**

```bash
npm init -y
npm i fastify @fastify/cookie @fastify/static better-sqlite3
npm i -D typescript tsx vitest @types/node @types/better-sqlite3
```

把 `package.json` 改成（保留 npm 写入的依赖版本，不要手写死版本）：

```json
{
  "name": "m-pi",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.19.0" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run",
    "dev": "tsx src/server/index.ts",
    "start": "node dist/server/index.js",
    "set-password": "tsx src/server/cli/index.ts set-password"
  }
}
```

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
```

`vitest.config.ts`：

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["tests/**/*.test.ts"], environment: "node" },
});
```

测试文件统一用 `../src/...js` 形式导入；Vite 解析器会把 `.js` 映射到对应的 `.ts` 源文件。

在 `.gitignore` 追加：

```
node_modules/
dist/
*.db
*.db-wal
*.db-shm
```

- [ ] **Step 2: 写失败的测试**

`tests/version.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import { assertNodeVersion, UnsupportedNodeError } from "../src/server/version.js";

describe("assertNodeVersion", () => {
  it("接受 22.19.0 及更新版本", () => {
    expect(() => assertNodeVersion("22.19.0")).not.toThrow();
    expect(() => assertNodeVersion("22.19.0-rc.1")).not.toThrow();
    expect(() => assertNodeVersion("23.0.0")).not.toThrow();
  });

  it("拒绝 22.19.0 之前的版本", () => {
    expect(() => assertNodeVersion("22.18.9")).toThrow(UnsupportedNodeError);
    expect(() => assertNodeVersion("20.11.0")).toThrow(UnsupportedNodeError);
  });
});
```

- [ ] **Step 3: 运行测试，确认失败**

Run: `npm test -- tests/version.test.ts`
Expected: FAIL，提示找不到 `src/server/version.js`。

- [ ] **Step 4: 实现版本检查**

`src/server/version.ts`：导出 `MIN_NODE_VERSION`、`UnsupportedNodeError`（`message` 同时包含实际版本与最低版本），`assertNodeVersion(version = process.versions.node)` 先去掉 `-` 之后的后缀，再按 `.` 取前三段数字比较；低于 `[22, 19, 0]` 时抛错。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/version.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts .gitignore src/server/version.ts tests/version.test.ts
git commit -m "chore: scaffold TypeScript server project"
```

---

### Task 2: 配置加载、校验与保存

**Files:**
- Create: `src/server/config.ts`
- Test: `tests/config.test.ts`

**Interfaces:**
- Consumes: `src/server/version.ts` 不参与。
- Produces:

```ts
export interface PasswordRecord { algo: "scrypt"; salt: string; hash: string }
export interface ConfigFile {
  host: string; port: number; password?: PasswordRecord; cookieSecret: string;
  piPath: string; dbPath: string; logDir: string; secureCookie: boolean;
}
export type Config = ConfigFile & { password: PasswordRecord };
export type ConfigErrorCode = "missing" | "invalid";
export class ConfigError extends Error { readonly code: ConfigErrorCode; readonly path: string }
export interface LoadConfigOptions { env?: NodeJS.ProcessEnv; requirePassword?: boolean }
export function defaultConfigPath(env?: NodeJS.ProcessEnv): string
export function defaultConfig(env?: NodeJS.ProcessEnv): ConfigFile
export function loadConfig(configPath?: string, options?: LoadConfigOptions): ConfigFile
export function saveConfig(configPath: string, config: ConfigFile): void
```

- [ ] **Step 1: 写失败的测试**

`tests/config.test.ts`，至少包含：

```ts
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, defaultConfigPath, loadConfig, saveConfig } from "../src/server/config.js";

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
});

describe("loadConfig", () => {
  it("缺失配置时报 missing 并给出 set-password 指引", () => {
    try {
      loadConfig("/nonexistent/m-pi/config.json");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe("missing");
      expect((err as ConfigError).message).toContain("m-pi set-password");
    }
  });

  it("坏 JSON 报 invalid", () => {
    const file = writeConfig({});
    writeFileSync(file, "{not json");
    expect(() => loadConfig(file)).toThrow(ConfigError);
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

  it("拒绝相对 dbPath 和越界端口", () => {
    const rel = writeConfig({ password, cookieSecret: "s", dbPath: "state/m-pi.db" });
    expect(() => loadConfig(rel)).toThrow(ConfigError);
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
});

describe("saveConfig", () => {
  it("保留未知字段并以 600 写入", () => {
    const file = writeConfig({ password, cookieSecret: "s", futureField: 42 });
    const cfg = loadConfig(file);
    saveConfig(file, cfg);
    expect(JSON.parse(readFileSync(file, "utf8")).futureField).toBe(42);
    expect(statSync(file).mode & 0o777).toBe(0o600);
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
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/config.test.ts`
Expected: FAIL，找不到 `config.js`。

- [ ] **Step 3: 实现 `src/server/config.ts`**

规则：

- `defaultConfigPath` 顺序：`M_PI_CONFIG` → `${XDG_CONFIG_HOME}/m-pi/config.json` → `${HOME}/.config/m-pi/config.json`；`HOME` 缺失时抛 `ConfigError("invalid", "", "无法确定配置路径：请设置 HOME 或 M_PI_CONFIG")`。
- `loadConfig` 路径缺省用 `defaultConfigPath(options.env ?? process.env)`；读不到文件抛 `missing`，JSON 解析失败或字段不合法抛 `invalid`，`ConfigError` 构造参数为 `(code, path, message)`，`message` 必须包含文件路径和修复提示。
- `defaultConfig(env)` 返回上面这些默认值，并按 `HOME` 展开 `dbPath`/`logDir`。
- 默认值：`host="127.0.0.1"`、`port=8787`、`piPath="pi"`、`dbPath="~/.local/state/m-pi/m-pi.db"`、`logDir="~/.local/state/m-pi/logs"`、`secureCookie=false`。
- `dbPath`、`logDir` 以 `~/` 开头时用 `HOME` 展开；展开后必须是绝对路径，否则 `invalid`。
- `password` 必须是 `{ algo: "scrypt", salt: string, hash: string }` 且 salt/hash 非空；`requirePassword !== false` 时缺失即 `invalid`。返回值类型是 `ConfigFile`（`password` 可选）；`startServer` 在启动时自行收窄为 `Config`。
- `cookieSecret` 缺失或为空：用 `crypto.randomBytes(32).toString("base64url")` 生成，并立即 `saveConfig` 写回。
- `saveConfig`：`mkdir -p` 父目录，先读原文件（存在且是 JSON 对象时），把已知字段覆盖进去，保留未知字段，写 `<path>.tmp` 后 `rename`，`chmod 600`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/config.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/config.ts tests/config.test.ts
git commit -m "feat: load, validate and persist service config"
```

---

### Task 3: 口令哈希与 `set-password` 命令

**Files:**
- Create: `src/server/password.ts`、`src/server/cli/index.ts`
- Modify: `package.json`（加 `bin`）
- Test: `tests/password.test.ts`、`tests/set-password.test.ts`

**Interfaces:**
- Consumes: `ConfigFile`、`PasswordRecord`、`loadConfig`、`saveConfig`、`defaultConfig`、`defaultConfigPath`。
- Produces:

```ts
export const MIN_PASSWORD_LENGTH = 8;
export function hashPassword(password: string): PasswordRecord
export function verifyPassword(password: string, record: PasswordRecord): boolean
export class PasswordTooShortError extends Error {}
export interface SetPasswordOptions {
  configPath?: string; password?: string; env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
}
export async function runSetPassword(options?: SetPasswordOptions): Promise<void>
```

- [ ] **Step 1: 写失败的测试**

`tests/password.test.ts`：

```ts
import { expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/server/password.js";

it("哈希可验证且两次盐不同", () => {
  const a = hashPassword("correct horse");
  const b = hashPassword("correct horse");
  expect(a.algo).toBe("scrypt");
  expect(a.salt).not.toBe(b.salt);
  expect(verifyPassword("correct horse", a)).toBe(true);
  expect(verifyPassword("wrong", a)).toBe(false);
});

it("畸形记录返回 false 而不抛错", () => {
  expect(verifyPassword("x", { algo: "scrypt", salt: "%%%", hash: "%%%" })).toBe(false);
  expect(verifyPassword("x", { algo: "scrypt", salt: "", hash: "" })).toBe(false);
});
```

`tests/set-password.test.ts`：

```ts
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../src/server/config.js";
import { runSetPassword } from "../src/server/cli/index.js";
import { PasswordTooShortError, verifyPassword } from "../src/server/password.js";

it("创建配置、写入 scrypt 哈希、权限 600", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "m-pi-sp-")), "config.json");
  await runSetPassword({ configPath: file, password: "correct horse", stdout: { write() {} } as never });
  const cfg = loadConfig(file);
  expect(verifyPassword("correct horse", cfg.password)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("保留已有配置字段", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "m-pi-sp-")), "config.json");
  writeFileSync(file, JSON.stringify({ host: "10.8.0.2", port: 9000, cookieSecret: "s" }), { mode: 0o600 });
  await runSetPassword({ configPath: file, password: "correct horse", stdout: { write() {} } as never });
  const raw = JSON.parse(readFileSync(file, "utf8"));
  expect(raw.host).toBe("10.8.0.2");
  expect(raw.port).toBe(9000);
});

it("拒绝短口令", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "m-pi-sp-")), "config.json");
  await expect(runSetPassword({ configPath: file, password: "short" })).rejects.toThrow(PasswordTooShortError);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/password.test.ts tests/set-password.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现口令模块**

`src/server/password.ts`：导出 `PasswordTooShortError`；`scryptSync` 参数 `N=16384, r=8, p=1`，`keylen=64`，`maxmem=64 * 1024 * 1024`；salt/hash 用 `base64url`；`verifyPassword` 先把 salt/hash 解码，解码失败或长度不等返回 `false`，再用 `timingSafeEqual`。

- [ ] **Step 4: 实现 `set-password`**

`src/server/cli/index.ts`：

- `runSetPassword`：口令来源优先级 `options.password` → `options.env?.M_PI_PASSWORD` → 交互式输入（TTY 下用 raw mode 隐藏输入，读两次并要求一致；非 TTY 下从 stdin 读一行）。长度小于 `MIN_PASSWORD_LENGTH` 抛 `PasswordTooShortError`。
- 配置存在时用 `loadConfig(configPath, { requirePassword: false, env: options.env })`；不存在时用 `defaultConfig(options.env)`。写入 `hashPassword(password)`；`cookieSecret` 缺失时用 `crypto.randomBytes(32).toString("base64url")` 补上。最后 `saveConfig`。
- 默认路径用 `defaultConfigPath(env)`；向 `stdout` 打印写入的配置文件路径。
- `main(argv)`：`set-password` 调 `runSetPassword`，其他命令打印用法并返回退出码 1；只有当 `process.argv[1]` 解析出的文件 URL 等于 `import.meta.url` 时才执行 `process.exitCode = await main(process.argv.slice(2))`，保证测试导入该模块时不会触发 CLI。
- `package.json` 增加 `"bin": { "m-pi": "dist/server/cli/index.js" }`。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/password.test.ts tests/set-password.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/server/password.ts src/server/cli/index.ts package.json tests/password.test.ts tests/set-password.test.ts
git commit -m "feat: add scrypt password hashing and set-password CLI"
```

---

### Task 4: 会话令牌与登录限速

**Files:**
- Create: `src/server/auth.ts`、`src/server/rate-limit.ts`
- Test: `tests/auth.test.ts`、`tests/rate-limit.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:

```ts
export const SESSION_COOKIE = "m_pi_session";
export const SESSION_TTL_MS = 604_800_000;
export function createSessionToken(secret: string, nowMs: number): string
export function verifySessionToken(secret: string, token: string | undefined, nowMs: number): boolean
export class LoginRateLimiter {
  constructor(options?: { windowMs?: number; maxFailures?: number; now?: () => number });
  allow(ip: string): boolean;
  recordFailure(ip: string): void;
  reset(ip: string): void;
}
```

- [ ] **Step 1: 写失败的测试**

`tests/auth.test.ts`：

```ts
import { expect, it } from "vitest";
import { createSessionToken, SESSION_TTL_MS, verifySessionToken } from "../src/server/auth.js";

const secret = "test-secret";
const now = 1_700_000_000_000;

it("签名令牌可验证", () => {
  const token = createSessionToken(secret, now);
  expect(verifySessionToken(secret, token, now + 1000)).toBe(true);
});

it("过期边界 exp == now 视为无效", () => {
  const token = createSessionToken(secret, now);
  expect(verifySessionToken(secret, token, now + SESSION_TTL_MS)).toBe(false);
});

it("篡改、错误密钥、缺段、空值都返回 false", () => {
  const token = createSessionToken(secret, now);
  const parts = token.split(".");
  const tampered = [parts[0], String(Number(parts[1]) + 1), parts[2], parts[3]].join(".");
  expect(verifySessionToken(secret, tampered, now)).toBe(false);
  expect(verifySessionToken("other", token, now)).toBe(false);
  expect(verifySessionToken(secret, "v1.x", now)).toBe(false);
  expect(verifySessionToken(secret, "", now)).toBe(false);
  expect(verifySessionToken(secret, undefined, now)).toBe(false);
  expect(verifySessionToken(secret, "v2.1.2.3", now)).toBe(false);
});
```

`tests/rate-limit.test.ts`：

```ts
import { expect, it } from "vitest";
import { LoginRateLimiter } from "../src/server/rate-limit.js";

it("5 次失败后拒绝，窗口过期后恢复，成功可重置", () => {
  let t = 0;
  const limiter = new LoginRateLimiter({ now: () => t });
  for (let i = 0; i < 5; i++) {
    expect(limiter.allow("1.2.3.4")).toBe(true);
    limiter.recordFailure("1.2.3.4");
  }
  expect(limiter.allow("1.2.3.4")).toBe(false);
  expect(limiter.allow("5.6.7.8")).toBe(true);
  t += 5 * 60 * 1000;
  expect(limiter.allow("1.2.3.4")).toBe(true);
});

it("reset 清空失败计数", () => {
  let t = 0;
  const limiter = new LoginRateLimiter({ now: () => t });
  for (let i = 0; i < 5; i++) limiter.recordFailure("a");
  expect(limiter.allow("a")).toBe(false);
  limiter.reset("a");
  expect(limiter.allow("a")).toBe(true);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/auth.test.ts tests/rate-limit.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/auth.ts`**

令牌格式 `v1.<iatMs>.<expMs>.<sig>`，`expMs = iatMs + SESSION_TTL_MS`，`sig = base64url(HMAC-SHA256(secret, \`v1.<iatMs>.<expMs>\`))`。校验：恰好 4 段、版本 `v1`、两个时间戳是十进制整数、`expMs > nowMs`、重算签名长度一致后用 `timingSafeEqual`；任何异常都返回 `false`，不向外抛。

- [ ] **Step 4: 实现 `src/server/rate-limit.ts`**

`LoginRateLimiter` 默认 `windowMs=300_000`、`maxFailures=5`。内部 `Map<string, number[]>`；`recordFailure` 追加当前时间；`allow` 先丢弃窗口外时间戳，再返回 `list.length < maxFailures`；`reset` 删除该 IP。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/auth.test.ts tests/rate-limit.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/server/auth.ts src/server/rate-limit.ts tests/auth.test.ts tests/rate-limit.test.ts
git commit -m "feat: add signed session tokens and login rate limiting"
```

---

### Task 5: 数据库、迁移与项目仓库

**Files:**
- Create: `src/shared/types.ts`、`src/server/db.ts`、`src/server/repositories/projects.ts`
- Test: `tests/db.test.ts`、`tests/projects-repo.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:

```ts
// src/shared/types.ts
export const DEFAULT_SESSION_TITLE = "新会话";
export interface Project { path: string; name: string; trustProject: boolean; addedAt: string }
export interface SessionSummary {
  id: string; sessionFile: string | null; projectPath: string; title: string;
  createdAt: string; lastActivityAt: string; lastCompletedAt: string | null;
  lastReadAt: string | null; running: boolean; lastError: string | null;
  titleSyncPending: boolean;
}
export function isUnread(session: SessionSummary): boolean
export type ApiErrorCode =
  | "unauthorized" | "invalid-credentials" | "rate-limited"
  | "origin-required" | "forbidden-origin" | "invalid-body"
  | "invalid-path" | "project-exists" | "not-found" | "internal";

// src/server/db.ts
import Database from "better-sqlite3";
export type Db = Database.Database;
export class DatabaseIntegrityError extends Error { readonly path: string }
export class DatabaseMigrationError extends Error { readonly path: string }
export function openDatabase(dbPath: string): Db
export function migrate(db: Db): void

// src/server/repositories/projects.ts
export function listProjects(db: Db): Project[]
export function getProject(db: Db, path: string): Project | null
export function insertProject(db: Db, input: { path: string; name: string; trustProject: boolean; addedAt: string }): Project
export function updateProject(db: Db, path: string, patch: { name?: string; trustProject?: boolean }): Project | null
export function deleteProject(db: Db, path: string): boolean
```

- [ ] **Step 1: 写失败的测试**

`tests/db.test.ts`：

```ts
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DatabaseIntegrityError, openDatabase } from "../src/server/db.js";

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), "m-pi-db-")), "m-pi.db");
}

it("建库、迁移、开启 WAL 与外键", () => {
  const db = openDatabase(tempDb());
  expect(db.pragma("user_version", { simple: true })).toBe(1);
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
  expect(names).toEqual(expect.arrayContaining(["projects", "sessions"]));
  db.close();
});

it("重复打开是幂等的", () => {
  const file = tempDb();
  openDatabase(file).close();
  expect(() => openDatabase(file).close()).not.toThrow();
});

it("损坏的数据库拒绝打开且保留文件", () => {
  const file = tempDb();
  writeFileSync(file, "this is not a sqlite database");
  expect(() => openDatabase(file)).toThrow(DatabaseIntegrityError);
  expect(existsSync(file)).toBe(true);
});
```

`tests/projects-repo.test.ts`：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../src/server/db.js";
import { deleteProject, getProject, insertProject, listProjects, updateProject } from "../src/server/repositories/projects.js";

let db: Db;
beforeEach(() => {
  db = openDatabase(join(mkdtempSync(join(tmpdir(), "m-pi-repo-")), "m-pi.db"));
});

it("增删改查", () => {
  const p = insertProject(db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  expect(getProject(db, "/srv/a")).toEqual(p);
  expect(listProjects(db)).toHaveLength(1);
  expect(updateProject(db, "/srv/a", { name: "A", trustProject: true })).toMatchObject({ name: "A", trustProject: true });
  expect(deleteProject(db, "/srv/a")).toBe(true);
  expect(getProject(db, "/srv/a")).toBeNull();
});

it("重复路径抛唯一约束错误", () => {
  const input = { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" };
  insertProject(db, input);
  expect(() => insertProject(db, input)).toThrow();
});

it("按组内最近会话活动倒序，无会话时回落到 added_at", () => {
  insertProject(db, { path: "/srv/old", name: "old", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertProject(db, { path: "/srv/new", name: "new", trustProject: false, addedAt: "2026-01-02T00:00:00.000Z" });
  db.prepare(
    "INSERT INTO sessions (id, project_path, title, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)",
  ).run("s1", "/srv/old", "t", "2026-01-03T00:00:00.000Z", "2026-01-04T00:00:00.000Z");
  expect(listProjects(db).map((p) => p.path)).toEqual(["/srv/old", "/srv/new"]);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/db.test.ts tests/projects-repo.test.ts`
Expected: FAIL。

- [ ] **Step 3: 创建 `src/shared/types.ts`**

按 Interfaces 写类型；`isUnread` 返回 `session.lastCompletedAt !== null && (session.lastReadAt === null || session.lastCompletedAt > session.lastReadAt)`。

- [ ] **Step 4: 实现 `src/server/db.ts`**

- `openDatabase`：`mkdir -p` 父目录；`new Database(path)`；依次 `journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`；`PRAGMA integrity_check` 结果不为 `"ok"` 时关闭连接并抛 `DatabaseIntegrityError`；打开或检查过程中的任意异常都包装为 `DatabaseIntegrityError`（保留原因为 `cause`），文件不删除也不重建；最后 `migrate`。
- `migrate`：以 `PRAGMA user_version` 为版本号，`MIGRATIONS` 数组每项是一个事务内的 SQL；V1 的 SQL 直接抄 spec 5.8 的 `projects`、`sessions` 建表语句与两个索引；事务提交后再 `PRAGMA user_version = 1`；失败回滚并抛 `DatabaseMigrationError`。
- 行映射：`trust_project`/`running`/`title_sync_pending` 用 `!== 0` 转 boolean，其余字段原样。

- [ ] **Step 5: 实现 `src/server/repositories/projects.ts`**

按 Interfaces 实现；`listProjects` 用 `LEFT JOIN sessions` 取每个项目的 `MAX(sessions.last_activity_at)`，按 `COALESCE(MAX(sessions.last_activity_at), projects.added_at) DESC, projects.path ASC` 排序（对应 spec 4.2“项目按组内最近活动时间倒序”）；`updateProject` 至少一个字段才发 UPDATE，否则直接返回当前行；`updateProject`/`deleteProject` 对不存在的路径返回 `null`/`false`。

- [ ] **Step 6: 运行测试，确认通过**

Run: `npm test -- tests/db.test.ts tests/projects-repo.test.ts`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src/shared/types.ts src/server/db.ts src/server/repositories/projects.ts tests/db.test.ts tests/projects-repo.test.ts
git commit -m "feat: add SQLite schema, migrations and project repository"
```

---

### Task 6: 会话元数据仓库与未读判定

**Files:**
- Create: `src/server/repositories/sessions.ts`
- Test: `tests/sessions-repo.test.ts`

**Interfaces:**
- Consumes: `Db`、`Project`、`SessionSummary`、`isUnread`、`deleteProject`。
- Produces:

```ts
export interface NewSession {
  id: string; sessionFile: string | null; projectPath: string; title: string;
  createdAt: string; lastActivityAt: string;
  lastCompletedAt?: string | null; lastReadAt?: string | null;
  running?: boolean; lastError?: string | null; titleSyncPending?: boolean;
}
export interface SessionPatch {
  sessionFile?: string | null; title?: string; lastActivityAt?: string;
  lastCompletedAt?: string | null; lastReadAt?: string | null;
  running?: boolean; lastError?: string | null; titleSyncPending?: boolean;
}
export function listSessions(db: Db): SessionSummary[]
export function getSession(db: Db, id: string): SessionSummary | null
export function insertSession(db: Db, input: NewSession): SessionSummary
export function updateSession(db: Db, id: string, patch: SessionPatch): SessionSummary | null
export function markSessionRead(db: Db, id: string, readAt: string): SessionSummary | null
export function deleteSession(db: Db, id: string): boolean
```

- [ ] **Step 1: 写失败的测试**

`tests/sessions-repo.test.ts`，至少包含：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../src/server/db.js";
import { deleteProject, insertProject } from "../src/server/repositories/projects.js";
import {
  deleteSession, getSession, insertSession, listSessions, markSessionRead, updateSession,
} from "../src/server/repositories/sessions.js";
import { isUnread } from "../src/shared/types.js";

let db: Db;
beforeEach(() => {
  db = openDatabase(join(mkdtempSync(join(tmpdir(), "m-pi-sess-")), "m-pi.db"));
  insertProject(db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
});

function makeSession(id: string, patch: Partial<Parameters<typeof insertSession>[1]> = {}) {
  return insertSession(db, {
    id, sessionFile: `/sessions/${id}.jsonl`, projectPath: "/srv/a", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", ...patch,
  });
}

it("按最近活动倒序列出并映射类型", () => {
  makeSession("a", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
  makeSession("b", { lastActivityAt: "2026-01-02T00:00:00.000Z", running: true, titleSyncPending: true });
  expect(listSessions(db).map(s => s.id)).toEqual(["b", "a"]);
  expect(listSessions(db)[0]).toMatchObject({ running: true, titleSyncPending: true });
});

it("部分更新、标记已读、删除", () => {
  makeSession("a");
  expect(updateSession(db, "a", { title: "新标题", lastError: "boom" })).toMatchObject({ title: "新标题", lastError: "boom" });
  expect(markSessionRead(db, "a", "2026-01-03T00:00:00.000Z")!.lastReadAt).toBe("2026-01-03T00:00:00.000Z");
  expect(deleteSession(db, "a")).toBe(true);
  expect(getSession(db, "a")).toBeNull();
});

it("删除项目级联删除会话", () => {
  makeSession("a");
  deleteProject(db, "/srv/a");
  expect(getSession(db, "a")).toBeNull();
});

it("未读 = lastCompletedAt > lastReadAt，相等或缺失都算已读", () => {
  const base = makeSession("a", { lastCompletedAt: "2026-01-02T00:00:00.000Z" });
  expect(isUnread(base)).toBe(true);
  expect(isUnread({ ...base, lastReadAt: "2026-01-02T00:00:00.000Z" })).toBe(false);
  expect(isUnread({ ...base, lastReadAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
  expect(isUnread({ ...base, lastCompletedAt: null })).toBe(false);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/sessions-repo.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/repositories/sessions.ts`**

`listSessions` 按 `last_activity_at DESC`；`updateSession` 用白名单拼 `SET`，`undefined` 字段跳过，`null` 写成 NULL；`markSessionRead` 是 `updateSession(id, { lastReadAt: readAt })`；布尔值写 `1/0`；不存在的 id 返回 `null`/`false`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/sessions-repo.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/repositories/sessions.ts tests/sessions-repo.test.ts
git commit -m "feat: add session metadata repository and unread rule"
```

---

### Task 7: 应用骨架、认证、Origin 校验、错误与静态资源

**Files:**
- Create: `src/server/app.ts`、`src/server/http-errors.ts`、`src/server/routes/auth.ts`、`public/index.html`
- Test: `tests/helpers/app.ts`、`tests/app-auth.test.ts`、`tests/app-origin.test.ts`、`tests/app-static.test.ts`

**Interfaces:**
- Consumes: `Config`、`Db`、`LoginRateLimiter`、`SESSION_COOKIE`、`createSessionToken`、`verifySessionToken`、`hashPassword`、`ApiErrorCode`。
- Produces:

```ts
export interface AppDeps { config: Config; db: Db; now: () => number; staticRoot: string }
export function buildApp(deps: AppDeps): FastifyInstance
export class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: ApiErrorCode, message: string)
}
export function sendError(reply: FastifyReply, statusCode: number, code: ApiErrorCode, message: string): void
// tests/helpers/app.ts
export function makeTestContext(): {
  dir: string; config: Config; db: Db; app: FastifyInstance;
  setNow(ms: number): void; close(): Promise<void>;
}
export function login(app: FastifyInstance, password?: string): Promise<string> // 返回 Cookie 头值
```

- [ ] **Step 1: 写测试辅助与失败的测试**

`tests/helpers/app.ts`：在临时目录建 `public/index.html`（内容含 `m-pi`），建 `dbDir` 和配置文件；用 `hashPassword("correct horse battery")` 构造 `Config`（`host: "127.0.0.1"`, `port: 8787`, `cookieSecret: "test-secret"`, `piPath: "pi"`, `dbPath`, `logDir`, `secureCookie: false`）；`openDatabase`；`let nowMs = Date.parse("2026-01-01T00:00:00.000Z")`；`buildApp({ config, db, now: () => nowMs, staticRoot })`；返回 `setNow`、`close`（关 app 再关 db）。`login(app, password = "correct horse battery")` 发 `POST /api/login`，带 `origin`/`host` 头，从响应 `cookies` 里取 `m_pi_session`，返回 `m_pi_session=<value>`。

`tests/app-auth.test.ts`：

```ts
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("未登录访问 /api/me 返回 401", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/api/me" });
  expect(res.statusCode).toBe(401);
  expect(res.json().error.code).toBe("unauthorized");
  await ctx.close();
});

it("正确口令登录后可访问 /api/me，Cookie 为 HttpOnly + Lax + 7 天", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies[0]!;
  expect(cookie.name).toBe("m_pi_session");
  expect(res.headers["set-cookie"]).toContain("HttpOnly");
  expect(res.headers["set-cookie"]).toContain("SameSite=Lax");
  expect(res.headers["set-cookie"]).toContain("Max-Age=604800");
  const me = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie: `m_pi_session=${cookie.value}` } });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toEqual({ authenticated: true });
  await ctx.close();
});

it("错误口令 401，5 次后 429，其他 IP 不受影响", async () => {
  const ctx = makeTestContext();
  for (let i = 0; i < 5; i++) {
    const res = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "1.2.3.4", headers: { origin: ORIGIN, host: HOST }, payload: { password: "wrong" } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid-credentials");
  }
  const blocked = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "1.2.3.4", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(blocked.statusCode).toBe(429);
  const other = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "5.6.7.8", headers: { origin: ORIGIN, host: HOST }, payload: { password: "correct horse battery" } });
  expect(other.statusCode).toBe(200);
  await ctx.close();
});

it("Cookie 过期或缺失返回 401 且不是 500", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  ctx.setNow(Date.parse("2026-01-01T00:00:00.000Z") + 604_800_000);
  const res = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  expect(res.statusCode).toBe(401);
  await ctx.close();
});

it("畸形 Cookie 返回 401", async () => {
  const ctx = makeTestContext();
  const longToken = `v1.${"1".repeat(10_000)}.2.3`;
  for (const value of ["", "v1.x", "a.b.c.d.e", "v1.1.2.3", longToken]) {
    const res = await ctx.app.inject({ method: "GET", url: "/api/me", headers: { cookie: `m_pi_session=${encodeURIComponent(value)}` } });
    expect(res.statusCode).toBe(401);
  }
  await ctx.close();
});

it("退出登录清除 Cookie", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "POST", url: "/api/logout", headers: { origin: ORIGIN, host: HOST, cookie } });
  expect(res.statusCode).toBe(200);
  expect(res.cookies[0]?.value).toBe("");
  await ctx.close();
});

it("非对象、缺少 password 或非 JSON body 返回 400", async () => {
  const ctx = makeTestContext();
  const nullPassword = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { origin: ORIGIN, host: HOST }, payload: { password: null } });
  expect(nullPassword.statusCode).toBe(400);
  expect(nullPassword.json().error.code).toBe("invalid-body");
  const brokenJson = await ctx.app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin: ORIGIN, host: HOST, "content-type": "application/json" },
    payload: "{not json",
  });
  expect(brokenJson.statusCode).toBe(400);
  expect(brokenJson.json().error.code).toBe("invalid-body");
  await ctx.close();
});
```

`tests/app-origin.test.ts`：

```ts
import { expect, it } from "vitest";
import { makeTestContext } from "./helpers/app.js";

it("写操作缺少 Origin/Referer 返回 403 origin-required", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { host: "localhost:8787" }, payload: { password: "x" } });
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("origin-required");
  await ctx.close();
});

it("Origin 与 Host 不一致返回 403 forbidden-origin", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", headers: { host: "localhost:8787", origin: "http://evil.example" }, payload: { password: "x" } });
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("forbidden-origin");
  await ctx.close();
});

it("伪造 X-Forwarded-For 不能绕过登录限速", async () => {
  const ctx = makeTestContext();
  for (let i = 0; i < 5; i++) {
    await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "9.9.9.9", headers: { host: "localhost:8787", origin: "http://localhost:8787", "x-forwarded-for": `10.0.0.${i}` }, payload: { password: "wrong" } });
  }
  const res = await ctx.app.inject({ method: "POST", url: "/api/login", remoteAddress: "9.9.9.9", headers: { host: "localhost:8787", origin: "http://localhost:8787", "x-forwarded-for": "10.0.0.99" }, payload: { password: "correct horse battery" } });
  expect(res.statusCode).toBe(429);
  await ctx.close();
});
```

`tests/app-static.test.ts`：

```ts
import { expect, it } from "vitest";
import { makeTestContext } from "./helpers/app.js";

it("根路径返回 index.html 并带安全头", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/" });
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain("m-pi");
  expect(res.headers["content-security-policy"]).toContain("script-src 'self'");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  await ctx.close();
});

it("非 API 的 HTML 请求回落到 index.html", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/sessions/abc", headers: { accept: "text/html" } });
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain("m-pi");
  await ctx.close();
});

it("未知 API 对已登录用户返回 JSON 404", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "GET", url: "/api/unknown", headers: { cookie } });
  expect(res.statusCode).toBe(404);
  expect(res.json().error.code).toBe("not-found");
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/app-auth.test.ts tests/app-origin.test.ts tests/app-static.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/http-errors.ts`**

`HttpError` 按 Interfaces；再导出 `sendError(reply, statusCode, code, message)`：`reply.code(statusCode).send({ error: { code, message } })`。

- [ ] **Step 4: 实现 `src/server/app.ts`**

按以下顺序注册：

1. `fastify({ logger: false })`；`register(cookie)`；`register(static, { root: deps.staticRoot, prefix: "/", wildcard: true })`。
2. `onRequest`：`POST/PATCH/DELETE` 时取 `origin ?? referer`；都没有 → `HttpError(403, "origin-required", "缺少 Origin")`；用 `new URL()` 解析，异常或 `url.host !== request.headers.host` → `HttpError(403, "forbidden-origin", "来源不匹配")`。
3. `preHandler`：公开请求直接放行——`GET` 且 URL 不以 `/api/` 开头，或 `POST` 且路径为 `/api/login`；其余从 `request.cookies[SESSION_COOKIE]` 取令牌，`verifySessionToken(config.cookieSecret, token, now())` 失败 → `HttpError(401, "unauthorized", "请先登录")`。
4. 错误处理器：`HttpError` → `sendError`；body 解析错误（`err.statusCode === 400`）→ `invalid-body`；其余记录日志（`console.error`）后 500 `internal`。
5. `onSend`：HTML 响应加 CSP（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`），所有响应加 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
6. `setNotFoundHandler`：`GET`、非 `/api/`、`accept` 含 `text/html` → `reply.type("text/html; charset=utf-8").sendFile("index.html")`；否则 JSON 404。
7. 调用 `registerAuthRoutes(app, deps)`。

- [ ] **Step 5: 实现 `src/server/routes/auth.ts`**

- `POST /api/login`：`body.password` 必须是字符串，否则 `invalid-body`；先 `limiter.allow(request.ip)`，否则 429 `rate-limited`；`verifyPassword` 失败 → `recordFailure` + 401 `invalid-credentials`；成功 → `reset`，`createSessionToken(config.cookieSecret, now())`，`reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", secure: config.secureCookie, maxAge: 604800 })`，返回 `{ ok: true }`。
- `POST /api/logout`：`reply.clearCookie(SESSION_COOKIE, { path: "/" })`，返回 `{ ok: true }`。
- `GET /api/me`：返回 `{ authenticated: true }`。
- 每个 `buildApp` 实例创建一个新的 `LoginRateLimiter({ now: deps.now })`。

- [ ] **Step 6: 创建 `public/index.html`**

```html
<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>m-pi</title></head>
  <body><h1>m-pi 服务已启动</h1><p>前端在后续计划中提供。</p></body>
</html>
```

- [ ] **Step 7: 运行测试，确认通过**

Run: `npm test -- tests/app-auth.test.ts tests/app-origin.test.ts tests/app-static.test.ts`
Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add src/server/app.ts src/server/http-errors.ts src/server/routes/auth.ts public/index.html tests/helpers/app.ts tests/app-auth.test.ts tests/app-origin.test.ts tests/app-static.test.ts
git commit -m "feat: add app skeleton with cookie auth, origin checks and static serving"
```

---

### Task 8: 路径校验与目录浏览 API

**Files:**
- Create: `src/server/paths.ts`、`src/server/routes/fs.ts`
- Modify: `src/server/app.ts`
- Test: `tests/paths.test.ts`、`tests/fs-route.test.ts`

**Interfaces:**
- Consumes: `HttpError`、`AppDeps`、`buildApp`。
- Produces:

```ts
export type PathErrorCode = "not-absolute" | "not-found" | "not-directory" | "not-readable" | "not-writable";
export class PathValidationError extends Error { readonly code: PathErrorCode; readonly path: string }
export async function resolveProjectPath(input: string): Promise<string>
export async function resolveDirectory(input: string): Promise<string>
export async function listDirectories(dir: string): Promise<{ name: string; path: string }[]>
export function registerFsRoutes(app: FastifyInstance, deps: AppDeps): void
```

- [ ] **Step 1: 写失败的测试**

`tests/paths.test.ts`，至少包含：

```ts
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PathValidationError, resolveDirectory, resolveProjectPath } from "../src/server/paths.js";

it("接受存在、可读写的绝对目录并返回 realpath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  await expect(resolveProjectPath(dir)).resolves.toBe(await realpath(dir));
});

it("拒绝相对路径、NUL、文件、不存在路径和指向文件的符号链接", async () => {
  const base = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  const file = join(base, "f.txt");
  writeFileSync(file, "x");
  const link = join(base, "link-to-file");
  symlinkSync(file, link);
  await expect(resolveProjectPath("relative/dir")).rejects.toThrow(PathValidationError);
  await expect(resolveProjectPath(`${base}\0x`)).rejects.toThrow(PathValidationError);
  await expect(resolveProjectPath(file)).rejects.toMatchObject({ code: "not-directory" });
  await expect(resolveProjectPath(link)).rejects.toMatchObject({ code: "not-directory" });
  await expect(resolveProjectPath(join(base, "missing"))).rejects.toMatchObject({ code: "not-found" });
});

it("拒绝不可写目录（只查存在性时不受影响）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  chmodSync(dir, 0o500);
  await expect(resolveProjectPath(dir)).rejects.toMatchObject({ code: "not-writable" });
  await expect(resolveDirectory(dir)).resolves.toBe(await realpath(dir));
  chmodSync(dir, 0o700);
});
```

`tests/fs-route.test.ts`：

```ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("列出子目录（含隐藏目录），按名称排序，返回 parent", async () => {
  const ctx = makeTestContext();
  const base = mkdtempSync(join(tmpdir(), "m-pi-fs-"));
  mkdirSync(join(base, "b"));
  mkdirSync(join(base, ".hidden"));
  writeFileSync(join(base, "file.txt"), "x");
  const cookie = await login(ctx.app);
  const res = await ctx.app.inject({ method: "GET", url: `/api/fs/list?path=${encodeURIComponent(base)}`, headers: { cookie } });
  const real = await realpath(base);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ path: real, parent: dirname(real), directories: [{ name: ".hidden" }, { name: "b" }] });
  await ctx.close();
});

it("相对路径返回 400，文件返回 400，NUL 返回 400", async () => {
  const ctx = makeTestContext();
  const base = mkdtempSync(join(tmpdir(), "m-pi-fs-"));
  const file = join(base, "file.txt");
  writeFileSync(file, "x");
  const cookie = await login(ctx.app);
  const rel = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=relative", headers: { cookie } });
  expect(rel.statusCode).toBe(400);
  expect(rel.json().error.code).toBe("invalid-path");
  const regularFile = await ctx.app.inject({ method: "GET", url: `/api/fs/list?path=${encodeURIComponent(file)}`, headers: { cookie } });
  expect(regularFile.statusCode).toBe(400);
  expect(regularFile.json().error.code).toBe("invalid-path");
  const nul = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=%2Ftmp%00x", headers: { cookie } });
  expect(nul.statusCode).toBe(400);
  await ctx.close();
});

it("未登录 401", async () => {
  const ctx = makeTestContext();
  const res = await ctx.app.inject({ method: "GET", url: "/api/fs/list?path=%2Ftmp" });
  expect(res.statusCode).toBe(401);
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/paths.test.ts tests/fs-route.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/paths.ts`**

`resolveProjectPath`：空串或含 `\0` → `PathValidationError("not-absolute")`；`path.isAbsolute` 为假 → `not-absolute`；`fs.realpath` 的 `ENOENT`/`ENOTDIR` → `not-found`，其他错误 → `not-readable`；`stat` 非目录 → `not-directory`；`fs.access(R_OK | W_OK)` 失败 → `not-writable`；返回 realpath。

`resolveDirectory` 同上，但只检查 `R_OK`（不可写不算错）。

`listDirectories`：对每个 `readdir({ withFileTypes: true })` 条目做 `stat`（跟随符号链接），保留目录，返回 `{ name, path: join(dir, name) }`，按 `name` 排序；单个条目的 `ENOENT` 跳过。

- [ ] **Step 4: 实现路由并注册**

`src/server/routes/fs.ts`：`GET /api/fs/list`；`path` query 缺失或非字符串 → `HttpError(400, "invalid-path", "缺少 path")`；`PathValidationError` 统一映射为 `HttpError(400, "invalid-path", err.message)`；成功返回 `{ path, parent, directories }`，`parent` 在根目录时为 `null`。

在 `src/server/app.ts` 的 `buildApp` 末尾调用 `registerFsRoutes(app, deps)`。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/paths.test.ts tests/fs-route.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/server/paths.ts src/server/routes/fs.ts src/server/app.ts tests/paths.test.ts tests/fs-route.test.ts
git commit -m "feat: validate paths and add directory browsing API"
```

---

### Task 9: 项目 HTTP API

**Files:**
- Create: `src/server/routes/projects.ts`、`src/server/validation.ts`
- Modify: `src/server/app.ts`
- Test: `tests/projects-routes.test.ts`

**Interfaces:**
- Consumes: `AppDeps`、`HttpError`、`resolveProjectPath`、`listProjects`、`getProject`、`insertProject`、`updateProject`、`deleteProject`。
- Produces: `registerProjectRoutes(app: FastifyInstance, deps: AppDeps): void`；`validateDisplayName(value: unknown): string`（供 Task 10 复用）；路由 `GET/POST /api/projects`、`PATCH/DELETE /api/projects/*`。

- [ ] **Step 1: 写失败的测试**

`tests/projects-routes.test.ts`，至少包含：

```ts
import { mkdtempSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

it("添加、列出、改名、删除项目", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const real = await realpath(dir);
  const created = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  expect(created.statusCode).toBe(201);
  expect(created.json().project).toMatchObject({ path: real, name: basename(real), trustProject: false });

  const list = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(list.json().projects).toHaveLength(1);

  const patched = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST }, payload: { name: "新名字", trustProject: true } });
  expect(patched.statusCode).toBe(200);
  expect(patched.json().project).toMatchObject({ name: "新名字", trustProject: true });

  const deleted = await ctx.app.inject({ method: "DELETE", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(deleted.statusCode).toBe(204);
  const empty = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(empty.json().projects).toEqual([]);
  await ctx.close();
});

it("重复添加 409，无效路径 400，未知项目 404", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const add = () => ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  await add();
  expect((await add()).statusCode).toBe(409);
  const bad = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: "relative" } });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error.code).toBe("invalid-path");
  const missing = await ctx.app.inject({ method: "DELETE", url: "/api/projects/%2Fno%2Fsuch", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(missing.statusCode).toBe(404);
  await ctx.close();
});

it("编码的 .. 路径不会误删其他项目", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  const res = await ctx.app.inject({ method: "DELETE", url: "/api/projects/%2E%2E%2F%2E%2E%2Fetc", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(res.statusCode).toBe(404);
  const list = await ctx.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  expect(list.json().projects).toHaveLength(1);
  await ctx.close();
});

it("名称含换行或超长返回 400", async () => {
  const ctx = makeTestContext();
  const cookie = await login(ctx.app);
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proj-"));
  const real = await realpath(dir);
  await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { path: dir } });
  for (const name of ["a\nb", "x".repeat(101)]) {
    const res = await ctx.app.inject({ method: "PATCH", url: `/api/projects/${encodeURIComponent(real)}`, headers: { cookie, origin: ORIGIN, host: HOST }, payload: { name } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid-body");
  }
  await ctx.close();
});

it("未登录 401，写操作缺 Origin 403", async () => {
  const ctx = makeTestContext();
  expect((await ctx.app.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(401);
  const res = await ctx.app.inject({ method: "POST", url: "/api/projects", headers: { host: HOST }, payload: { path: "/tmp" } });
  expect(res.statusCode).toBe(403);
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/projects-routes.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/routes/projects.ts`**

- 名称规则：`trim()` 后长度 1–100，且不含 `\n`/`\r`；否则 `HttpError(400, "invalid-body", "名称不合法")`。把这条规则实现为 `src/server/validation.ts` 的 `validateDisplayName(value: unknown): string`，Task 10 复用。
- `POST`：`path` 非字符串或 `trustProject` 不是 boolean 且非 undefined → `invalid-body`；`resolveProjectPath`；已存在 → 409 `project-exists`；插入时 `name = basename(realpath) || realpath`，把名称里的 `\r`/`\n` 替换为空格并截断到 100 字符，`addedAt = new Date(now()).toISOString()`；返回 201 `{ project }`。
- `PATCH /api/projects/*`：从 `request.params["*"]` 取路径；body 必须至少含 `name` 或 `trustProject` 之一；`name` 交给 `validateDisplayName`，`trustProject` 必须是 boolean，否则 `invalid-body`；项目不存在 → 404；返回 `{ project }`。
- `DELETE /api/projects/*`：不存在 → 404；存在则删除元数据（本计划没有运行中的会话，不做 abort）并返回 204。
- `PathValidationError` 统一映射为 `HttpError(400, "invalid-path", err.message)`。
- 在 `buildApp` 末尾调用 `registerProjectRoutes`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/projects-routes.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/routes/projects.ts src/server/validation.ts src/server/app.ts tests/projects-routes.test.ts
git commit -m "feat: add project management HTTP API"
```

---

### Task 10: 会话元数据 HTTP API

**Files:**
- Create: `src/server/routes/sessions.ts`
- Modify: `src/server/app.ts`
- Test: `tests/sessions-routes.test.ts`

**Interfaces:**
- Consumes: `AppDeps`、`HttpError`、`validateDisplayName`、`listSessions`、`getSession`、`updateSession`、`markSessionRead`、`deleteSession`、`insertProject`、`insertSession`（仅测试用）。
- Produces: `registerSessionRoutes(app: FastifyInstance, deps: AppDeps): void`；路由 `GET /api/sessions`、`PATCH /api/sessions/:id`、`POST /api/sessions/:id/read`、`DELETE /api/sessions/:id`。`POST /api/sessions` 不实现，留给计划 02。

- [ ] **Step 1: 写失败的测试**

`tests/sessions-routes.test.ts`，至少包含：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;

function seed(ctx: ReturnType<typeof makeTestContext>) {
  insertProject(ctx.db, { path: "/srv/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(ctx.db, { id: "s1", sessionFile: "/sessions/s1.jsonl", projectPath: "/srv/a", title: "旧标题", createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z" });
}

it("列出、改名并标记标题待同步、标记已读、删除", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);

  const list = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(list.json().sessions.map((s: any) => s.id)).toEqual(["s1"]);

  const renamed = await ctx.app.inject({ method: "PATCH", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title: "新标题" } });
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json().session).toMatchObject({ title: "新标题", titleSyncPending: true });

  const read = await ctx.app.inject({ method: "POST", url: "/api/sessions/s1/read", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(read.statusCode).toBe(200);
  expect(read.json().session.lastReadAt).toBe("2026-01-01T00:00:00.000Z");

  const del = await ctx.app.inject({ method: "DELETE", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST } });
  expect(del.statusCode).toBe(204);
  const after = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(after.json().sessions).toEqual([]);
  await ctx.close();
});

it("未知会话 404，非法标题 400", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);
  expect((await ctx.app.inject({ method: "PATCH", url: "/api/sessions/nope", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title: "x" } })).statusCode).toBe(404);
  for (const title of ["", "   ", "x".repeat(101), "a\nb", 42]) {
    const res = await ctx.app.inject({ method: "PATCH", url: "/api/sessions/s1", headers: { cookie, origin: ORIGIN, host: HOST }, payload: { title } });
    expect(res.statusCode).toBe(400);
  }
  await ctx.close();
});

it("未登录 401", async () => {
  const ctx = makeTestContext();
  expect((await ctx.app.inject({ method: "GET", url: "/api/sessions" })).statusCode).toBe(401);
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/sessions-routes.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/routes/sessions.ts`**

- `GET /api/sessions` → `{ sessions: listSessions(db) }`。
- `PATCH /api/sessions/:id`：`title` 交给 `validateDisplayName`，失败即 `invalid-body`；`updateSession(db, id, { title, titleSyncPending: true })`；`null` → 404；返回 `{ session }`。
- `POST /api/sessions/:id/read`：`markSessionRead(db, id, new Date(now()).toISOString())`；`null` → 404；返回 `{ session }`。
- `DELETE /api/sessions/:id`：`deleteSession` 为 false → 404；否则 204。本计划没有运行中进程，不涉及 abort。
- 在 `buildApp` 末尾调用 `registerSessionRoutes`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/sessions-routes.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/routes/sessions.ts src/server/app.ts tests/sessions-routes.test.ts
git commit -m "feat: add session metadata HTTP API"
```

---

### Task 11: 启动装配、冒烟测试与命令文档

**Files:**
- Create: `src/server/start.ts`、`src/server/index.ts`
- Modify: `AGENTS.md`
- Test: `tests/startup.test.ts`

**Interfaces:**
- Consumes: `assertNodeVersion`、`loadConfig`、`openDatabase`、`buildApp`。
- Produces:

```ts
export interface StartOptions { configPath?: string; env?: NodeJS.ProcessEnv; host?: string; port?: number }
export interface RunningServer { app: FastifyInstance; url: string; close(): Promise<void> }
export async function startServer(options?: StartOptions): Promise<RunningServer>
```

- [ ] **Step 1: 写失败的测试**

`tests/startup.test.ts`：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runSetPassword } from "../src/server/cli/index.js";
import { startServer } from "../src/server/start.js";

it("真实监听：根路径 200，登录后可访问 /api/projects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-start-"));
  const configPath = join(dir, "config.json");
  await runSetPassword({ configPath, password: "correct horse", env: { HOME: dir }, stdout: { write() {} } as never });

  const server = await startServer({ configPath, env: { HOME: dir }, host: "127.0.0.1", port: 0 });
  try {
    const root = await fetch(`${server.url}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("m-pi");

    expect((await fetch(`${server.url}/api/me`)).status).toBe(401);

    const login = await server.app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: server.url, host: new URL(server.url).host },
      payload: { password: "correct horse" },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies[0]!.value;

    const list = await server.app.inject({ method: "GET", url: "/api/projects", headers: { cookie: `m_pi_session=${cookie}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ projects: [] });
  } finally {
    await server.close();
  }
});

it("配置缺失时启动失败且错误信息包含 set-password", async () => {
  await expect(startServer({ configPath: "/nonexistent/m-pi-config.json" })).rejects.toThrow(/set-password/);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/startup.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/start.ts`**

顺序：`assertNodeVersion()` → `loadConfig(options.configPath, { env: options.env })`（返回 `ConfigFile`；`password` 缺失时抛 `ConfigError("invalid", 路径, "缺少口令，请运行 m-pi set-password")`，收窄后才当 `Config` 使用）→ `mkdir -p config.logDir` → `openDatabase(config.dbPath)` → `buildApp({ config, db, now: () => Date.now(), staticRoot: fileURLToPath(new URL("../../public", import.meta.url)) })` → `app.listen({ host: options.host ?? config.host, port: options.port ?? config.port })`。监听返回的地址存为 `url`（`http://<host>:<port>`，host 为 `0.0.0.0`/`::` 时展示为 `127.0.0.1`）。`close()` 先 `app.close()` 再 `db.close()`，可重复调用。任一步失败时先关闭已打开的数据库再抛出；`DatabaseIntegrityError`/`ConfigError` 的错误信息里必须包含文件路径。

- [ ] **Step 4: 实现 `src/server/index.ts`**

```ts
import { startServer } from "./start.js";

try {
  const server = await startServer();
  console.log(JSON.stringify({ level: "info", msg: "m-pi listening", url: server.url }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.close().finally(() => process.exit(0));
    });
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
```

- [ ] **Step 5: 运行全部测试，确认通过**

Run: `npm test`
Expected: 全部 PASS（Task 1–11 的所有测试）。

- [ ] **Step 6: 更新 `AGENTS.md`**

把“当前状态”改为：已有服务端基础实现（配置、认证、SQLite 元数据、项目/会话元数据 HTTP API、目录浏览），尚无 pi RPC、WebSocket、前端。新增“命令”一节，写入真实命令：

```bash
npm ci                 # 安装依赖（better-sqlite3 优先用预编译二进制）
npm run set-password   # 首次部署设置口令，写入 ~/.config/m-pi/config.json
npm run dev            # tsx 直接运行服务端
npm run build          # 编译到 dist/
npm start              # 运行编译产物
npm test               # Vitest 全量测试
```

同时保留“首次搭建工程后补真实命令”的约定不再适用，改成“新增命令时同步更新本节”。

- [ ] **Step 7: 构建并手工启动一次**

Run: `npm run build && node dist/server/index.js`
Expected: 未设置配置时打印包含 `m-pi set-password` 的错误并以非零码退出；设置配置后打印监听地址，`curl -i http://127.0.0.1:8787/` 返回 200 与 CSP 头。验证后停止进程。

- [ ] **Step 8: 提交**

```bash
git add src/server/start.ts src/server/index.ts tests/startup.test.ts AGENTS.md
git commit -m "feat: wire server startup and document real commands"
```

---

## 完成后状态

- `npm test` 覆盖：版本检查、配置、口令、令牌、限速、数据库与迁移、两个仓库、应用认证/Origin/静态、路径校验、目录浏览、项目与会话 API、真实监听冒烟。
- 可运行的服务能登录、添加/改名/删除项目、浏览目录、读取/改名/标记已读/删除会话元数据。
- 不调用 pi、不接受 WebSocket、没有前端；这些由计划 02–05 交付。
