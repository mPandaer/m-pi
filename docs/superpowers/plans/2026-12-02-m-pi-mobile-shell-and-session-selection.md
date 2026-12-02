# 移动端固定壳与会话选择修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让手机上的会话头与输入区真的贴住视口上下边，并修掉「后台会话跑完抹掉新建会话」和「重开页面不回最近会话」两个选择问题。

**Architecture:** 三处都在前端。壳高度改为跟随 `visualViewport` 的 CSS 变量，工作区根节点变成固定定位、页面本身不滚动；窄屏会话头并成一行。应用 store 记住本地新建、尚未落库的会话 id，列表刷新时合并保留；首次加载没有有效选择时选中最近活动的会话。

**Tech Stack:** React 19 + TypeScript、zustand、Tailwind v4、Vitest + Testing Library（jsdom）、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-02-m-pi-mobile-shell-and-session-selection-design.md`

## Global Constraints

- 只改 `client/`、`tests/`、`e2e/`、`docs/` 与 `AGENTS.md`；不动 `src/server/`、`src/shared/`、会话协议、数据库 schema。
- 不新增运行时依赖，不改 `package.json` / `package-lock.json`。
- 桌面聊天内容列保持 `--mpi-content-width: 840px`（`client/src/styles.css`），窄屏断点保持 `NARROW_BREAKPOINT = 768`（`client/src/components/AppShell.tsx:24`）。
- 沿用现有主题变量（`--mpi-*`）与现有组件，不引入新的 UI 库。
- 新代码文件用 `.js` 后缀导入（项目约定，见现有 `client/src`）。
- 单测命令：`NODE_ENV=test npx vitest run <file>`；全量 `NODE_ENV=test npm test`。
- e2e 前先 `NODE_ENV=production npm run build:client`，再 `npx playwright test e2e/<spec>.ts`；e2e 串行、共享一个数据库，测试之间要能独立通过。

## Review Focus

- **iOS Safari 把页面顶起时（`visualViewport.offsetTop > 0`）**：壳必须整体跟着偏移，否则标题会被顶出屏幕。Task 1 的测试覆盖 `offsetTop`。
- **软键盘弹出**：`innerHeight` 不变、`visualViewport.height` 变小；输入区必须跟着上移，不能只靠 `100dvh`。Task 1 覆盖只在 `visualViewport` 上触发 `resize` 的路径。
- **没有 `visualViewport` 的环境**（旧浏览器、jsdom）：不能抛错，必须回落到 `100dvh`。Task 1 覆盖。
- **乐观会话的进程已关闭或已删除**：不能永远留在侧栏。Task 4 覆盖关闭/移除后摘掉标记。
- **列表为空（全新部署）**：不能自动选中幽灵会话，仍显示兜底页。Task 5 覆盖。
- **localStorage 不可用或被清空**：读写失败不能抛错。Task 5 覆盖读失败路径。

---

### Task 1: 动态视口高度与固定壳

**Files:**
- Create: `client/src/hooks/useAppHeight.ts`
- Modify: `client/src/App.tsx:1-30`
- Modify: `client/src/components/AppShell.tsx:458`
- Modify: `client/src/components/settings/SettingsShell.tsx:13`
- Modify: `client/src/components/LoginPage.tsx:36`
- Modify: `client/index.html:3`
- Test: `tests/client/app-height.test.tsx`

**Interfaces:**
- Consumes: 无。
- Produces:
  - `export const APP_HEIGHT_VAR = "--mpi-app-height";`、`export const APP_TOP_VAR = "--mpi-app-top";`
  - `export function useAppHeight(): void` —— 挂载时在 `document.documentElement` 上写入两个 px 值，并监听 `window.visualViewport` 的 `resize`/`scroll` 与 `window.resize`；卸载时移除。
  - CSS 变量 `--mpi-app-height`、`--mpi-app-top` 由后续所有任务使用。

- [ ] **Step 1: 写失败的测试**

```tsx
// tests/client/app-height.test.tsx
// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { APP_HEIGHT_VAR, APP_TOP_VAR, useAppHeight } from "../../client/src/hooks/useAppHeight.js";

function Probe(): null {
  useAppHeight();
  return null;
}

function viewer(height: number, offsetTop = 0) {
  return Object.assign(new EventTarget(), { height, offsetTop });
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("style");
});

it("按 visualViewport 写入壳高度与顶部偏移，并在 resize 后更新", () => {
  const vv = viewer(600, 40);
  vi.stubGlobal("visualViewport", vv);
  const { unmount } = render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("600px");
  expect(document.documentElement.style.getPropertyValue(APP_TOP_VAR)).toBe("40px");
  vv.height = 480;
  vv.dispatchEvent(new Event("resize"));
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("480px");
  unmount();
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("");
});

it("没有 visualViewport 时回落到 innerHeight，且不抛错", () => {
  vi.stubGlobal("visualViewport", undefined);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });
  render(<Probe />);
  expect(document.documentElement.style.getPropertyValue(APP_HEIGHT_VAR)).toBe("720px");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/app-height.test.tsx`
Expected: FAIL —— `Cannot find module .../useAppHeight.js`

- [ ] **Step 3: 实现 `useAppHeight`**

`client/src/hooks/useAppHeight.ts`：导出两个常量与 `useAppHeight()`。高度与偏移分别取 `window.visualViewport?.height ?? window.innerHeight` 和 `window.visualViewport?.offsetTop ?? 0`，四舍五入成整数 px 写进 `document.documentElement.style`；监听 `visualViewport` 的 `resize`、`scroll` 与 `window` 的 `resize`，清理时摘监听并 `removeProperty` 两个变量。`useEffect` 依赖为空。注意测试用 `vi.stubGlobal("visualViewport", ...)` 覆盖全局，因此实现必须每次在事件里重新读 `window.visualViewport`，不能在模块加载时缓存。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/app-height.test.tsx`
Expected: PASS（2 个用例）

- [ ] **Step 5: 把壳接到这两个变量上**

- `client/src/App.tsx`：在 `App()` 顶部调用 `useAppHeight()`；加载页的 `min-h-screen` 改成 `min-h-[var(--mpi-app-height,100dvh)]`。
- `client/src/components/AppShell.tsx:458`：`<div className="mpi-workspace flex h-screen overflow-hidden">` 改为固定壳：`className="mpi-workspace fixed inset-x-0 top-0 flex overflow-hidden"`，并加 `style={{ top: "var(--mpi-app-top, 0px)", height: "var(--mpi-app-height, 100dvh)", bottom: "auto" }}`。
- `client/src/components/settings/SettingsShell.tsx:13`：`h-screen` 改 `h-[var(--mpi-app-height,100dvh)]`。
- `client/src/components/LoginPage.tsx:36`：`min-h-screen` 改 `min-h-[var(--mpi-app-height,100dvh)]`，并加 `overscroll-none`。
- `client/index.html:3`：viewport 改 `content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"`。

- [ ] **Step 6: 跑相关回归**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx tests/client/session-lifecycle.test.tsx tests/client/settings-shell.test.tsx`
Expected: PASS（现有断言不变）

- [ ] **Step 7: 提交**

```bash
git add client/src/hooks/useAppHeight.ts client/src/App.tsx client/src/components/AppShell.tsx \
  client/src/components/settings/SettingsShell.tsx client/src/components/LoginPage.tsx client/index.html \
  tests/client/app-height.test.tsx
git commit -m "feat: 壳高度跟随可视视口，页面本身不再滚动"
```

---

### Task 2: 窄屏会话头并成一行

**Files:**
- Modify: `client/src/components/SessionHeader.tsx:70-217`
- Modify: `client/src/components/AppShell.tsx:520-545`（窄屏顶栏）与 `client/src/components/AppShell.tsx:620-640`（传参）
- Test: `tests/client/session-header.test.tsx`

**Interfaces:**
- Consumes: `APP_HEIGHT_VAR`（Task 1，仅用于确认壳已改，不在本任务使用）。
- Produces: `SessionHeaderProps` 新增可选字段
  - `narrow?: boolean`（默认 `false`）
  - `onOpenDrawer?(): void`
  - `drawerOpenerRef?: React.RefObject<HTMLButtonElement | null>`
  - `drawerExpanded?: boolean`（默认 `false`）

- [ ] **Step 1: 写失败的测试**

```tsx
// tests/client/session-header.test.tsx
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { SessionHeader } from "../../client/src/components/SessionHeader.js";

const base = {
  title: "移动端固定壳",
  projectPath: "/home/lwh/agent-work/m-pi",
  status: "running" as const,
  onOpenDrawer: () => undefined,
};

it("窄屏渲染成一行：有 ☰、标题、状态短词，没有路径行", () => {
  render(<SessionHeader {...base} narrow />);
  expect(screen.getByRole("button", { name: "打开项目列表" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1, name: "移动端固定壳" })).toBeInTheDocument();
  expect(screen.getByText("运行中")).toBeInTheDocument();
  expect(screen.queryByText("/home/lwh/agent-work/m-pi")).toBeNull();
});

it("窄屏把路径放进 ⋯ 菜单", () => {
  render(<SessionHeader {...base} narrow />);
  screen.getByRole("button", { name: "会话操作" }).click();
  expect(screen.getByRole("menu").textContent).toContain("/home/lwh/agent-work/m-pi");
});

it("桌面仍显示路径与完整状态，不出现 ☰", () => {
  render(<SessionHeader {...base} />);
  expect(screen.getByText("/home/lwh/agent-work/m-pi")).toBeInTheDocument();
  expect(screen.getByText("运行中")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "打开项目列表" })).toBeNull();
});
```

（`tests/setup-client.ts` 已提供 jest-dom matcher。）

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/session-header.test.tsx`
Expected: FAIL —— 窄屏仍渲染路径行、没有「打开项目列表」按钮

- [ ] **Step 3: 重构 `SessionHeader`**

把现有渲染拆成三块局部常量：`actions`（模型/停止/重连/⋯ 与外层 relative 容器、菜单）、`dialogs`（三个 `ConfirmDialog`）、`menuPath`（⋯ 菜单顶部的路径文本行，`<div className="break-all px-3 py-1.5 text-xs text-[var(--mpi-muted)]">{projectPath}</div>`，`role` 不用 menu item）。

- 窄屏（`narrow === true`）返回单行：`<div className="flex items-center gap-2 border-b border-[var(--mpi-border)] px-3 py-2">`，内容依次为
  1. `onOpenDrawer` 存在时渲染 `<button type="button" ref={drawerOpenerRef} aria-label="打开项目列表" aria-expanded={drawerExpanded} onClick={onOpenDrawer}>{☰}</button>`，样式沿用 AppShell 原窄屏按钮（`rounded-md border border-[var(--mpi-border)] px-2 py-1 text-sm`）；
  2. `<h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--mpi-strong)]">{title}</h1>`；
  3. `status === "running"` 时 `<span className="shrink-0 text-xs text-[var(--mpi-muted)]">运行中</span>`；`error` 非空时 `<span className="shrink-0 text-xs text-red-300">出错</span>`；
  4. `actions`。
- 桌面路径（`narrow !== true`）保持现有 DOM 不变（标题、路径、状态、error 三行 + `actions`）。
- 两种布局都渲染 `dialogs`。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/session-header.test.tsx`
Expected: PASS（3 个用例）

- [ ] **Step 5: 接进 AppShell**

- `client/src/components/AppShell.tsx`：窄屏顶栏（`{narrow ? (<div className="flex items-center gap-2 border-b ...">…☰…m-pi…</div>) : null}`）改成只在**没有选中会话时**渲染：`{narrow && selectedSession === undefined ? <div className="flex items-center gap-2 border-b border-[var(--mpi-border)] px-3 py-2"><button …☰…>…</button><span className="text-sm font-semibold tracking-tight text-neutral-200">m-pi</span></div> : null}`。
- 传参：`<SessionHeader … narrow={narrow} onOpenDrawer={() => setDrawerOpen(true)} drawerOpenerRef={drawerOpenerRef} drawerExpanded={drawerOpen} />`。
- `drawerOpenerRef` 从原来的 `useRef<HTMLButtonElement | null>(null)` 保持类型不变，聚焦返回逻辑（`closeDrawer` 里 `drawerOpenerRef.current?.focus()`）不动。

- [ ] **Step 6: 跑相关回归**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx tests/client/session-lifecycle.test.tsx`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add client/src/components/SessionHeader.tsx client/src/components/AppShell.tsx tests/client/session-header.test.tsx
git commit -m "feat: 窄屏会话头并成一行，抽屉按钮并入标题栏"
```

---

### Task 3: 输入区安全区与对话区滚动承接

**Files:**
- Modify: `client/src/styles.css`（`.mpi-chat-feed` 规则与新增 `.mpi-composer-dock`）
- Modify: `client/src/components/ChatView.tsx:243`
- Test: `tests/client/layout.test.tsx`（追加用例）

**Interfaces:**
- Consumes: 无。
- Produces: class `mpi-composer-dock`（底部安全区 padding）、`.mpi-chat-feed` 上的 `overscroll-behavior: contain`。

- [ ] **Step 1: 写失败的测试**

追加到 `tests/client/layout.test.tsx`：

```tsx
it("输入区挂 dock 类，对话区带滚动承接样式钩子", async () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: "s1" });
  const { container } = render(<AppShell />);
  await waitFor(() => expect(screen.queryByText("正在加载会话…")).toBeNull());
  expect(container.querySelector(".mpi-composer-dock")).not.toBeNull();
  expect(container.querySelector(".mpi-chat-feed")).not.toBeNull();
});
```

（复用该文件已有的 `PROJECT` / `SESSION` 常量与 `FakeWebSocket` 设置。）

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx -t "dock"`
Expected: FAIL —— 找不到 `.mpi-composer-dock`

- [ ] **Step 3: 加类与样式**

- `client/src/components/ChatView.tsx:243`：输入区外层 `<div className="border-t border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-[calc(1rem+var(--mpi-chat-gutter,0px))]">` 追加 `mpi-composer-dock`。
- `client/src/styles.css`：在 `.mpi-chat-feed` 规则里加 `overscroll-behavior: contain;`，并新增

```css
/* 手机上把输入区抬到底部安全区之上；桌面无 inset 时为 0。 */
.mpi-composer-dock { padding-bottom: env(safe-area-inset-bottom, 0px); }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add client/src/styles.css client/src/components/ChatView.tsx tests/client/layout.test.tsx
git commit -m "feat: 输入区留底部安全区，对话区滚动不再外溢"
```

---

### Task 4: 列表刷新保留未落库的新建会话

**Files:**
- Modify: `client/src/store/app.ts:1-100`
- Modify: `client/src/components/AppShell.tsx`（关闭进程时摘标记）
- Create: `tests/client/app-store.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces（`AppStore` 新增）：
  - `optimisticIds: string[]` —— 本地新建、尚未落库的会话 id；store 初始值 `[]`。
  - `forgetOptimistic(id: string): void`。

- [ ] **Step 1: 写失败的测试**

```ts
// tests/client/app-store.test.ts
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../client/src/store/app.js";
import type { SessionSummary } from "../../src/shared/types.js";

function summary(id: string, lastActivityAt: string, title = id): SessionSummary {
  return {
    id, sessionFile: null, projectPath: "/p/a", title, createdAt: lastActivityAt,
    lastActivityAt, lastCompletedAt: null, lastReadAt: null,
    running: false, lastError: null, titleSyncPending: false,
  };
}

function stubLists(serverSessions: SessionSummary[]): void {
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    const body = path.startsWith("/api/projects") ? { projects: [] } : { sessions: serverSessions };
    return new Response(JSON.stringify(body), { status: 200 });
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({
    projects: [], sessions: [], selectedSessionId: null, optimisticIds: [], initialSelectionResolved: false,
  });
});

it("服务端列表没有的本地新建会话在刷新后仍然保留", async () => {
  const saved = summary("s-saved", "2026-12-01T00:00:00.000Z");
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  stubLists([saved]);
  await useAppStore.getState().loadLists();
  const ids = useAppStore.getState().sessions.map((session) => session.id);
  expect(ids).toEqual(["s-new", "s-saved"]);
  expect(useAppStore.getState().optimisticIds).toEqual(["s-new"]);
});

it("服务端出现同 id 后摘掉乐观标记", async () => {
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  stubLists([summary("s-saved", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z"), summary("s-saved", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().optimisticIds).toEqual([]);
});

it("关闭进程后摘掉标记，下一次刷新不再保留", async () => {
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  useAppStore.getState().forgetOptimistic("s-new");
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().sessions).toEqual([]);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/app-store.test.ts`
Expected: FAIL —— `optimisticIds` / `forgetOptimistic` 不存在，或刷新后会话被抹掉

- [ ] **Step 3: 实现合并**

`client/src/store/app.ts`：

- `AppStore` 增加 `optimisticIds: string[]` 与 `forgetOptimistic(id: string): void`；初始 state 里 `optimisticIds: []`。
- `addSession(session)`：沿用现有「已有同 id 就不加」的逻辑，同时把 id 并入 `optimisticIds`（去重）。
- `forgetOptimistic(id)`：从 `optimisticIds` 与 `sessions` 里同时移除该 id；若它正是 `selectedSessionId`，一并置空并 `writeStoredSelection(null)`。
- `loadLists()`：请求两个接口后，用服务端列表 `serverSessions` 与本地乐观集合并：
  - `known = new Set(serverSessions.map(s => s.id))`
  - `optimisticIds = get().optimisticIds.filter(id => !known.has(id))`
  - `localOnly = get().sessions.filter(s => optimisticIds.includes(s.id))`
  - `sessions = [...serverSessions, ...localOnly].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))`
  - 选择判定与 `set` 沿用现有逻辑（本任务不改默认选择行为），额外写回 `optimisticIds`。
- `removeSession(id)` / `removeProject(path)`：现有的 `loadLists()` 之外调用 `forgetOptimistic`（`removeProject` 对本项目所有乐观 id 逐个调用）。
- `client/src/components/AppShell.tsx` 的 `handleHeaderCloseProcess`：`closeSession(session.id)` 之后调用 `useAppStore.getState().forgetOptimistic(session.id)`（关闭未落库会话的进程后它不该继续留在列表里）。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/app-store.test.ts`
Expected: PASS（3 个用例）

- [ ] **Step 5: 跑相关回归**

Run: `NODE_ENV=test npx vitest run tests/client/command-results.test.tsx tests/client/session-lifecycle.test.tsx tests/client/unread.test.tsx`
Expected: PASS（`/new` 乐观加入列表的用例必须仍然通过）

- [ ] **Step 6: 提交**

```bash
git add client/src/store/app.ts client/src/components/AppShell.tsx tests/client/app-store.test.ts
git commit -m "fix: 列表刷新不再抹掉尚未落库的新建会话"
```

---

### Task 5: 首次加载默认选中最近会话

**Files:**
- Modify: `client/src/store/app.ts`（`loadLists` 与 store state）
- Test: `tests/client/app-store.test.ts`（追加用例）

**Interfaces:**
- Consumes: Task 4 的合并后 `sessions` 列表（已按 `lastActivityAt` 倒序）。
- Produces: `AppStore.initialSelectionResolved: boolean`（初始 `false`，首次 `loadLists` 结束后为 `true`）。

- [ ] **Step 1: 写失败的测试**

追加到 `tests/client/app-store.test.ts`：

```ts
it("首次加载没有已存选择时选中最近活动的会话并写入 localStorage", async () => {
  stubLists([summary("s-old", "2026-12-01T00:00:00.000Z"), summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
  expect(localStorage.getItem("m-pi.selectedSessionId")).toBe("s-new");
});

it("首次加载已存选择有效时保持不动", async () => {
  localStorage.setItem("m-pi.selectedSessionId", "s-old");
  useAppStore.setState({ selectedSessionId: "s-old" });
  stubLists([summary("s-old", "2026-12-01T00:00:00.000Z"), summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-old");
});

it("首次加载已存选择已失效时回落到最近会话", async () => {
  localStorage.setItem("m-pi.selectedSessionId", "s-gone");
  useAppStore.setState({ selectedSessionId: "s-gone" });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
});

it("列表为空时保持空选择，仍显示兜底页", async () => {
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBeNull();
});

it("非首次刷新不会把选择换成最新会话", async () => {
  useAppStore.setState({ selectedSessionId: "s-old", initialSelectionResolved: true });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z"), summary("s-old", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-old");
});

it("localStorage 写入抛错时不阻塞加载", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await expect(useAppStore.getState().loadLists()).resolves.toBeUndefined();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
  setItem.mockRestore();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/app-store.test.ts`
Expected: FAIL —— 首次加载仍停在 `null`

- [ ] **Step 3: 实现兜底选择**

`client/src/store/app.ts`：

- state 增加 `initialSelectionResolved: false`。
- `readStoredSelection()` / `writeStoredSelection()` 用 `try/catch` 包住（读失败返回 `null`，写失败静默）。
- `loadLists()` 的选择判定改成：

```ts
const selected = selectedSessionId === null ? undefined : sessions.find((s) => s.id === selectedSessionId);
let nextSelectedId = selectedSessionId;
let nextProjectPath = selected?.projectPath ?? get().selectedProjectPath;
if (selected === undefined) {
  const fallback = !get().initialSelectionResolved ? sessions[0] : undefined;
  nextSelectedId = fallback?.id ?? null;
  nextProjectPath = fallback?.projectPath ?? nextProjectPath;
  if (nextSelectedId === null && selectedSessionId !== null) writeStoredSelection(null);
  if (nextSelectedId !== null) writeStoredSelection(nextSelectedId);
}
set({
  projects: projectsResponse.projects,
  sessions,
  optimisticIds,
  selectedSessionId: nextSelectedId,
  selectedProjectPath: nextProjectPath,
  initialSelectionResolved: true,
});
```

注意保留现有语义：非首次刷新且选中会话已消失时清空选择（不自动换人）。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/app-store.test.ts`
Expected: PASS（9 个用例）

- [ ] **Step 5: 跑相关回归**

Run: `NODE_ENV=test npx vitest run tests/client/`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add client/src/store/app.ts tests/client/app-store.test.ts
git commit -m "feat: 重开页面时默认回到最近活动的会话"
```

---

### Task 6: e2e 覆盖移动端固定壳

**Files:**
- Create: `e2e/mobile-shell.spec.ts`
- Test: 同文件

**Interfaces:**
- Consumes: Task 1–3 的类名与行为（`mpi-composer-dock`、单行会话头、`--mpi-app-height`）。
- Produces: 无。

- [ ] **Step 1: 写失败的 e2e**

```ts
import { expect, test } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

test.describe("移动端固定壳", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("对话区滚动时标题贴顶、输入区贴底，页面本身不滚动", async ({ page }) => {
    await login(page);
    await ensureProject(page);
    await newSession(page);
    await page.getByLabel("输入消息").fill("长对话滚动样例");
    await page.keyboard.press("Enter");
    const feed = page.getByTestId("chat-scroll");
    await expect(feed).toBeVisible();
    await expect(feed.getByTestId("virtual-entries")).toBeAttached();

    const composer = page.getByTestId("composer");
    const heading = page.getByRole("heading", { level: 1 });
    const headerTop = async () => (await heading.boundingBox())!.y;
    const composerBottom = async () => {
      const box = (await composer.boundingBox())!;
      return box.y + box.height;
    };

    await expect.poll(headerTop).toBeLessThan(8);
    await expect.poll(async () => Math.abs((await composerBottom()) - 760)).toBeLessThanOrEqual(8);

    await feed.evaluate((el) => { el.scrollTop = 2000; });
    await expect.poll(headerTop).toBeLessThan(8);
    await expect.poll(async () => Math.abs((await composerBottom()) - 760)).toBeLessThanOrEqual(8);

    const documentScroll = await page.evaluate(() => ({
      top: document.scrollingElement?.scrollTop ?? 0,
      height: document.scrollingElement?.scrollHeight ?? 0,
    }));
    expect(documentScroll.top).toBe(0);
    expect(documentScroll.height).toBeLessThanOrEqual(761);
    await expect(page.getByRole("button", { name: "打开项目列表" })).toBeVisible();
  });
});

test.describe("桌面内容列", () => {
  test.use({ viewport: { width: 1280, height: 820 } });

  test("输入区与对话列同宽并居中", async ({ page }) => {
    await login(page);
    await ensureProject(page);
    await newSession(page);
    const column = (await page.getByTestId("composer-column").boundingBox())!;
    const chat = (await page.getByTestId("chat-column").boundingBox())!;
    expect(Math.round(column.width)).toBe(840);
    expect(Math.abs((column.x + column.width / 2) - (chat.x + chat.width / 2))).toBeLessThanOrEqual(3);
  });
});
```

- [ ] **Step 2: 跑测试确认在改动前失败**

Run: `NODE_ENV=production npm run build:client && npx playwright test e2e/mobile-shell.spec.ts`
Expected: 移动端用例 FAIL（标题被顶出屏幕，或页面可滚动）；桌面用例通过

- [ ] **Step 3: 在有改动的工作树上跑，确认通过**

Run: `NODE_ENV=production npm run build:client && npx playwright test e2e/mobile-shell.spec.ts`
Expected: PASS（2 个用例）

若断言里的 8px 容差在真机上不成立，按实测调整容差并在提交信息里写实测值；不要把断言放宽到无法失败的 40px 以上。

- [ ] **Step 4: 提交**

```bash
git add e2e/mobile-shell.spec.ts
git commit -m "test: e2e 覆盖移动端固定壳与桌面内容列"
```

---

### Task 7: e2e 覆盖会话选择回归

**Files:**
- Modify: `e2e/session.spec.ts`
- Test: 同文件

**Interfaces:**
- Consumes: Task 4、5 的行为。
- Produces: 无。

- [ ] **Step 1: 写失败的 e2e**

追加到 `e2e/session.spec.ts`：

```ts
test("后台会话跑完不会抹掉尚未落库的新建会话与草稿", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("长时间任务");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-scroll").getByText("后台运行")).toBeVisible();

  await newSession(page);
  await page.getByLabel("输入消息").fill("还没发的草稿");

  // 后台会话在这段时间里完成并触发 sessionsChanged：侧栏状态点变成「已完成未读」。
  const sessions = page.getByRole("navigation", { name: "项目与会话" });
  await expect(sessions.getByLabel("已完成未读").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel("输入消息")).toHaveValue("还没发的草稿");
  await expect(page.getByText("添加项目或新建会话")).toHaveCount(0);
});

test("清掉本地选择后重开页面落在最近活动的会话上", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("最近活动样例");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-scroll").getByText("流式回复")).toBeVisible({ timeout: 10_000 });

  const { sessions } = await (await page.request.get("/api/sessions")).json() as {
    sessions: Array<{ id: string; title: string }>;
  };
  const latest = sessions[0]!;
  await page.evaluate(() => localStorage.removeItem("m-pi.selectedSessionId"));
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(latest.title);
  await expect(page.getByTestId("chat-scroll")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"))).toBe(latest.id);
});
```

（`sessions[0]` 是服务端按 `last_activity_at DESC` 排的第一条；刚发过消息的会话就是它。）

- [ ] **Step 2: 跑测试确认在改动前失败**

Run: `NODE_ENV=production npm run build:client && npx playwright test e2e/session.spec.ts --grep "抹掉|最近活动"`
Expected: FAIL（新建会话被抹掉、重开后停在兜底页）

- [ ] **Step 3: 在有改动的工作树上跑，确认通过**

Run: `NODE_ENV=production npm run build:client && npx playwright test e2e/session.spec.ts`
Expected: PASS（整个文件，含原有用例）

- [ ] **Step 4: 提交**

```bash
git add e2e/session.spec.ts
git commit -m "test: e2e 覆盖新建会话保留与重开默认选择"
```

---

### Task 8: 文档同步与全量验证

**Files:**
- Modify: `AGENTS.md`（当前状态段）
- Modify: `docs/superpowers/specs/2026-12-02-m-pi-mobile-shell-and-session-selection-design.md`（状态改为「已实现」）

**Interfaces:**
- Consumes: 前七个任务的代码。
- Produces: 无。

- [ ] **Step 1: 写文档**

- `AGENTS.md` 的「当前状态」追加一段：移动端固定壳（会话头贴顶、输入区贴底、安全区、软键盘跟随 `/tmp` 实机未验证）与两个选择修复，指向本设计文档。
- 设计文档首行状态从「三处改动合在一份小设计里」补一句 `状态：已实现（2026-12-02）`。

- [ ] **Step 2: 全量测试**

Run: `NODE_ENV=test npm test`
Expected: 全部通过。已知既存偶发失败：`tests/rpc-process.test.ts` 在全量并发下可能失败，单独跑必须通过（记录在案，不算本次回归）。

- [ ] **Step 3: 全量 e2e**

Run: `NODE_ENV=production npm run build:client && npx playwright test`
Expected: 全部通过；记录失败用例与原因，不得跳过。

- [ ] **Step 4: 生产构建**

Run: `NODE_ENV=production npm run build`
Expected: 成功产出 `dist/`

- [ ] **Step 5: 提交**

```bash
git add AGENTS.md docs/superpowers/specs/2026-12-02-m-pi-mobile-shell-and-session-selection-design.md
git commit -m "docs: 记录移动端固定壳与两个选择修复"
```

---

### Task 9: 新建会话立即选中（回归修复）

**Context:** Task 8 的全量 e2e 在 13 个既有用例上失败：首次加载默认选中后，登录即已打开一个会话，`newSession()` 只等输入框可见就返回（旧会话的输入框一直可见），后续 prompt 发进了旧会话；同时 `createSession` 先 `await loadLists()` 再 `selectSession`，这段时间界面仍停在旧会话。

**Files:**
- Modify: `client/src/store/app.ts`（`createSession` 的选中时序）
- Modify: `e2e/helpers/workspace.ts`（`newSession` 等新会话真正被选中）
- Test: `tests/client/app-store.test.ts`、既有 e2e

**Interfaces:**
- Consumes: `optimisticIds` / `addSession` / `selectSession`（Task 4/5）。
- Produces: `newSession(page)` 返回时，新会话已选中且聊天区显示空会话占位。

- [ ] **Step 1: 单测（先红）** —— `createSession` 在 `loadLists` 尚未 resolve 时就已经把新会话设为选中，并写入 localStorage。
- [ ] **Step 2: 实现** —— `createSession`：POST 成功后先 `addSession` + `selectSession`，再 `await loadLists()`；`loadLists` 的合并与选中逻辑不变。
- [ ] **Step 3: e2e helper** —— `newSession()` 记录点击前的 `localStorage["m-pi.selectedSessionId"]`，点击后轮询到选择变成新值、且聊天区出现「开始新的对话」，再返回。
- [ ] **Step 4: 验证** —— `NODE_ENV=production npm run build:client && npx playwright test e2e/commands.spec.ts e2e/idea-dark.spec.ts e2e/protocol.spec.ts e2e/protocol-throttle.spec.ts`；全绿后重跑 Task 8 的完整矩阵。
