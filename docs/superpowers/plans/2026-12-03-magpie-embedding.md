# magpie 嵌入实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 m-pi 的设置页把 magpie 的供应商/模型配置页嵌进来，并删除 m-pi 自己的供应商管理实现。

**Architecture:** 服务端起一个独立的透明反代监听 `0.0.0.0:<proxyPort>`（默认主端口 +1），把请求转发到 `127.0.0.1:3430` 的 magpie 页面，复用 m-pi 的会话 cookie 做认证、改写 `Origin`/`Referer`、注入 magpie page key 的 cookie、在 HTML 里注入一段把 magpie CSS 变量映射到 IDEA Dark 的样式。前端设置页用一个 iframe 指向它，并提供一条只读状态（`GET /api/magpie`）。

**Tech Stack:** Node 22 + TypeScript + Fastify 5（主服务）+ 原生 `node:http`（反代）+ React 19 + Vitest + Playwright。

**Spec:** `docs/superpowers/specs/2026-12-03-m-pi-magpie-embedding-design.md`

## Global Constraints

- **pi 是内核**：m-pi 不写 `models.json` / `settings.json` / `auth.json`；改造后对模型配置**只读**。
- **不新增运行时依赖**：反代只用 `node:http`；不引入 UI 组件库。
- **单一口令**：反代必须校验 m-pi 的 `m_pi_session` cookie（`verifySessionToken`），未登录返回 401。
- **magpie 只绑回环**：上游是 `http://127.0.0.1:3430`，反代是局域网唯一入口。
- **page key 只存在服务端**：不得出现在任何 HTTP 响应体、前端代码、日志或地址栏。
- **降级不静默**：magpie 未配置/不可达/反代绑定失败/TLS 部署，都要落成 `MagpieStatus.notice` 文案，且不影响 pi 与会话。
- **IDEA Dark**：新增与修改的前端样式沿用 `client/src/styles.css` 的 `--mpi-*` 变量。
- **手机可用**：390px 下无横向滚动，`← 返回会话` 始终可点。
- **pi 运行中不会重读 `models.json`**（实测）：验收口径是「新会话或重连后」看到新模型。
- 每个任务结束时 `npm test` 必须通过；提交信息用中文 `feat:`/`refactor:`/`docs:` 前缀。

## Review Focus

1. **未登录访问反代端口**：任何人 `curl http://<host>:8788/` 都必须拿到 401，绝不代理到 magpie（否则等于绕过 m-pi 口令管理密钥）。
2. **page key 泄漏**：搜索前端产物、响应体、日志，页面 key 一个字节都不能出现；反代自身也不返回它。
3. **magpie 离线/端口被占**：m-pi 必须照常启动、会话照常工作，只有设置页显示 `notice`。
4. **窄屏**：390px 宽下设置页无横向滚动，`← 返回会话` 可见可点。
5. **HTML 注入边界**：只对 `text/html` 注入；其他响应（JSON、CSS、图片、流）必须原样透传且 `content-length` 正确。

---

### Task 1: config 的 `magpie` 段与 `set-magpie` 命令

**Files:**
- Modify: `src/server/config.ts`
- Modify: `src/server/cli/index.ts`
- Modify: `package.json`（新增 `set-magpie` script）
- Test: `tests/config.test.ts`（追加用例）、`tests/config-magpie.test.ts`（新建，覆盖 CLI）

**Interfaces:**
- Produces:
  ```ts
  export interface MagpieConfig {
    pageUrl: string;          // 必填，http(s)，且 host 必须是回环或私网
    pageKey: string;          // 必填，>= 16 字符
    gatewayUrl?: string;      // 默认 "http://127.0.0.1:3425"
    proxyPort?: number;       // 默认 mainPort + 1
    publicOrigin?: string;    // 可选，scheme+host+port
  }
  // ConfigFile 增加：magpie?: MagpieConfig | null;
  export function validateMagpie(raw: unknown, mainPort: number): MagpieConfig | null;
  export function magpieProxyPort(config: ConfigFile): number | null;
  // cli
  export interface SetMagpieOptions {
    pageUrl: string; pageKey: string;
    configPath?: string; env?: NodeJS.ProcessEnv; stdout?: NodeJS.WritableStream;
  }
  export async function runSetMagpie(options: SetMagpieOptions): Promise<void>;
  ```
- 供后续任务使用：`config.magpie`（可能为 `undefined`/`null`）、`magpieProxyPort(config)`。

- [ ] **Step 1: 写失败测试**

在 `tests/config-magpie.test.ts` 里：

```ts
import { describe, expect, it } from "vitest";
import { validateMagpie, magpieProxyPort } from "../src/server/config.js";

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
```

CLI 用例（同一文件追加）：`runSetMagpie` 在空配置下写出 `magpie` 段、`pageKey` 落盘、口令与 cookieSecret 不被破坏。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/config-magpie.test.ts`
Expected: FAIL（`validateMagpie is not a function`）

- [ ] **Step 3: 实现**

`src/server/config.ts`：加 `MagpieConfig`、`ConfigFile.magpie?: MagpieConfig | null`、`validateMagpie(raw, mainPort)`（错误用现有 `invalid()` 抛 `ConfigError`，消息含字段名）、`magpieProxyPort(config)`；在 `loadConfig` 里调用 `validateMagpie(parsed.magpie, parsed.port)` 并写回。
`src/server/cli/index.ts`：加 `runSetMagpie`（读/建配置，写 `magpie` 段，保持其余字段，`saveConfig`）与 `main` 的 `set-magpie` 分支：`m-pi set-magpie --page-url <url> --page-key <key>`，缺参数打印用法并返回 1。
`package.json`：`"set-magpie": "tsx src/server/cli/index.ts set-magpie"`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/config-magpie.test.ts tests/config.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/config.ts src/server/cli/index.ts package.json tests/config-magpie.test.ts tests/config.test.ts
git commit -m "feat(config): 增加 magpie 配置段与 set-magpie 命令"
```

---

### Task 2: 主题样式生成

**Files:**
- Create: `src/server/magpie/theme.ts`
- Test: `tests/magpie-theme.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const THEME_PATH = "/__mpi/theme.css";
  /** magpie 的 CSS 变量 → m-pi 的 IDEA Dark 取值；返回完整 CSS 文本。 */
  export function magpieThemeCss(): string;
  ```

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it } from "vitest";
import { magpieThemeCss, THEME_PATH } from "../src/server/magpie/theme.js";

describe("magpieThemeCss", () => {
  const css = magpieThemeCss();
  it("覆盖 deep-dark 与浅色系统两套选择器", () => {
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain("@media (prefers-color-scheme: dark)");
  });
  it("把关键变量映射到 IDEA Dark 取值", () => {
    expect(css).toMatch(/--bg:\s*#1e1f22/);
    expect(css).toMatch(/--card:\s*#25262a/);
    expect(css).toMatch(/--line:\s*#393b40/);
    expect(css).toMatch(/--fg:\s*#dfe1e5/);
    expect(css).toMatch(/--accent:\s*#3574f0/);
  });
  it("不使用 !important，也不写选择器结构之外的规则", () => {
    expect(css).not.toContain("!important");
  });
  it("THEME_PATH 是反代上的本地路径", () => {
    expect(THEME_PATH).toBe("/__mpi/theme.css");
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/magpie-theme.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**

把 spike 里验证过的映射搬过来（`/opt/magpie_test/theme.css` 可作参考）：`--bg` `--card` `--card-2` `--pill` `--pill-hover` `--line` `--line-2` `--fg` `--fg-2` `--muted` `--faint` `--ctl-fg` `--accent` `--accent-soft` `--accent-fg` `--sel` `--green` `--red` `--amber` `--drift` 及四组 `-soft`、`--pop-bg`、`--shadow`、`--font`、`--code`，取值用 `client/src/styles.css` 的 `--mpi-*`。两套选择器（`[data-theme="dark"]` 与 `prefers-color-scheme: dark` 分支）内容相同。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/magpie-theme.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/magpie/theme.ts tests/magpie-theme.test.ts
git commit -m "feat(magpie): 生成映射到 IDEA Dark 的主题样式"
```

---

### Task 3: 反代

**Files:**
- Create: `src/server/magpie/proxy.ts`
- Test: `tests/magpie-proxy.test.ts`

**Interfaces:**
- Consumes: `THEME_PATH` / `magpieThemeCss()`（Task 2）、`verifySessionToken(secret, token, nowMs)` 与 `SESSION_COOKIE`（`src/server/auth.ts`）。
- Produces:
  ```ts
  export interface MagpieProxyOptions {
    pageUrl: string;       // http://127.0.0.1:3430
    pageKey: string;
    port: number;          // 0 表示随机端口（测试用）
    host?: string;         // 默认 "0.0.0.0"
    cookieSecret: string;
    now(): number;
  }
  export interface MagpieProxy { port: number; close(): Promise<void>; }
  export async function startMagpieProxy(options: MagpieProxyOptions): Promise<MagpieProxy>;
  /** 上游 page 端口推导出的 cookie 名，例如 magpie_web_3430。 */
  export function pageCookieName(pageUrl: string): string;
  ```

- [ ] **Step 1: 写失败测试**

`tests/magpie-proxy.test.ts`：起一个假上游（`node:http`，`/` 返回含 `</head>` 的 HTML、`/api/state` 返回 JSON 并回显收到的 `cookie`/`origin` 头、`/binary` 返回 `application/octet-stream`），再 `startMagpieProxy({ port: 0, ... })`。断言：

```ts
const token = createSessionToken("secret", Date.now());
// 1. 未登录 → 401，且不碰到上游（假上游记录 hit 计数）
// 2. 带 token → 200，HTML 里注入 THEME_PATH；有 __mpi/theme.css 路由返回 text/css
// 3. 上游收到的 cookie 含 `magpie_web_<port>=key`；浏览器自己带同名 cookie 时不覆盖（断言上游收到的是浏览器那一个）
// 4. 上游收到 origin/referer 被改写为 http://127.0.0.1:<upstreamPort>
// 5. POST 的 body 原样透传
// 6. 非 text/html 响应原样透传，content-length 不变
// 7. 上游关掉 → 502 且响应体含「magpie 未运行」
// 8. pageCookieName("http://127.0.0.1:3430") === "magpie_web_3430"
// 9. 任何响应体（HTML 注入后、401 页、502 页）都不包含 pageKey 字符串
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/magpie-proxy.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**

`node:http` 服务器：`preHandler` 等价物写成入口函数——先校验 cookie（`SESSION_COOKIE`），失败回 401 HTML 页（含 IDEA Dark 底色，`content-type: text/html`，文案「请先登录 m-pi」）；通过后处理 `THEME_PATH`；其余转发。转发要点：去掉 hop-by-hop 与 `accept-encoding`；`host` 改为上游 host:port；`origin`/`referer` 改写为 `http://<upstream host:port>`（URL 尾斜杠保留）；补 `cookie`（缺失该名时用 `pageCookieName` + `pageKey`）。响应：`text/html` 缓冲注入 `<link rel="stylesheet" href="/__mpi/theme.css">` 到 `</head>` 前并重算 `content-length`；其他流式透传。上游 `error` → 502 HTML 页，文案含「magpie 未运行」与 `magpie serve --web`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/magpie-proxy.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/magpie/proxy.ts tests/magpie-proxy.test.ts
git commit -m "feat(magpie): 增加带会话认证的透明反代"
```

---

### Task 4: `models.json` 只读读取、状态探测、`GET /api/magpie` 与 app 接线

**Files:**
- Create: `src/server/pi-config.ts`
- Create: `src/shared/magpie.ts`
- Create: `src/server/magpie/status.ts`
- Create: `src/server/routes/magpie.ts`
- Modify: `src/server/app.ts`（注册路由、CSP 动态 `frame-src`、AppDeps 增加 `magpieRuntime`）
- Modify: `src/server/start.ts`（启动反代、失败降级）
- Test: `tests/pi-config.test.ts`、`tests/magpie-status.test.ts`、`tests/app-csp.test.ts`

**Interfaces:**
- Consumes: `MagpieConfig` / `magpieProxyPort`（Task 1）、`startMagpieProxy`（Task 3）。
- Produces:
  ```ts
  // src/server/pi-config.ts（只读，缺失/非法一律返回空值，从不抛错）
  export function piModelsPath(agentDir: string): string;                      // join(agentDir, "models.json")
  export function readPiProviderNames(agentDir: string): Map<string, string>;  // id → name
  export function countForeignProviders(agentDir: string): number;             // 除 "magpie" 外的 provider 数

  // src/shared/magpie.ts
  export interface MagpieStatus {
    configured: boolean;
    pageReachable: boolean;
    gatewayReachable: boolean;
    version?: string;
    proxyListening: boolean;
    /** models.json 里除 magpie 以外、旧版 m-pi 写进去的供应商数量。 */
    foreignProviders: number;
    embedUrl?: string;
    notice?: string;
  }
  // src/server/magpie/status.ts
  export interface MagpieRuntime { proxyPort: number | null }   // 可读写，start.ts 在反代起来后写入
  export interface ProbeResult { pageReachable: boolean; gatewayReachable: boolean; version?: string }
  export function probeMagpie(cfg: MagpieConfig, fetchImpl?: typeof fetch): Promise<ProbeResult>;
  export function buildMagpieStatus(input: {
    config: ConfigFile; runtime: MagpieRuntime; probe: ProbeResult | null;
    requestHost: string;                                   // 形如 "192.168.9.101:8787"
    foreignProviders: number;
  }): MagpieStatus;
  // src/server/routes/magpie.ts
  export function registerMagpieRoutes(app: FastifyInstance, deps: AppDeps): void; // GET /api/magpie
  ```

- [ ] **Step 1: 写失败测试**

`tests/pi-config.test.ts`：临时目录写三种 `models.json`（正常含 `name`、缺 `name`、非法 JSON），断言 `readPiProviderNames` 的映射与 `countForeignProviders`（`magpie` 不计入）；文件不存在时返回空 Map / 0。

`tests/magpie-status.test.ts`：`buildMagpieStatus` 的六个分支——未配置（`configured:false`，`notice` 含「未配置」）；上游不可达（`notice` 含「magpie 未运行」）；`secureCookie:true`（`notice` 含「HTTPS」，无 `embedUrl`）；`publicOrigin` 的 host 与 `requestHost` 的 host 不同（`notice` 含「同一主机」，无 `embedUrl`）；正常（`embedUrl === "http://<host>:<proxyPort>/?theme=dark"`）；反代未监听（`proxyListening:false` + `notice`）。`probeMagpie` 用注入的假 `fetchImpl` 断言：页面 `GET` 命中、网关 `/api/hello` 的 `{name:"magpie",version}` 被解析、超时/拒绝落到 `false` 且不抛错。

`tests/app-csp.test.ts`：用 `buildApp`（注入假的 `magpieRuntime.proxyPort = 8788` 与 `config.magpie`）+ `app.inject({method:"GET", url:"/", headers:{host:"192.168.9.101:8787"}})`，断言 `content-security-policy` 含 `frame-src http://192.168.9.101:8788` 且不含 `http:*`；未配置 magpie 时响应头不含 `frame-src`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/pi-config.test.ts tests/magpie-status.test.ts tests/app-csp.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`pi-config.ts`：`readFileSync` + `JSON.parse`，`providers` 里每项是对象则取 `name`（非空字符串）否则用 id。
`status.ts` 按上面的签名实现（探测超时 2s 用 `AbortSignal.timeout`，两个探测并行，任何异常只落字段；`embedUrl` 用 `publicOrigin` 或 `http://<requestHost 的 hostname>:<proxyPort>`，末尾带 `/?theme=dark`）。
`routes/magpie.ts`：`GET /api/magpie` 组装 `probeMagpie` + `countForeignProviders`。
`app.ts`：`AppDeps` 加 `magpieRuntime?: MagpieRuntime`；`onSend` 里当 `content-type` 是 `text/html` 且 `deps.config.magpie` 且 `runtime.proxyPort !== null` 时，把 CSP 的 `frame-src` 拼成 `http://<hostname>:<proxyPort>`（hostname 取 `request.headers.host` 去端口，`publicOrigin` 存在时两者都允许）。
`start.ts`：`const magpieRuntime: MagpieRuntime = { proxyPort: null }` 传给 `buildApp`；`app.listen` 成功后，若 `config.magpie` 则 `try { magpieRuntime.proxyPort = (await startMagpieProxy(...)).port } catch (e) { console.warn(...) }`；`close()` 里一并关闭反代。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/pi-config.test.ts tests/magpie-status.test.ts tests/app-csp.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/pi-config.ts src/shared/magpie.ts src/server/magpie/status.ts src/server/routes/magpie.ts src/server/app.ts src/server/start.ts tests/pi-config.test.ts tests/magpie-status.test.ts tests/app-csp.test.ts
git commit -m "feat(magpie): 增加只读配置读取、状态接口与反代接线"
```

---

### Task 5: `model-state` 的 provider 名字改为只读读取

**Files:**
- Modify: `src/server/routes/sessions.ts`（去掉 `providerService`）
- Modify: `src/server/app.ts`（不再给 sessions 传 provider）
- Test: `tests/ws-model-state.test.ts`（在 Task 7 之前仍需通过，去掉对 providers 模块的引用）

**Interfaces:**
- Consumes: `readPiProviderNames(agentDir)`（Task 4）。

- [ ] **Step 1: 写失败测试**

`tests/ws-model-state.test.ts` 里 provider 名字的断言改为：`models.json` 中 `providers.x.name` 出现在 `GET /api/sessions/:id/model-state` 的 `providers[].name`，且 `managed` 恒为 `false`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/ws-model-state.test.ts`
Expected: FAIL（当前仍从 providerService 取名）

- [ ] **Step 3: 实现**

`routes/sessions.ts`：`const names = readPiProviderNames(deps.config.piAgentDir);`，`managed` 一律 `false`；`app.ts` 不再向 sessions 传 `providerService`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/ws-model-state.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/routes/sessions.ts src/server/app.ts tests/ws-model-state.test.ts
git commit -m "refactor(sessions): provider 显示名改为只读读取 models.json"
```

---

### Task 6: 前端设置页

**Files:**
- Create: `client/src/components/settings/MagpieSettings.tsx`
- Modify: `client/src/components/settings/SettingsShell.tsx`
- Modify: `client/src/lib/api.ts`（新增 `fetchMagpieStatus`，本任务不删旧函数）
- Test: `tests/client/settings-magpie.test.tsx`

**Interfaces:**
- Consumes: `MagpieStatus`（Task 4）、`GET /api/magpie`。
- Produces: `fetchMagpieStatus(): Promise<MagpieStatus>`（`client/src/lib/api.ts`）。

- [ ] **Step 1: 写失败测试（RTL）**

`tests/client/settings-magpie.test.tsx`（复用 `tests/client/settings-mobile.test.tsx` 的 `matchMedia` 注入写法）：

```ts
// 未配置：不渲染 iframe，出现「magpie 尚未配置」与配置示例中的 "magpie serve --web"
// 正常：iframe 的 src 等于 status.embedUrl；OAuth 提示文案含「Callback URL」
// foreignProviders > 0：出现「原有 N 个供应商仍在 models.json 里」的说明，N 等于该字段
// notice（HTTPS）：不渲染 iframe，显示该 notice，且有「在新标签页打开」链接
// 窄屏（matchMedia 命中）：出现 role=button 的「← 返回会话」且 onBack 被调用
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/client/settings-magpie.test.tsx`
Expected: FAIL

- [ ] **Step 3: 实现**

`MagpieSettings` 组件：`useEffect` 里 `fetchMagpieStatus()`（失败按不可达渲染，文案含「magpie 未运行」），渲染头部（标题 + `magpie <version>` + 在线/离线点 + 「在新标签页打开 ↗」，手机只剩图标按钮 `aria-label="在新标签页打开"`）、OAuth 常驻提示条、`notice` 条、以及 `embedUrl` 存在时的 iframe（`title="magpie 供应商与模型"`，`className="min-h-0 w-full flex-1 border-0"`，不设 `sandbox`）。全部颜色用 `var(--mpi-*)`。
`SettingsShell`：桌面侧栏 Tab 文案改为「模型与供应商」；窄屏头部保持 `← 返回会话` + 「设置」；`main` 内渲染 `MagpieSettings narrow={narrow}`，高度 `h-[var(--mpi-app-height,100dvh)]` 不变。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/client/settings-magpie.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add client/src/components/settings/MagpieSettings.tsx client/src/components/settings/SettingsShell.tsx client/src/lib/api.ts tests/client/settings-magpie.test.tsx
git commit -m "feat(client): 设置页嵌入 magpie 配置页"
```

---

### Task 7: 删除 m-pi 自己的供应商实现

**Files:**
- Delete: `src/server/providers/`（11 个文件）、`src/server/routes/providers.ts`、`src/shared/providers.ts`
- Delete: `client/src/components/settings/{AddProviderFlow,AdvancedJson,BackupList,BuiltinProviderDetail,BuiltinProviders,ModelCandidates,ModelRow,ProviderDetail,ProviderForm,ProviderList,SourceBadge,TakeoverDialog}.tsx`、`client/src/components/settings/slug.ts`
- Delete: `tests/providers-*.test.ts`（12 个）、`tests/client/{provider-form,settings-builtin,settings-mobile}.test.tsx`、`e2e/providers.spec.ts`
- Modify: `src/server/app.ts`（去掉 `createProviderService`/`registerProviderRoutes`/`loadPiCatalog`/`createModelProbe` 引用）、`client/src/lib/api.ts`（删掉所有 `/api/providers` 函数与 `@shared/providers` 导入）、`e2e/server.ts`（去掉 providerService 与假供应商上游）、`tests/helpers/app.ts`（去掉 providerService）
- Test: `npm test` 全绿即验证

**Interfaces:**
- Consumes: Task 4/5/6 已移除全部使用者；本任务之后仓库里不再有 `src/server/providers/`。

- [ ] **Step 1: 删除文件并清理引用**

按上面的清单 `git rm`。删除后逐条处理编译错误：
- `app.ts` 去掉 `providers` 相关 import；`AppDeps` 去掉 `providerService`；`registerProviderRoutes` 调用删除。
- `client/src/lib/api.ts`：删掉 `fetchProviders`/`fetchBuiltinDetail`/`fetchProvider`/`takeoverProviders`/`createProvider`/`updateProvider`/`deleteProvider`/`overwriteProviders`/`restoreProviderBackup`/`fetchBackups`/`testProviderModel` 等与 `@shared/providers.js` 相关的导出。
- `client/src/components/ModelPicker.tsx` 与 `model-picker/` 保持不动（`ModelProviderInfo` 在 `@shared/session.js`，与本任务无关）。

- [ ] **Step 2: 运行测试确认编译与测试通过**

Run: `npm test`
Expected: PASS（无 provider 相关用例残留；若 `tests/ws-model-state.test.ts` 引用已删模块，改为只断言共享类型）

- [ ] **Step 3: 运行类型检查**

Run: `npx tsc -p tsconfig.json --noEmit && npx tsc -p tsconfig.client.json --noEmit`
Expected: 无错误

- [ ] **Step 4: 提交**

```bash
git add -A
git commit -m "refactor(providers): 删除 m-pi 自己的供应商管理实现"
```

---

### Task 8: e2e、文档与真机验收清单

**Files:**
- Create: `e2e/magpie.spec.ts`
- Create: `e2e/helpers/fake-magpie.ts`
- Modify: `e2e/server.ts`（起假 magpie + 反代；配置 `magpie` 段）
- Modify: `AGENTS.md`、`docs/deploy.md`、`docs/acceptance.md`
- Modify: `docs/superpowers/specs/2026-12-02-m-pi-provider-settings-v2-design.md`（顶部加废弃说明）

**Interfaces:**
- Consumes: 全部前面任务的产物。
- Produces: 无新代码接口。

- [ ] **Step 1: 写 e2e**

`e2e/helpers/fake-magpie.ts`：起 `node:http` 服务，`/` 返回含 `</head>` 的 HTML（正文含「fake magpie providers」），`/api/state` 返回 JSON 并校验收到的 `cookie` 含 `magpie_web_<port>=<key>`、否则 403，记录 `hits`。
`e2e/magpie.spec.ts`：
1. 登录 → 设置 → iframe 内出现「fake magpie providers」；网络请求无 4xx。
2. 直接 `request.get(proxyUrl)` 不带 cookie → 401。
3. 停掉假 magpie → 设置页出现「magpie 未运行」，且新建会话仍可用。
4. 390px 视口：`← 返回会话` 可点、`document.scrollingElement.scrollWidth <= clientWidth`。
5. 响应头含 `frame-src http://127.0.0.1:<proxyPort>`。

- [ ] **Step 2: 运行 e2e**

Run: `npm run test:e2e -- magpie`
Expected: 5 条 PASS

- [ ] **Step 3: 文档**

`AGENTS.md`：目录表把 `src/server/providers/` 换成 `src/server/magpie/`；「当前状态」加一段说明供应商与模型由 magpie 管理、m-pi 只读；命令一节加 `npm run set-magpie`。
`docs/deploy.md`：加 magpie 的 systemd 样例（`magpie serve --web=127.0.0.1:3430`、`Environment=MAGPIE_WEB_KEY=…`）、`m-pi set-magpie` 步骤、SSH 隧道要两条 `-L`（`18787:127.0.0.1:8787` 与 `18788:127.0.0.1:8788`）、安全说明（能登录 m-pi 的人能改 magpie 的密钥）、升级前备份 `models.json`。
`docs/acceptance.md`：把供应商相关条目换成设计文档 §9.4 的五条。
`2026-12-02-m-pi-provider-settings-v2-design.md` 顶部加：`> 已废弃（2026-12-03）：供应商与模型改由 magpie 管理，见 2026-12-03-m-pi-magpie-embedding-design.md。`

- [ ] **Step 4: 全量测试**

Run: `npm test && npm run build`
Expected: 全绿；`npm run build` 产物 `dist/client` 生成

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "test(e2e): 覆盖 magpie 嵌入、反代认证与离线降级，并更新文档"
```
