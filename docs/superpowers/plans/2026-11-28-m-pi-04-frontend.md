# m-pi V1 Web 前端实现计划（04）

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 React 19 做出 V1 的浏览器界面：登录、项目/会话侧栏、原生聊天、输入区、命令面板、模型选择、扩展弹窗、未读/通知与断线重连，并接上已有的 HTTP + WebSocket 服务端。

**Architecture:** Vite 构建的 React 单页应用，Zustand 存视图状态；`SessionSocket` 负责 `/ws` 的连接、重连和订阅；聊天只渲染服务端快照和视图事件，不在浏览器重放 pi 协议。生产构建输出到 `dist/client`，由 Fastify 托管；开发时 Vite 代理 `/api` 与 `/ws` 到 Node 服务。

**Tech Stack:** React 19、TypeScript、Vite、Tailwind CSS、Zustand、react-markdown + remark-gfm、Shiki、`diff`、`@tanstack/react-virtual`、Vitest + Testing Library、Playwright。

**Spec:** `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（第 4.1–4.7、5.2、5.10、5.12）

## 本计划已定下的决定

1. **不引入路由库**：单页应用用 `auth` 与 `selectedSessionId` 两个状态切换登录页/主界面/空态，避免为 V1 增加依赖。
2. **聊天消息只消费服务端快照**：`snapshot` 与 `event.event.snapshot` 直接替换本地 `snapshot`；前端不重新归约 pi 事件。
3. **命令表常量移到 `src/shared/commands.ts`**：`APP_COMMANDS`、`TUI_ONLY_COMMANDS`、`isTuiOnly` 前后端共用；`src/server/ws/app-commands.ts` 继续导出这些名字以保持兼容，`mergeCommands` 留在服务端。
4. **模型/思考级别通过 HTTP 读取**：新增 `GET /api/sessions/:id/model-state`，返回模型列表、当前模型、思考级别列表与当前级别；设置仍走 WS 的 `setModel`/`setThinkingLevel`。避免为只读数据扩展 WS 协议。
5. **扩展弹窗回答格式**：confirm 回 `{ confirmed: boolean }`，select 回 `{ value: string }`，input 回 `{ value: string }`，editor 回 `{ value: string }`，取消回 `null`；计划 05 的真实 pi 冒烟确认最终契约，若不符只改 `ExtensionModals` 的映射。
6. **状态与持久化**：选中会话、侧栏宽度、折叠项目、每个会话草稿、最近命令都存 localStorage；未读、标题、运行状态以服务端为准。
7. **长对话阈值 200 条**：超过 200 条 entry 使用 `@tanstack/react-virtual`，否则普通渲染。
8. **通知只在安全上下文尝试**：`window.isSecureContext` 为真且 `Notification` 存在时才申请权限；否则只用左栏和页面标题。

## Global Constraints

- 单用户、单口令；Cookie 登录；以 VPN 为访问边界，不内置 TLS。
- 会话状态只有三种：运行中、已完成（未读）、已完成（已读）；未读 = `lastCompletedAt > lastReadAt`。
- 页面不可见（切换标签、最小化）期间完成，即使会话正被选中，也算未读。
- 页面重新可见且会话仍选中时，延迟约 1 秒标记已读；页面标题有未读时显示 `(N) m-pi`。
- 浏览器通知只在安全上下文（HTTPS 或 localhost）下尝试；不可用或被拒绝时不报错。
- V1 只接受一个活动 WebSocket 连接；旧页面收到 `taken-over` 后显示提示且不再自动重连。
- 活动会话只由服务端 RPC 子进程拥有；前端不直接读写 pi 会话文件。
- Markdown 禁用原始 HTML；外部链接只允许 http/https，新标签打开并带 `rel="noopener noreferrer"`。
- 前端 CSP 由服务端下发：只允许同源脚本/样式/连接，禁止内联脚本和远程资源；不要引入外部字体或 CDN。
- 输入：Enter 发送，Shift+Enter 换行；中文输入法组合期间 Enter 不发送、不触发命令面板。
- 命令面板：输入框开头（允许前导空白）输入 `/` 触发；按“应用 / 扩展 / 模板 / 技能”分组；支持模糊匹配、最近使用、↑↓/Tab/Enter 与鼠标。
- 运行中发送按钮变为“停止”，输入框保留内容但不可发送；V1 不做排队/steer。
- 滚动默认贴底；用户向上滚动时停止自动滚动并显示“回到底部”；发送新消息后恢复贴底。
- 超过 200 条 entry 启用虚拟滚动。
- 文档、界面文案中文；代码标识符英文；Node ≥ 22.19。

## Review Focus

1. **中文输入法组合**：组合期间按 Enter 不能发送消息，也不能打开/选择命令面板。测试见 Task 6、Task 7。
2. **Markdown/链接 XSS**：原始 HTML 不渲染，`javascript:`、`data:` 链接被拒绝，只有 http/https 可点。测试见 Task 5。
3. **未读与可见性**：页面隐藏时完成的会话保持未读，重新可见且选中约 1 秒后才标记已读；标题计数正确。测试见 Task 9。
4. **接管与重连**：`taken-over` 后停止重连并显示提示；普通断线自动重连并重新订阅，收到快照后不重复请求。测试见 Task 4、Task 9。
5. **长对话滚动**：超过 200 条启用虚拟滚动；用户上滚后不自动跳底，发送后恢复贴底。测试见 Task 6。

---

### Task 1: 前端脚手架、构建管线与共享命令常量

**Files:**
- Create: `client/index.html`、`client/src/main.tsx`、`client/src/App.tsx`、`client/src/styles.css`
- Create: `vite.config.ts`、`tsconfig.client.json`、`tests/setup-client.ts`
- Create: `src/shared/commands.ts`
- Modify: `package.json`、`vitest.config.ts`、`src/server/start.ts`、`src/server/ws/app-commands.ts`
- Test: `tests/static-root.test.ts`、`tests/commands-shared.test.ts`

**Interfaces:**
- Consumes: 现有 `src/shared/session.ts`、`src/shared/ws.ts`。
- Produces:

```ts
// src/shared/commands.ts
export const APP_COMMANDS: CommandInfo[];
export const TUI_ONLY_COMMANDS: readonly string[];
export function isTuiOnly(name: string): boolean;

// src/server/start.ts
export function resolveStaticRoot(distClient: string, fallback: string): string;

// package.json scripts
// dev / dev:server / dev:client / build / build:server / build:client / test / test:e2e
```

- [ ] **Step 1: 安装依赖并搭脚手架**

```bash
npm i react react-dom zustand react-markdown remark-gfm shiki diff @tanstack/react-virtual
npm i -D vite @vitejs/plugin-react tailwindcss @tailwindcss/vite jsdom \
  @testing-library/react @testing-library/user-event @testing-library/jest-dom \
  @playwright/test concurrently @types/react @types/react-dom
```

`client/index.html`：

```html
<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>m-pi</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>
```

`client/src/main.tsx` 只负责 `createRoot(document.getElementById("root")!).render(<App />)` 并引入 `./styles.css`；`App.tsx` 暂时渲染 `<main>m-pi</main>`；`styles.css` 引入 Tailwind：

```css
@import "tailwindcss";
```

`vite.config.ts`：`root: "client"`，`plugins: [react(), tailwindcss()]`，`build.outDir: "../dist/client"`、`emptyOutDir: true`，`resolve.alias: { "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)), "@client": fileURLToPath(new URL("./client/src", import.meta.url)) }`，`server.proxy: { "/api": "http://127.0.0.1:8787", "/ws": { target: "ws://127.0.0.1:8787", ws: true } }`。

`tsconfig.client.json`：`jsx: "react-jsx"`、`lib: ["ES2023","DOM","DOM.Iterable"]`、`moduleResolution: "Bundler"`、`noEmit: true`、`strict: true`、`paths: { "@shared/*": ["./src/shared/*"], "@client/*": ["./client/src/*"] }`；`include: ["client/**/*.ts","client/**/*.tsx"]`。

`package.json` scripts 改为：

```json
{
  "dev:server": "tsx src/server/index.ts",
  "dev:client": "vite",
  "dev": "concurrently -k \"npm:dev:server\" \"npm:dev:client\"",
  "build:server": "tsc -p tsconfig.json && chmod +x dist/server/cli/index.js",
  "build:client": "tsc -p tsconfig.client.json && vite build",
  "build": "npm run build:server && npm run build:client",
  "test": "vitest run",
  "test:e2e": "playwright test"
}
```

- [ ] **Step 2: 写失败的测试**

`tests/static-root.test.ts`：

```ts
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveStaticRoot } from "../src/server/start.js";

it("优先使用 dist/client，不存在时回落到 public", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-root-"));
  const dist = join(dir, "dist-client");
  const fallback = join(dir, "public");
  mkdirSync(fallback);
  expect(resolveStaticRoot(dist, fallback)).toBe(fallback);
  mkdirSync(dist);
  expect(resolveStaticRoot(dist, fallback)).toBe(dist);
});
```

`tests/commands-shared.test.ts`：

```ts
import { expect, it } from "vitest";
import { APP_COMMANDS, isTuiOnly, TUI_ONLY_COMMANDS } from "../src/shared/commands.js";
import { APP_COMMANDS as SERVER_APP_COMMANDS } from "../src/server/ws/app-commands.js";

it("前端与服务器共用同一份应用命令和 TUI 命令表", () => {
  expect(SERVER_APP_COMMANDS).toEqual(APP_COMMANDS);
  expect(TUI_ONLY_COMMANDS).toContain("/settings");
  expect(isTuiOnly("/settings")).toBe(true);
});
```

- [ ] **Step 3: 运行测试，确认失败**

Run: `npm test -- tests/static-root.test.ts tests/commands-shared.test.ts`
Expected: FAIL（`resolveStaticRoot` 和 `src/shared/commands.js` 不存在）。

- [ ] **Step 4: 实现脚手架与共享常量**

- `src/shared/commands.ts` 从 `src/server/ws/app-commands.ts` 迁移 `APP_COMMANDS`、`TUI_ONLY_COMMANDS`、`isTuiOnly`；服务器文件改为从 shared 导入并继续导出这些名字，`mergeCommands`/`applyDisabledReasons` 留在服务器。
- `start.ts` 导出 `resolveStaticRoot(distClient, fallback)`：`existsSync(distClient)` 为真返回 distClient，否则返回 fallback；`startServer` 用 `fileURLToPath(new URL("../../dist/client", import.meta.url))` 与 `.../public` 调用它。
- `vitest.config.ts`：`include: ["tests/**/*.test.{ts,tsx}"]`，`setupFiles: ["tests/setup-client.ts"]`，`resolve.alias` 加 `@shared`/`@client`。
- `tests/setup-client.ts`：引入 `@testing-library/jest-dom/vitest`，`afterEach(cleanup)`。

- [ ] **Step 5: 运行测试与构建，确认通过**

Run: `npm test -- tests/static-root.test.ts tests/commands-shared.test.ts && npm run build`
Expected: PASS，`dist/client/index.html` 存在。

- [ ] **Step 6: 提交**

```bash
git add package.json package-lock.json vite.config.ts tsconfig.client.json vitest.config.ts client src/shared/commands.ts src/server/ws/app-commands.ts src/server/start.ts tests/setup-client.ts tests/static-root.test.ts tests/commands-shared.test.ts
git commit -m "chore: add React/Vite client scaffold and shared command table"
```

---

### Task 2: HTTP 客户端、认证状态与登录页

**Files:**
- Create: `client/src/lib/api.ts`、`client/src/store/auth.ts`、`client/src/components/LoginPage.tsx`
- Modify: `client/src/App.tsx`
- Test: `tests/client/login.test.tsx`、`tests/client/api.test.ts`

**Interfaces:**
- Consumes: 现有 HTTP API（`/api/login`、`/api/logout`、`/api/me`）。
- Produces:

```ts
export class ApiError extends Error { readonly status: number; readonly code: string }
export async function api<T>(method: string, path: string, body?: unknown): Promise<T>;
export function login(password: string): Promise<void>;
export function logout(): Promise<void>;
export function me(): Promise<{ authenticated: true }>;

export type AuthStatus = "loading" | "authenticated" | "anonymous";
export function useAuthStore(): { status: AuthStatus };
export async function bootstrapAuth(): Promise<void>;
export async function signIn(password: string): Promise<void>;
export async function signOut(): Promise<void>;

export interface LoginPageProps {
  onSubmit(password: string): Promise<void>;
  onSuccess(): void;
}
```

- [ ] **Step 1: 写失败的测试**

`tests/client/api.test.ts`：

```ts
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError, login } from "../../client/src/lib/api.js";

afterEach(() => vi.restoreAllMocks());

it("POST 带 JSON 与 same-origin Cookie，并解析错误", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: { code: "invalid-credentials", message: "口令错误" } }), { status: 401, headers: { "content-type": "application/json" } }));
  await expect(login("bad")).rejects.toMatchObject({ status: 401, code: "invalid-credentials" });
  expect(fetchMock).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST", credentials: "same-origin" }));
});

it("成功响应返回 JSON", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
  await expect(api<{ ok: boolean }>("GET", "/api/me")).resolves.toEqual({ ok: true });
});
```

`tests/client/login.test.tsx`（文件首行 `// @vitest-environment jsdom`）：

```tsx
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { LoginPage } from "../../client/src/components/LoginPage.js";

it("口令错误显示中文提示，成功后回调", async () => {
  const onLogin = vi.fn();
  const submit = vi.fn().mockRejectedValueOnce(new Error("口令错误")).mockResolvedValueOnce(undefined);
  render(<LoginPage onSubmit={submit} onSuccess={onLogin} />);
  await userEvent.type(screen.getByLabelText("口令"), "bad");
  await userEvent.click(screen.getByRole("button", { name: "登录" }));
  expect(await screen.findByText("口令错误")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "登录" }));
  expect(onLogin).toHaveBeenCalled();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/api.test.ts tests/client/login.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 API 与认证**

- `api()` 用 `fetch`，`credentials: "same-origin"`，非 2xx 解析 `{ error: { code, message } }` 并抛 `ApiError`；204 返回 `undefined`。
- `bootstrapAuth()` 调 `me()`：200 → authenticated，401 → anonymous，网络错误 → anonymous 并保留可重试状态（控制台警告）。
- `LoginPage`：口令输入、登录按钮、禁用提交中、显示 `ApiError.message`；成功后由 App 切到主界面。
- `App.tsx`：`useEffect` 调 `bootstrapAuth`；loading 显示骨架，anonymous 显示 `LoginPage`，authenticated 显示占位主界面。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/api.test.ts tests/client/login.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/api.ts client/src/store/auth.ts client/src/components/LoginPage.tsx client/src/App.tsx tests/client/api.test.ts tests/client/login.test.tsx
git commit -m "feat: add authenticated API client and login page"
```

---

### Task 3: 项目/会话状态、侧栏与项目对话框

**Files:**
- Create: `client/src/store/app.ts`、`client/src/components/AppShell.tsx`、`Sidebar.tsx`、`ProjectGroup.tsx`、`SessionRow.tsx`、`ProjectDialog.tsx`、`DirectoryPicker.tsx`
- Modify: `client/src/App.tsx`
- Test: `tests/client/sidebar.test.tsx`、`tests/client/project-dialog.test.tsx`

**Interfaces:**
- Consumes: `api`、`Project`、`SessionSummary`、`SessionStatus`、`isUnread`。
- Produces:

```ts
export interface AppStore {
  projects: Project[]; sessions: SessionSummary[];
  selectedSessionId: string | null; selectedProjectPath: string | null;
  loadLists(): Promise<void>;
  selectSession(id: string): void;
  createProject(input: { path: string; trustProject: boolean }): Promise<Project>;
  updateProject(path: string, patch: { name?: string; trustProject?: boolean }): Promise<Project>;
  removeProject(path: string): Promise<void>;
  createSession(projectPath: string): Promise<SessionSummary>;
  renameSession(id: string, title: string): Promise<void>;
  removeSession(id: string): Promise<void>;
}
export function useAppStore(): AppStore;
export function AppShell(): JSX.Element;
```

- [ ] **Step 1: 写失败的测试**

`tests/client/sidebar.test.tsx`（jsdom）：

```tsx
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Sidebar } from "../../client/src/components/Sidebar.js";

const projects = [{ path: "/p/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" }];
const sessions = [
  { id: "s1", sessionFile: "/s.jsonl", projectPath: "/p/a", title: "未读任务", createdAt: "", lastActivityAt: "2026-01-02T00:00:00.000Z", lastCompletedAt: "2026-01-02T00:00:00.000Z", lastReadAt: null, running: false, lastError: null, titleSyncPending: false },
  { id: "s2", sessionFile: "/t.jsonl", projectPath: "/p/a", title: "已读任务", createdAt: "", lastActivityAt: "2026-01-01T00:00:00.000Z", lastCompletedAt: "2026-01-01T00:00:00.000Z", lastReadAt: "2026-01-02T00:00:00.000Z", running: false, lastError: null, titleSyncPending: false },
];

it("按项目分组、未读加粗、显示项目未读数，点击选中会话", async () => {
  const onSelect = vi.fn();
  render(<Sidebar projects={projects} sessions={sessions} selectedId={null} collapsed={new Set()} onSelect={onSelect} onToggleProject={() => {}} onAddProject={() => {}} onNewSession={() => {}} />);
  expect(screen.getByText("a")).toBeInTheDocument();
  expect(screen.getByText("未读任务").className).toContain("font-semibold");
  expect(screen.getByLabelText("1 个未读")).toBeInTheDocument();
  await userEvent.click(screen.getByText("未读任务"));
  expect(onSelect).toHaveBeenCalledWith("s1");
});
```

`tests/client/project-dialog.test.tsx`：输入绝对路径、勾选信任、提交后断言 `onSubmit({ path, trustProject: true })`；目录浏览器列出子目录并可逐级选择（mock `GET /api/fs/list`）。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/sidebar.test.tsx tests/client/project-dialog.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现列表状态与侧栏**

- `useAppStore` 用 Zustand；`loadLists` 并行拉 projects/sessions；创建/改名/删除后刷新并保持选中；`selectSession` 写 localStorage。
- `Sidebar`：项目组标题（名称、未读数、`＋`）、组内会话按服务端顺序；状态点颜色 `running` 蓝、`completed-unread` 黄、`completed-read` 灰；未读标题 `font-semibold`；折叠状态来自 `Set<string>`；底部“＋ 添加项目…”。
- `ProjectGroup` 标题 `title` 显示完整路径；右键菜单提供“项目设置”（重命名、调整信任）与“移除项目”（确认后调 `removeProject`）。
- `SessionRow` 右键菜单：重命名、关闭进程、从列表移除（后两项调用传入的 handler，Task 8/9 接 WS）。
- `ProjectDialog`：路径输入 + `DirectoryPicker`（调 `/api/fs/list`，面包屑/上一级/子目录点击），信任开关默认关闭，说明 AGENTS.md 等上下文文件无论如何都会加载；确认时校验目录存在、可读、可写（服务端错误直接展示）。
- `AppShell` 左右两栏，左栏宽度由 `useSidebarWidth`（Task 10）提供；本任务先用固定 280px。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/sidebar.test.tsx tests/client/project-dialog.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/store/app.ts client/src/components/AppShell.tsx client/src/components/Sidebar.tsx client/src/components/ProjectGroup.tsx client/src/components/SessionRow.tsx client/src/components/ProjectDialog.tsx client/src/components/DirectoryPicker.tsx client/src/App.tsx tests/client/sidebar.test.tsx tests/client/project-dialog.test.tsx
git commit -m "feat: add project and session sidebar"
```

---

### Task 4: WebSocket 客户端、重连与快照状态

**Files:**
- Create: `client/src/lib/socket.ts`、`client/src/store/session.ts`
- Modify: `client/src/store/app.ts`、`client/src/components/AppShell.tsx`
- Test: `tests/client/socket.test.ts`、`tests/client/session-store.test.ts`

**Interfaces:**
- Consumes: `ClientMessage`、`ServerMessage`、`SessionSnapshot`。
- Produces:

```ts
export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "taken-over" | "closed";
export interface SocketHandlers { onMessage(msg: ServerMessage): void; onStatus(status: ConnectionStatus): void }
export interface SessionSocket { connect(): void; close(): void; send(msg: ClientMessage): void; subscribe(sessionId: string): void; unsubscribe(): void }
export function createSessionSocket(handlers: SocketHandlers, options?: { url?: string; createWebSocket?: (url: string) => WebSocket }): SessionSocket;

export interface SessionStore {
  snapshot: SessionSnapshot | null; connection: ConnectionStatus;
  handleMessage(msg: ServerMessage): void;
  subscribe(sessionId: string): void;
  sendMessage(text: string): void;
  abort(): void;
  reconnect(): void;
}
```

- [ ] **Step 1: 写失败的测试**

`tests/client/socket.test.ts`：用假的 `WebSocket` 类（可手动 `emit` open/message/close）注入 `createWebSocket`，断言：

- `connect()` 打开后状态 `open`；
- 异常关闭后按 500ms→1000ms 退避重连，`connect` 次数增加；
- 收到 `{type:"error",code:"taken-over"}` 后状态 `taken-over` 且不再重连；
- `subscribe("s1")` 发送 `{type:"subscribe",sessionId:"s1"}`，重连成功后自动重发订阅。

`tests/client/session-store.test.ts`：

- `snapshot` 消息替换本地快照；
- `event.seq <= snapshot.seq` 的重复帧被忽略，大 seq 帧替换；
- `sessionUpdate` 更新对应 `sessions` 行状态、标题、未读时间；
- `sessionsChanged` 触发 `loadLists()`（用 spy）。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/socket.test.ts tests/client/session-store.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 WebSocket 与状态**

- `createSessionSocket`：`new WebSocket(url ?? "/ws")`，`binaryType = "arraybuffer"`；解析 JSON，非 JSON 忽略；关闭时非 `taken-over` 用 `min(500*2^n, 5000)` 重连；`taken-over` 停止；重连 `open` 后若存在订阅自动 `subscribe`。
- `SessionStore.handleMessage`：`snapshot` 直接替换；`event` 的 `event.snapshot.seq > current.seq` 时替换（重复帧忽略）；`sessionUpdate` 合并到 `sessions`；`commandsUpdate`/`extensionUpdate` 更新快照字段；`error` 写入顶部提示（taken-over 单独状态）；`sessionsChanged` 调 `loadLists`。
- 选中会话时 `useEffect` 调 `subscribe`；切换旧会话先 `unsubscribe`。
- 顶部断线提示条：reconnecting 显示“连接断开，正在重连…”，taken-over 显示“已在另一处打开”，恢复后消失。
- 发送状态未知：`sendMessage` 记录 `pendingPromptAt`；若 socket 在收到该 prompt 的任何快照/事件前关闭并进入 reconnecting，界面提示“发送状态未知，重连后以快照为准”，不自动重发；收到新快照后清除提示。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/socket.test.ts tests/client/session-store.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/socket.ts client/src/store/session.ts client/src/store/app.ts client/src/components/AppShell.tsx tests/client/socket.test.ts tests/client/session-store.test.ts
git commit -m "feat: connect websocket store with reconnect and takeover handling"
```

---

### Task 5: 聊天渲染（Markdown、思考、工具、diff、bash）

**Files:**
- Create: `client/src/components/ChatView.tsx`、`ChatEntryView.tsx`、`Markdown.tsx`、`CodeBlock.tsx`、`ToolCard.tsx`、`DiffCard.tsx`、`CopyButton.tsx`、`PathFloat.tsx`
- Test: `tests/client/chat-render.test.tsx`

**Interfaces:**
- Consumes: `ChatEntry`、`SessionSnapshot`。
- Produces: `ChatView({ entries, draft, error, onReconnect, onOpenPath })`；`ChatEntryView({ entry })`；`Markdown({ text })`。

- [ ] **Step 1: 写失败的测试**

`tests/client/chat-render.test.tsx`（jsdom）：

```tsx
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ChatEntryView } from "../../client/src/components/ChatEntryView.js";

it("助手 Markdown 渲染表格与代码高亮，思考默认折叠", async () => {
  render(<ChatEntryView entry={{ id: "a", type: "assistant", text: "|a|b|\n|-|-|\n|1|2|", thinking: "先想" }} />);
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByText("先想")).not.toBeVisible();
});

it("工具卡片按 toolCallId 显示名称与摘要，edit 用 diff 卡片", () => {
  render(<ChatEntryView entry={{ id: "t", type: "tool", text: "", toolCallId: "t1", toolName: "edit", details: { diff: "--- a\n+++ b\n-old\n+new" } }} />);
  expect(screen.getByText("edit")).toBeInTheDocument();
  expect(screen.getByText("-old")).toBeInTheDocument();
  expect(screen.getByText("+new")).toBeInTheDocument();
});

it("Markdown 不渲染原始 HTML，javascript: 链接被拒绝", () => {
  render(<ChatEntryView entry={{ id: "h", type: "assistant", text: '<script>alert(1)</script>[x](javascript:alert(1))' }} />);
  expect(screen.queryByText("alert(1)")).not.toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/chat-render.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现渲染**

- `Markdown`：`react-markdown` + `remark-gfm`；不启用 rehype-raw；`a` 组件解析 URL，仅 `http:`/`https:` 渲染为 `target="_blank" rel="noopener noreferrer"`，否则渲染纯文本；`code` 交 `CodeBlock`。
- `CodeBlock`：Shiki 单例高亮 `github-dark`，异步完成前显示纯文本；语言未知回退 `text`；复制按钮用 `navigator.clipboard.writeText`，非安全上下文降级到临时 textarea + `document.execCommand("copy")`。
- `ChatEntryView`：user 纯文本保留换行；assistant 渲染 `thinking` 折叠块（`<details>`，默认关闭）与 Markdown；tool 按名称渲染：`edit` → `DiffCard` 优先 `details.diff`/`details.patch`，缺失显示内容；`write` → 写入内容卡片；`bash` → 命令/输出/退出码/耗时，stderr 标红；其它工具 → 名称 + 一行摘要 + 展开参数/结果；system 系统行；compaction 分隔“上下文已压缩”。
- `CopyButton` 给消息、代码块、diff 提供复制；`PathFloat` 点击绝对路径打开只读浮层（路径 + 复制），不内置文件查看器。
- `ChatView` 按顺序渲染 `entries` 与 `draft`，空态显示“开始新的对话”；`error` 非空时在末尾渲染红色内联块（错误文本 + “重新连接”按钮，调 `onReconnect`），不写入 pi 会话文件。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/chat-render.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ChatView.tsx client/src/components/ChatEntryView.tsx client/src/components/Markdown.tsx client/src/components/CodeBlock.tsx client/src/components/ToolCard.tsx client/src/components/DiffCard.tsx client/src/components/CopyButton.tsx client/src/components/PathFloat.tsx tests/client/chat-render.test.tsx
git commit -m "feat: render chat markdown, tools, diffs and bash output"
```

---

### Task 6: 输入区、草稿、滚动与虚拟列表

**Files:**
- Create: `client/src/components/Composer.tsx`、`client/src/hooks/useAutoScroll.ts`、`client/src/components/VirtualEntries.tsx`
- Modify: `client/src/components/ChatView.tsx`、`client/src/store/session.ts`
- Test: `tests/client/composer.test.tsx`、`tests/client/scroll.test.tsx`

**Interfaces:**
- Consumes: `snapshot.state.status`、`sendMessage`、`abort`。
- Produces: `Composer({ sessionId, status, onSend, onStop })`；`useAutoScroll(ref, deps)` 返回 `{ atBottom, scrollToBottom }`；`VIRTUAL_THRESHOLD = 200`。

- [ ] **Step 1: 写失败的测试**

`tests/client/composer.test.tsx`：

- 输入文本按 Enter 调 `onSend("hello")`；
- Shift+Enter 只换行不发送；
- `compositionstart` 后按 Enter 不发送，`compositionend` 后恢复；
- 发送后草稿从 localStorage 清除；切换会话恢复对应草稿；
- 运行中按钮显示“停止”，点击调 `onStop`，输入框不可发送。

`tests/client/scroll.test.tsx`：

- 200 条以下普通渲染，201 条渲染虚拟列表（用 data-testid 判断）；
- 用户向上滚动后 `atBottom=false`，发送新消息前不自动贴底；调用 `scrollToBottom()` 后恢复。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/composer.test.tsx tests/client/scroll.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现输入与滚动**

- `Composer`：auto-grow textarea；`compositionstart/end` 标志；Enter 且非组合且非 Shift 时 `onSend`；运行中按钮“停止”；底部右侧显示模型/思考（Task 8 接入）；草稿按 `m-pi:draft:<sessionId>` 保存/恢复。
- `useAutoScroll`：监听滚动，距底 < 24px 视为贴底；贴底时内容变化自动滚到底；用户上滚后停止；暴露 `atBottom`/`scrollToBottom`。
- `VirtualEntries`：`useVirtualizer` 估算行高，按 entry id 作 key；`ChatView` 在 `entries.length > VIRTUAL_THRESHOLD` 时使用。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/composer.test.tsx tests/client/scroll.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/Composer.tsx client/src/hooks/useAutoScroll.ts client/src/components/VirtualEntries.tsx client/src/components/ChatView.tsx client/src/store/session.ts tests/client/composer.test.tsx tests/client/scroll.test.tsx
git commit -m "feat: add composer, drafts and long-conversation scrolling"
```

---

### Task 7: 命令面板与手动命令拦截

**Files:**
- Create: `client/src/lib/commands.ts`、`client/src/components/CommandPalette.tsx`
- Modify: `client/src/components/Composer.tsx`
- Test: `tests/client/command-palette.test.tsx`

**Interfaces:**
- Consumes: `CommandInfo`、`APP_COMMANDS`、`TUI_ONLY_COMMANDS`、`isTuiOnly`；`runCommand` WS 消息。
- Produces:

```ts
export function commandQuery(value: string, caret: number): { query: string } | null;
export function fuzzyScore(query: string, text: string): number;
export function routeInput(text: string, commands: CommandInfo[], handlers: {
  runApp(name: string, args: string): void;
  sendPrompt(text: string): void;
  unsupported(name: string): void;
}): void;
export function CommandPalette(props: { commands: CommandInfo[]; onPick(c: CommandInfo): void; onClose(): void }): JSX.Element;
```

- [ ] **Step 1: 写失败的测试**

`tests/client/command-palette.test.tsx`：

- `commandQuery("/na", 3)` 返回 `{query:"na"}`；`commandQuery("hello /na", 9)` 返回 null；前导空格 `"  /na"` 仍触发；组合期间由 Composer 测试覆盖。
- 模糊匹配按名称/描述；分组顺序为应用/扩展/模板/技能；应用命令优先。
- ↓/Tab/Enter 选择，Esc 关闭；鼠标点击选择；`disabledReason` 显示且 Enter 不执行。
- `routeInput("/settings", ...)` 调 `unsupported`；`routeInput("/name foo", ...)` 调 `runApp("/name","foo")`；未知 `/xxx` 调 `sendPrompt`。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/command-palette.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现命令面板**

- `commandQuery`：允许前导空白；光标在第一个空白前的 token 内且以 `/` 开头；返回去掉 `/` 的 query。
- `fuzzyScore`：子序列匹配，名称命中权重高于描述；无匹配返回 -1；结果按分数、应用优先、名称排序。
- `CommandPalette`：绝对定位在输入框上方；分组标题；显示 `sourceTag`/`argumentHint`；最近使用从 `m-pi:recent-commands` 读取并置顶；键盘与鼠标。
- `routeInput`：第一个 token 精确匹配；TUI 独有 → `unsupported`；应用命令 → `runApp(name, 剩余参数)`；其它以 `/` 开头 → `sendPrompt(整段文本)`；普通文本 → `sendPrompt`。
- `Composer` 监听文本变化：`commandQuery` 非 null 时打开面板；Esc 关闭；选中带参数的应用命令时插入 `/name ` 并把光标放到末尾；`/model`、`/thinking` 交由 Task 8 打开选择器。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/command-palette.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/commands.ts client/src/components/CommandPalette.tsx client/src/components/Composer.tsx tests/client/command-palette.test.tsx
git commit -m "feat: add slash command palette and input routing"
```

---

### Task 8: 会话头、模型状态与操作（停止/重连/改名/关闭/移除）

**Files:**
- Create: `client/src/components/SessionHeader.tsx`、`ModelPicker.tsx`、`ConfirmDialog.tsx`
- Modify: `src/server/sessions/manager.ts`、`src/server/routes/sessions.ts`
- Test: `tests/client/session-header.test.tsx`、`tests/session-model-state.test.ts`

**Interfaces:**
- Consumes: `SessionSnapshot`、WS `abort`/`reconnectSession`/`runCommand`/`setModel`/`setThinkingLevel`。
- Produces:

```ts
// server
export interface ModelOption { provider: string; modelId: string; label?: string }
export interface ModelState { models: ModelOption[]; current: ModelOption | null; thinkingLevels: string[]; currentThinkingLevel: string | null }
export interface SessionManager {
  getModelState(sessionId: string): Promise<ModelState>;
}
// HTTP: GET /api/sessions/:id/model-state -> ModelState
```

- [ ] **Step 1: 写失败的测试**

`tests/session-model-state.test.ts`：fake pi 场景返回 `get_available_models`、`get_available_thinking_levels` 和 `get_state.model`/`thinkingLevel`；断言 `manager.getModelState` 与 HTTP 路由返回上述结构。

`tests/client/session-header.test.tsx`：标题/路径/状态渲染；运行中显示“停止”并调 `onStop`，异常退出显示“重新连接”；改名/关闭/移除菜单调用对应 handler；模型选择器加载模型列表、选择后发送 `setModel`。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-model-state.test.ts tests/client/session-header.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现**

- 服务端：`SessionManager.getModelState` 用 `ensureRunning`；调用 `fetchModels`/`fetchThinkingLevels`；从 `get_state` 读 `model`（`{provider,modelId}`）与 `thinkingLevel`，缺失时为 null；HTTP 路由返回 JSON。
- `SessionHeader`：标题、项目路径、状态；右侧按钮按状态显示“停止”或“重新连接”；菜单：重命名、关闭进程、从列表移除（确认后 DELETE）、导出。
- `ModelPicker`：打开时 GET `model-state`；模型下拉、思考级别下拉；选择发送 `setModel`/`setThinkingLevel`；失败显示错误。
- `ConfirmDialog` 用于移除会话/项目、关闭运行中会话。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-model-state.test.ts tests/client/session-header.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/routes/sessions.ts client/src/components/SessionHeader.tsx client/src/components/ModelPicker.tsx client/src/components/ConfirmDialog.tsx tests/session-model-state.test.ts tests/client/session-header.test.tsx
git commit -m "feat: add session header, model state and session actions"
```

---

### Task 9: 扩展弹窗、未读、通知与接管提示

**Files:**
- Create: `client/src/components/ExtensionModals.tsx`、`client/src/hooks/useUnread.ts`、`client/src/hooks/useNotifications.ts`、`client/src/components/TakeoverBanner.tsx`
- Modify: `client/src/components/AppShell.tsx`、`Sidebar.tsx`、`client/src/App.tsx`
- Test: `tests/client/extension-modals.test.tsx`、`tests/client/unread.test.tsx`

**Interfaces:**
- Consumes: `ExtensionRequest`、`snapshot.pendingExtensions`、`sessionUpdate`、`markRead`。
- Produces: `ExtensionModals({ requests, onRespond })`；`useUnread({ sessions, selectedId, snapshot })`；`useNotifications(...)`。

- [ ] **Step 1: 写失败的测试**

`tests/client/extension-modals.test.tsx`：

- 多个 confirm/select/input/editor 按到达顺序显示，回答第一个后显示第二个；
- confirm 回 `{ confirmed: true }`，select/input/editor 回 `{ value }`，取消回 `null`；
- 队列为空不渲染。

`tests/client/unread.test.tsx`（jsdom + fake timers）：

- 页面隐藏时 `completed-unread` 会话保持未读，标题 `(1) m-pi`；
- 页面可见且选中该会话，1 秒后调用 `markRead` 并清除未读；
- 5 秒内两个会话完成只发一条合并通知（mock `Notification`）；
- 非安全上下文不申请权限、不报错。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/extension-modals.test.tsx tests/client/unread.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `ExtensionModals`：取队列第一个，按 `kind` 渲染；confirm 两个按钮；select 选项按钮；input 文本框；editor 多行文本框；取消按钮统一回 `null`；回答后禁用直到队列更新。
- 左栏会话行在 `needsAction` 为真时显示“需要操作”小标记（运行中的子标记），不新增状态。
- `useUnread`：派生未读数；`document.visibilityState` 变化；选中会话渲染完成后 1s 调 `POST /api/sessions/:id/read` 并更新本地 `lastReadAt`；`document.title = count ? "(N) m-pi" : "m-pi"`。
- `useNotifications`：安全上下文 + 已授权时，对“页面不可见或未选中”的完成发通知；5 秒合并为“N 个会话已完成”；`needsAction` 发“需要操作”；权限请求失败静默。
- `TakeoverBanner`：connection 为 `taken-over` 时显示“已在另一处打开”，不自动重连。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/extension-modals.test.tsx tests/client/unread.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ExtensionModals.tsx client/src/hooks/useUnread.ts client/src/hooks/useNotifications.ts client/src/components/TakeoverBanner.tsx client/src/components/AppShell.tsx client/src/components/Sidebar.tsx client/src/App.tsx tests/client/extension-modals.test.tsx tests/client/unread.test.tsx
git commit -m "feat: add extension modals, unread state and notifications"
```

---

### Task 10: 可调侧栏、折叠持久化、窄屏与空态

**Files:**
- Create: `client/src/hooks/useSidebarWidth.ts`、`client/src/hooks/useCollapsedProjects.ts`、`client/src/components/EmptyState.tsx`
- Modify: `client/src/components/AppShell.tsx`、`Sidebar.tsx`
- Test: `tests/client/layout.test.tsx`

**Interfaces:**
- Consumes: localStorage、window resize。
- Produces: `useSidebarWidth()` 返回 `{ width, setWidth }`（最小 200、最大 420、默认 280，持久化）；`useCollapsedProjects()` 返回 `{ collapsed, toggle }`。

- [ ] **Step 1: 写失败的测试**

- 拖动分隔条改变宽度并写入 localStorage；刷新后恢复；
- 折叠项目组后刷新仍折叠；
- 窄屏（< 768px）侧栏变为可抽屉/覆盖，主聊天仍可用；
- 无会话时显示空态引导“添加项目或新建会话”。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/client/layout.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `useSidebarWidth`：pointer move 计算宽度并 clamp；持久化。
- `useCollapsedProjects`：`Set<string>` 与 localStorage JSON。
- `AppShell`：`md` 以下侧栏默认收起，顶部按钮打开覆盖层；空态显示引导。
- 加载态/错误态：列表加载失败显示重试；会话快照为空显示“开始新的对话”。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/client/layout.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/hooks/useSidebarWidth.ts client/src/hooks/useCollapsedProjects.ts client/src/components/EmptyState.tsx client/src/components/AppShell.tsx client/src/components/Sidebar.tsx tests/client/layout.test.tsx
git commit -m "feat: persist layout preferences and support narrow screens"
```

---

### Task 11: Playwright 端到端、构建产物与文档

**Files:**
- Create: `playwright.config.ts`、`e2e/server.ts`、`e2e/session.spec.ts`、`e2e/commands.spec.ts`
- Modify: `AGENTS.md`、`src/server/start.ts`（如静态根仍需调整）
- Test: Playwright（`npm run test:e2e`）

**Interfaces:**
- Consumes: 全部前序任务；`buildApp`、`openDatabase`、`createSessionManager`、假 pi fixture。
- Produces: `e2e/server.ts` 启动真实 HTTP+WS 服务（固定端口 4173），带临时项目目录和假 pi 场景；Playwright 配置 `webServer` 指向它。

- [ ] **Step 1: 写失败的端到端测试**

`e2e/session.spec.ts`：

```ts
import { expect, test } from "@playwright/test";

test("登录、添加项目、新建会话并看到流式回复", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("口令").fill("correct horse battery");
  await page.getByRole("button", { name: "登录" }).click();
  await page.getByRole("button", { name: /添加项目/ }).click();
  await page.getByLabel("项目路径").fill("/tmp/m-pi-e2e-project");
  await page.getByRole("button", { name: "确认" }).click();
  await page.getByRole("button", { name: "新建会话" }).first().click();
  await page.getByPlaceholder(/输入消息/).fill("你好");
  await page.keyboard.press("Enter");
  await expect(page.getByText("流式回复")).toBeVisible({ timeout: 10_000 });
});

test("切换到别的会话后完成，左栏未读与标题计数出现", async ({ page }) => {
  // 两个会话，A 运行中时切到 B；等待 A completed-unread；
  // 断言左栏 A 加粗、标题包含 (1) m-pi；点开 A 后未读消失。
});
```

`e2e/commands.spec.ts`：输入 `/` 打开面板、`/model` 打开选择器、`/settings` 显示“Web 端暂不支持”、扩展 confirm 弹窗回答后消息继续。

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm run test:e2e`
Expected: FAIL（`e2e/server.ts`/`playwright.config.ts` 不存在）。

- [ ] **Step 3: 实现 E2E 服务器与配置**

- `e2e/server.ts`：临时目录建 config（口令哈希用 `hashPassword("correct horse battery")`、cookieSecret、dbPath/logDir）、项目目录、假 pi 场景；`openDatabase`、`createSessionManager({ launcher: { path: process.execPath, args: [fakePiPath, scenario] } })`、`buildApp({ staticRoot: dist/client })`、`listen(4173)`；启动时把项目路径写入 `E2E_PROJECT` 文件或环境变量供测试读取；进程退出关闭 manager/db。
- `playwright.config.ts`：`testDir: "e2e"`、`workers: 1`、`webServer: { command: "npm run e2e:server", port: 4173, reuseExistingServer: false }`、`use: { baseURL: "http://127.0.0.1:4173" }`。
- `package.json` 增加 `"e2e:server": "npm run build:client && tsx e2e/server.ts"`。
- 假 pi 场景覆盖：prompt 流式文本、一条工具调用、一条 diff、一条 extension_ui_request；`get_commands` 返回扩展命令和 `m-pi:reload`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm run build && npm run test:e2e`
Expected: Playwright 全部通过。

- [ ] **Step 5: 更新文档**

- `AGENTS.md` 当前状态：已有前端；命令补充 `npm run dev`（同时启动 server + Vite）、`npm run build:client`、`npm run test:e2e`。
- 目录说明加入 `client/`、`e2e/`。

- [ ] **Step 6: 提交**

```bash
git add playwright.config.ts e2e AGENTS.md package.json package-lock.json src/server/start.ts
git commit -m "test: add playwright coverage for the web console"
```

---

## 完成后状态

- 浏览器里可登录、添加/管理项目、新建/切换/改名/删除会话、发送/停止消息、查看流式 Markdown/思考/工具/diff/bash、回答扩展弹窗、用 `/` 命令面板、切换模型与思考级别。
- 未读、页面标题、系统通知（安全上下文）、断线重连、单连接接管都有对应 UI。
- `npm run build` 产出 `dist/client`，Fastify 直接托管；`npm run test:e2e` 用假 pi 覆盖主要用户路径。
- 仍没有真实 pi 冒烟、systemd 与部署文档；这些由计划 05 交付。
