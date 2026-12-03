# m-pi 手机端前端 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在同一个 Web 服务上，为手机浏览器提供一套按触摸重新设计的前端；桌面端行为不变。

**Architecture:** `client/src/` 拆成三层：`core/`（store、协议、投影、可复用叶子组件，两端共用）、`desktop/`（现有界面原样迁入）、`mobile/`（新写的手机壳）。`App.tsx` 启动时按宽度选壳，一次加载内不热切换。手机端不读取任何桌面组件的平台分支。

**Tech Stack:** React 19 + TypeScript + Vite + Tailwind CSS v4 + Zustand；Vitest（jsdom）+ Playwright；无新增运行时依赖。

**Spec:** [docs/superpowers/specs/2026-12-03-m-pi-mobile-frontend-design.md](../specs/2026-12-03-m-pi-mobile-frontend-design.md)

**可点原型:** [docs/superpowers/specs/assets/2026-12-03-m-pi-mobile-prototype.html](../specs/assets/2026-12-03-m-pi-mobile-prototype.html) —— 每个界面的交互基准；实现时以它为准，文字描述与原型冲突时先回到原型确认。

## Global Constraints

- 断点 `768`，只按 `innerWidth` 判断，不读 UA；一次加载内不换壳。
- 手机视口基准 `390×760`，横屏基准 `740×390`；可点目标 ≥ 44×44（视觉可更小，用 padding 撑开）。
- 视觉沿用 `client/src/styles.css` 的 IDEA Dark 变量（`--mpi-*`），不新增配色。
- 不改服务端、WS 协议、会话文件语义；不改 `src/shared/`。
- 共用叶子组件不得出现平台分支（`narrow`、`[@media(hover:none)]`、`innerWidth`）。
- 手机端 Enter 换行，发送只能点按钮。
- 不引入新依赖；不加 PWA / Service Worker。
- 每个 task 结束都要 `npm test` 与 `npm run build:client` 通过。

## Review Focus

1. **软键盘弹出/收起**：`visualViewport` 变高变矮时，输入区必须贴住可见底部，底部 sheet 的按钮不能被键盘挡住。（Task 7、Task 11 各有测试）
2. **超长会话与切换**：>200 条启用虚拟滚动后，切会话要回到底部，上滚后新消息不能把它拽走。（Task 6）
3. **断线与接管**：连接不可用时发送/停止按钮必须禁用且能看出原因，接管后不自动重连。（Task 7）
4. **抽屉关闭后的焦点与 inert**：关闭后焦点回到 `☰`，抽屉内容不可被读屏或 Tab 触达。（Task 4）
5. **图片边界**：超过 4 张、模型不支持图片、撤回后回填草稿，三种情况都要给可见提示。（Task 7）

## File Structure

```
client/src/
  core/
    api.ts socket.ts draft.ts commands.ts image-attach.ts session-images.ts
    chat-rows.ts chat-rebuild.ts chat-disclosure.ts subagent-chips.ts default-writes.ts
    process-activity.ts                     ← 新增：执行卡标题文案
    store/{app.ts,auth.ts,session.ts}
    hooks/{useAppHeight.ts,useAutoScroll.ts,useScrollActivity.ts,useUnread.ts,
           useNotifications.ts,useCollapsedProjects.ts}
    ui/{CopyButton,Markdown,CodeBlock,DiffCard,PathFloat,ImageLightbox,
        ToolCard,ProcessSummary,ChatEntryView,SubagentActivity,ContextRing,ModelList}.tsx
  desktop/
    AppShell.tsx ChatView.tsx VirtualEntries.tsx Composer.tsx CommandPalette.tsx
    SessionHeader.tsx Sidebar.tsx ProjectGroup.tsx SessionRow.tsx ModelPicker.tsx
    ProjectDialog.tsx DirectoryPicker.tsx ExtensionModals.tsx ConfirmDialog.tsx
    EmptyState.tsx TakeoverBanner.tsx DisclosureIcon.tsx LoginPage.tsx
    hooks/useSidebarWidth.ts settings/{SettingsShell,MagpieSettings}.tsx
  mobile/
    MobileShell.tsx Drawer.tsx SessionScreen.tsx ChatFeed.tsx ProcessCard.tsx
    Composer.tsx CommandPalette.tsx ModelSheet.tsx SettingsScreen.tsx MagpieScreen.tsx
    ExtensionSheet.tsx ActionSheet.tsx
    sheets/{ProjectPicker,SessionActions,ProjectActions,InfoSheet}.tsx
    ui/{ComposerDock,SessionRowItem,DrawerProject}.tsx
  platform.ts
  App.tsx
```

---

### Task 1: 目录分层（纯搬迁，零行为变化）

**Files:**
- Create: `client/src/core/`、`client/src/desktop/`（目录）
- Move: 见下方清单
- Modify: 所有受影响文件的相对 import；`tests/client/*` 的 import 路径

迁移清单（`git mv`，内容不改）：

| 从 | 到 |
| --- | --- |
| `lib/{api,socket,draft,commands,image-attach,session-images,chat-rows,chat-rebuild,chat-disclosure,subagent-chips,default-writes}.ts` | `core/` |
| `store/*.ts` | `core/store/` |
| `hooks/{useAppHeight,useAutoScroll,useScrollActivity,useUnread,useNotifications,useCollapsedProjects}.ts` | `core/hooks/` |
| `components/{CopyButton,Markdown,CodeBlock,DiffCard,PathFloat,ImageLightbox,ToolCard,ProcessSummary,ChatEntryView,SubagentActivity}.tsx` | `core/ui/` |
| `components/composer/ContextRing.tsx`、`components/model-picker/ModelList.tsx` | `core/ui/` |
| 其余 `components/**`、`hooks/useSidebarWidth.ts` | `desktop/` |

**Interfaces:**
- Produces: 稳定的三层目录。后续任务只引用 `core/…`、`desktop/…`、`mobile/…`。

- [ ] **Step 1: 用 `git mv` 完成搬迁，保持文件内容不变**

```bash
cd client/src
mkdir -p core/store core/hooks core/ui desktop/hooks desktop/settings mobile
git mv lib/*.ts core/
git mv store/*.ts core/store/
git mv hooks/useAppHeight.ts hooks/useAutoScroll.ts hooks/useScrollActivity.ts \
       hooks/useUnread.ts hooks/useNotifications.ts hooks/useCollapsedProjects.ts core/hooks/
git mv hooks/useSidebarWidth.ts desktop/hooks/
git mv components/CopyButton.tsx components/Markdown.tsx components/CodeBlock.tsx \
       components/DiffCard.tsx components/PathFloat.tsx components/ImageLightbox.tsx \
       components/ToolCard.tsx components/ProcessSummary.tsx components/ChatEntryView.tsx \
       components/SubagentActivity.tsx core/ui/
git mv components/composer/ContextRing.tsx core/ui/
git mv components/model-picker/ModelList.tsx core/ui/
git mv components/settings/*.tsx desktop/settings/
git mv components/*.tsx desktop/
rmdir lib store hooks/components/composer components/model-picker components/settings components
```

- [ ] **Step 2: 批量修正相对 import**

```bash
cd client/src
# core 内部：`../store/x` → `./store/x` 之类由所在层级决定，按报错逐个修
npx tsc -p ../../tsconfig.client.json --noEmit 2>&1 | head -40
```

按 tsc 报错逐个修正，直到 `tsc --noEmit` 无错。约定：同一层用 `./`，跨层用 `../`，`@shared` 保持别名。

- [ ] **Step 3: 修正测试 import 路径**

```bash
cd /home/lwh/agent-work/m-pi
sed -i 's#../../client/src/components/#../../client/src/desktop/#g; s#../../client/src/lib/#../../client/src/core/#g; s#../../client/src/store/#../../client/src/core/store/#g; s#../../client/src/hooks/#../../client/src/core/hooks/#g' tests/client/*.ts tests/client/*.tsx
npx tsc -p tsconfig.json --noEmit 2>&1 | head -20
```

`tests/client/layout.test.tsx` 里的 `SIDEBAR_WIDTH_KEY` 路径改为 `desktop/hooks/useSidebarWidth.js`。

- [ ] **Step 4: 跑全量单测与构建**

Run: `npm test`
Expected: 全绿（与搬迁前同一数量）。

Run: `npm run build:client`
Expected: 构建成功。

- [ ] **Step 5: 提交**

```bash
git add -A client/src tests/client
git commit -m "refactor(client): 分层为 core/desktop，行为不变"
```

---

### Task 2: 平台判定与选壳

**Files:**
- Create: `client/src/platform.ts`
- Create: `client/src/mobile/MobileShell.tsx`（本任务为临时实现，见下）
- Modify: `client/src/App.tsx`

**Interfaces:**
- Produces: `resolvePlatform(width: number): "mobile" | "desktop"`；`<MobileShell />` 无 props。

- [ ] **Step 1: 写失败测试** `tests/client/platform.test.ts`

```ts
import { expect, it } from "vitest";
import { resolvePlatform } from "../../client/src/platform.js";

it("767 及以下归手机，768 及以上归桌面", () => {
  expect(resolvePlatform(767)).toBe("mobile");
  expect(resolvePlatform(768)).toBe("desktop");
  expect(resolvePlatform(390)).toBe("mobile");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/platform.test.ts`
Expected: FAIL，`resolvePlatform is not a function`。

- [ ] **Step 3: 实现 `client/src/platform.ts`**

```ts
export const MOBILE_MAX_WIDTH = 767;

/** 只按宽度判定；一次加载内结果不再变化。 */
export function resolvePlatform(width: number): "mobile" | "desktop" {
  return width <= MOBILE_MAX_WIDTH ? "mobile" : "desktop";
}

export function currentPlatform(): "mobile" | "desktop" {
  return resolvePlatform(window.innerWidth);
}
```

- [ ] **Step 4: `App.tsx` 按判定渲染对应壳**

`App.tsx` 在 authenticated 分支：

```tsx
const platform = useMemo(() => currentPlatform(), []);
return platform === "mobile" ? <MobileShell /> : <AppShell />;
```

`client/src/mobile/MobileShell.tsx` 本任务临时实现为「复用桌面窄屏渲染」，保证行为不变：

```tsx
export function MobileShell() { return <AppShell />; }
```

- [ ] **Step 5: 跑测试**

Run: `npx vitest run tests/client/platform.test.ts tests/client/layout.test.tsx`
Expected: PASS（`layout.test.tsx` 的 390 用例仍然走桌面窄屏分支，行为不变）。

- [ ] **Step 6: 更新 `e2e/idea-dark.spec.ts` 的 390 用例为「手机壳」入口**

把该用例的断言改为针对 `data-testid="mobile-shell"`（本任务先在 `MobileShell` 根节点加这个 testid）。

Run: `npx playwright test e2e/idea-dark.spec.ts`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add client/src/platform.ts client/src/App.tsx client/src/mobile/MobileShell.tsx e2e/idea-dark.spec.ts tests/client/platform.test.ts
git commit -m "feat(client): 按宽度选择手机或桌面壳"
```

---

### Task 3: 手机壳骨架（可视视口 + 顶栏）

**Files:**
- Create: `client/src/mobile/useVisualViewport.ts`
- Modify: `client/src/mobile/MobileShell.tsx`
- Create: `client/src/mobile/SessionScreen.tsx`（本任务只有顶栏与占位）
- Test: `tests/client/mobile/shell.test.tsx`

**Interfaces:**
- Consumes: `core/hooks/useAppHeight.ts` 已把 `--mpi-app-height` / `--mpi-app-top` 写到根元素。
- Produces: `<MobileShell />` 渲染
  ```tsx
  <div data-testid="mobile-shell" style={{ height: "var(--mpi-app-height, 100dvh)" }}>…</div>
  ```
  `<SessionScreen title status onOpenDrawer onSessionActions>{children}</SessionScreen>`

- [ ] **Step 1: 写失败测试** `tests/client/mobile/shell.test.tsx`

```tsx
// @vitest-environment jsdom
it("手机壳跟随可视视口高度，并渲染标题与状态", () => {
  render(<MobileShell />);
  const shell = screen.getByTestId("mobile-shell");
  expect(shell).toHaveStyle({ height: "var(--mpi-app-height, 100dvh)" });
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("m-pi");
  expect(screen.getByRole("button", { name: "打开项目列表" })).toBeInTheDocument();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/shell.test.tsx`
Expected: FAIL，找不到 `mobile-shell`。

- [ ] **Step 3: 实现 `useVisualViewport.ts`**

```ts
export interface VisualViewport { height: number; offsetTop: number }
export function useVisualViewportHeight(): number
```
监听 `visualViewport` 的 `resize`/`scroll` 与 `window` 的 `resize`，返回取整后的高度；没有 `visualViewport` 时回退 `window.innerHeight`。

- [ ] **Step 4: 实现 `MobileShell` 与 `SessionScreen` 顶栏**

`MobileShell`：`fixed inset-0`、`overflow-hidden`、高度取 `var(--mpi-app-height, 100dvh)`，底部 `padding-bottom: env(safe-area-inset-bottom, 0)`。顶栏一行（44px）：`☰`（`aria-label="打开项目列表"`）+ 标题（`h1`，`truncate`）+ 状态（运行中显示 `运行中`，错误显示 `出错`）+ `⋯`（`aria-label="会话操作"`）。

无选中会话时标题显示 `m-pi`。

- [ ] **Step 5: 跑测试**

Run: `npx vitest run tests/client/mobile/shell.test.tsx`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add client/src/mobile tests/client/mobile
git commit -m "feat(mobile): 手机壳骨架与顶栏"
```

---

### Task 4: 抽屉（会话行 / 动作表 / 浮动新建）

**Files:**
- Create: `client/src/mobile/Drawer.tsx`、`client/src/mobile/ActionSheet.tsx`、`client/src/mobile/sheets/{SessionActions,ProjectActions,ProjectPicker}.tsx`
- Modify: `client/src/mobile/MobileShell.tsx`、`client/src/desktop/AppShell.tsx`（删除窄屏分支）
- Test: `tests/client/mobile/drawer.test.tsx`；改写 `e2e/mobile-shell.spec.ts`、删除 `tests/client/layout.test.tsx` 中 390 用例

**Interfaces:**
- Consumes: `useAppStore` 的 `projects`、`sessions`、`selectedSessionId`、`selectSession`、`createSession`、`removeSession`、`renameSession`、`removeProject`、`updateProject`、`createProject`、`needsAction`。
- Produces:
  ```tsx
  <Drawer open onClose onSelectSession={(id)=>void}
          onCreateSessionIn={(path)=>Promise<void>} />
  ```
  `<ActionSheet open title items={[{label, danger?, onSelect}]} onClose />`

- [ ] **Step 1: 写失败测试** `tests/client/mobile/drawer.test.tsx`

```tsx
it("会话行显示标题与状态行，行尾 ⋯ 打开动作表", async () => {
  render(<MobileShell />);
  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  const row = screen.getByRole("button", { name: /加一个导出按钮/ });
  expect(row).toHaveTextContent("运行中");
  fireEvent.click(screen.getByRole("button", { name: "会话操作：加一个导出按钮" }));
  expect(screen.getByRole("dialog", { name: "加一个导出按钮" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "从列表移除" })).toBeInTheDocument();
});

it("浮动新建弹项目列表，选中后在该项目创建会话", async () => {
  ...
  expect(createSession).toHaveBeenCalledWith("/home/me/m-pi");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/drawer.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现抽屉与动作表**

抽屉：`width: min(320px, 84vw)`、遮罩点击关闭、`inert` + `aria-hidden`（关闭时）；关闭后焦点回到 `☰`。
项目行：`▾ 名称 [未读数] ⋯`；会话行两行：`状态点 标题` / `状态词 · 时间` + `需要操作` 徽标；行尾 `⋯`（`aria-label="会话操作：<标题>"`）。
列表底部留 `96px`，浮动 `＋` 固定在右下（`aria-label="新建会话"`）。

- [ ] **Step 4: 删除桌面端窄屏分支**

`desktop/AppShell.tsx`：删掉 `useNarrowScreen`、`narrow` 相关分支与状态（抽屉、遮罩、窄屏打开器、`drawerOpen` 焦点逻辑、`sidebarStyle` 的 narrow 分支、拖宽手柄的 `narrow` 判断）。`desktop/SessionHeader.tsx`：删掉 `narrow` 分支与其 props。

- [ ] **Step 5: 迁移测试**

- `tests/client/layout.test.tsx` 中 390 宽度用例：删除（覆盖已由 `drawer.test.tsx` 与 `shell.test.tsx` 承接）。
- `e2e/mobile-shell.spec.ts`：断言改为新壳的选择器（`mobile-shell`、`打开项目列表`、`新建会话`），4 个用例全部保留但改写。

Run: `npx vitest run tests/client tests/client/mobile`
Expected: PASS。

Run: `npx playwright test e2e/mobile-shell.spec.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -A client/src tests/client e2e
git commit -m "feat(mobile): 抽屉、动作表与浮动新建；移除桌面窄屏分支"
```

---

### Task 5: 执行过程卡与按提问合并的投影

**Files:**
- Create: `client/src/core/process-activity.ts`
- Modify: `client/src/core/chat-rows.ts`（新增导出，不改 `projectChatRows`）
- Test: `tests/client/process-activity.test.ts`、`tests/client/prompt-rows.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // core/process-activity.ts
  export function toolActivity(entry: ChatEntry): string;   // "正在运行 pnpm test" / "正在修改 Composer.tsx"

  // core/chat-rows.ts
  export function projectPromptRows(entries: readonly ChatEntry[], expanded: ReadonlySet<string>): ChatRow[];
  ```
  `ProcessRow` 增加可选 `turnIds?: string[]`，`id` 形如 `process-prompt-<首个 turnId>`。

- [ ] **Step 1: 写失败测试** `tests/client/prompt-rows.test.ts`

```ts
it("一次提问只有一张卡，卡紧跟提问，结论在卡后", () => {
  const rows = projectPromptRows([user("u1", "加个按钮"), turn("t1"), tool("x1", "bash"), turn("t2"), ai("a1", "好了")], new Set());
  expect(rows.map((r) => r.kind === "process" ? `card:${r.toolCount}` : r.entry.type))
    .toEqual(["user", "card:1", "assistant"]);
});

it("中间过渡正文收进卡内，不占主对话", () => {
  const rows = projectPromptRows([user("u1", "x"), turn("t1"), aiTool("a1", "先看看"), turn("t2"), ai("a2", "完成")], new Set());
  expect(rows.filter((r) => r.kind === "entry" && r.entry.type === "assistant").length).toBe(1);
});

it("展开后卡内按时间序包含所有步骤", () => { ... });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/prompt-rows.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `toolActivity`**

`bash` → `正在运行 <command>`；`edit`/`write` → `正在修改 <path>`；其余 → `正在运行 <toolName>`；取不到参数时退回 `正在执行 <toolName>`。路径取 basename，命令截断到 40 字符。

- [ ] **Step 4: 实现 `projectPromptRows`**

按 user 条目切分；每段输出：user 行 → 卡（该段有过程明细时）→ 该段**最后一条** `assistantEnd !== "tool"` 的助手行 → 该段其余 system/compaction/中断行按时间序。卡内的 `turnIds` 收集该段全部 turn id；`progress` 取最后一个运行中工具的 `toolActivity`。

- [ ] **Step 5: 跑测试**

Run: `npx vitest run tests/client/prompt-rows.test.ts tests/client/chat-render.test.tsx`
Expected: PASS（后者用旧的 `projectChatRows`，不受影响）。

- [ ] **Step 6: 提交**

```bash
git add client/src/core tests/client/process-activity.test.ts tests/client/prompt-rows.test.ts
git commit -m "feat(core): 按提问合并的执行过程投影与活动文案"
```

---

### Task 6: 手机对话流（含虚拟滚动与贴底）

**Files:**
- Create: `client/src/mobile/ChatFeed.tsx`、`client/src/mobile/ProcessCard.tsx`
- Modify: `client/src/mobile/SessionScreen.tsx`
- Test: `tests/client/mobile/chat-feed.test.tsx`；改写 `e2e/chat-process.spec.ts` 的 390 用例

**Interfaces:**
- Consumes: `projectPromptRows`、`core/ui/ChatEntryView`（`ChatRowView`）、`useAutoScroll`。
- Produces: `<ChatFeed sessionId entries status … />`，`<ProcessCard row expanded onToggle />`。

- [ ] **Step 1: 写失败测试** `tests/client/mobile/chat-feed.test.tsx`

```tsx
it("运行中只显示一行概括，点开后出现步骤明细", () => {
  render(<ChatFeed sessionId="s1" entries={[user, turnRunning, toolRunning]} expanded={new Set()} onToggle={toggle} />);
  expect(screen.getByRole("button", { name: /执行中/ })).toHaveTextContent("正在运行 pnpm test");
  expect(screen.queryByText("读取 Composer.tsx")).not.toBeInTheDocument();
});

it("完成后卡片收成一行，仍可展开回看", () => { ... expect(screen.getByText("执行完成")) ... });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/chat-feed.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 `ProcessCard`**

收起：`◐ 执行中 · <activity>`（`aria-expanded`）；完成：`✓ 执行完成`（淡色，仍可展开）；开：逐步清单（`✓`/`◐`、命令或路径、失败输出）。不显示步骤计数。

- [ ] **Step 4: 实现 `ChatFeed`**

`useAutoScroll` 复用现有粘底逻辑；`>200` 条时用 `core` 中现有 `VirtualEntries`（若仍在 `desktop/`，本任务一并移到 `core/ui/` 并在两端引用）；`回到底部` 胶囊在非贴底时显示。

- [ ] **Step 5: 迁移测试**

`e2e/chat-process.spec.ts` 的两处 390 用例改写为新壳：`chat-scroll` → `mobile-chat-feed`；断言执行卡一行概括、点开出现步骤。

Run: `npx vitest run tests/client/mobile`
Run: `npx playwright test e2e/chat-process.spec.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -A client/src/mobile tests/client/mobile e2e/chat-process.spec.ts
git commit -m "feat(mobile): 对话流与执行过程卡"
```

---

### Task 7: 输入区（换行 / 发送 / 排队 / 附件）

**Files:**
- Create: `client/src/mobile/Composer.tsx`
- Modify: `client/src/mobile/SessionScreen.tsx`、`client/src/core/ui/ChatEntryView.tsx`（复制按钮移除 `hover:none` 变体）
- Test: `tests/client/mobile/composer.test.tsx`

**Interfaces:**
- Consumes: `useSessionStore.sendMessage / withdrawQueued / promoteQueued / abort / loadModelState`；`core/draft`、`core/image-attach`。
- Produces: `<Composer sessionId status onSend onStop stopStatus connected />`。

- [ ] **Step 1: 写失败测试** `tests/client/mobile/composer.test.tsx`

```tsx
it("Enter 插入换行，不发送", () => {
  const onSend = vi.fn();
  render(<Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={() => {}} />);
  const input = screen.getByRole("textbox", { name: "输入消息" });
  fireEvent.change(input, { target: { value: "第一行" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toContain("第一行");
});

it("点发送才发出，发送后清空", () => { ... fireEvent.click(screen.getByRole("button", { name: "发送" })); expect(onSend).toHaveBeenCalledWith("你好", …) });

it("运行中点排队并显示排队气泡", () => { ... });

it("连接断开时发送与停止都禁用", () => { ... });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/composer.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 `Composer`**

结构：`textarea`（自增高到 160px）+ 工具行（模型 chip、上下文环、📎、`发送 ↑`）。运行中显示 `排队 ↑` 与 `停止 ■`。键盘/可视视口变化时输入区不移动（壳高度已经跟随）。图片上限 4 张、不支持图片的模型禁用 📎 并给提示。

- [ ] **Step 4: 提示与草稿**

草稿按 sessionId 存 `localStorage`（复用 `core/draft`）；撤回排队消息把文字回填到输入框并把焦点放到末尾。

- [ ] **Step 5: 跑测试**

Run: `npx vitest run tests/client/mobile/composer.test.tsx tests/client/queued-messages.test.tsx`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -A client/src/mobile tests/client/mobile client/src/core/ui/ChatEntryView.tsx
git commit -m "feat(mobile): 输入区（Enter 换行、按钮发送、排队与附件）"
```

---

### Task 8: 命令面板

**Files:**
- Create: `client/src/mobile/CommandPalette.tsx`
- Modify: `client/src/mobile/Composer.tsx`
- Test: `tests/client/mobile/palette.test.tsx`；改写 `e2e/commands.spec.ts` 的 390 用例

**Interfaces:**
- Consumes: `core/commands` 的 `filterCommands`、`groupCommands`、`readRecentCommands`、`routeInput`。
- Produces: `<MobileCommandPalette commands query onPick onClose />`，面板贴输入区上方、`max-height: 45%`。

- [ ] **Step 1: 写失败测试** `tests/client/mobile/palette.test.tsx`

```tsx
it("输入 / 时浮出面板，点选插入命令", async () => {
  ...
  fireEvent.change(input, { target: { value: "/" } });
  expect(screen.getByRole("listbox", { name: "命令面板" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /\/new/ }));
  expect(input).toHaveValue("/new ");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/palette.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现面板**

只在行首 `/` token 内显示；点选/触摸确认（不做键盘上下选）；分组与最近使用沿用 `core/commands`。

- [ ] **Step 4: 迁移 390 e2e**

`e2e/commands.spec.ts` 中 390×150 用例改为手机壳选择器，验证面板在可视区内。

Run: `npx playwright test e2e/commands.spec.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A client/src/mobile tests/client/mobile e2e/commands.spec.ts
git commit -m "feat(mobile): 命令面板"
```

---

### Task 9: 模型选择器 sheet

**Files:**
- Create: `client/src/mobile/ModelSheet.tsx`
- Modify: `client/src/desktop/ModelPicker.tsx`（删除窄屏分支与 `narrow` 相关代码）
- Test: `tests/client/mobile/model-sheet.test.tsx`

**Interfaces:**
- Consumes: `useSessionStore.modelStates / loadModelState / setModel / setThinkingLevel`。
- Produces: `<ModelSheet sessionId onClose />`。

- [ ] **Step 1: 写失败测试**

```tsx
it("思考强度是 chips，模型是可搜索列表", () => {
  render(<ModelSheet sessionId="s1" onClose={() => {}} />);
  expect(screen.getByRole("button", { name: "high" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(screen.getByPlaceholderText("搜索模型"), { target: { value: "opus" } });
  expect(screen.queryByText("claude-sonnet-4.5")).not.toBeInTheDocument();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/model-sheet.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 `ModelSheet`**

单页滚动：chips（当前模型不支持思考时整行隐藏）→ 搜索框（点击才聚焦）→ 分组模型列表（当前项 ✓）→ 新会话默认（`设为默认` / `跟随 pi`）。点模型生效并关闭；点 chip 生效并保持打开。

- [ ] **Step 4: 删除桌面窄屏分支**

`desktop/ModelPicker.tsx`：删掉 `NARROW_BREAKPOINT`、`narrow`、底部 sheet 分支、`model-sheet-backdrop`。
`tests/client/model-picker.test.tsx` 中 390 用例删除（覆盖由 `model-sheet.test.tsx` 承接）。

Run: `npx vitest run tests/client mobile 2>/dev/null || npx vitest run tests/client`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A client/src tests/client
git commit -m "feat(mobile): 模型选择器 sheet；移除桌面窄屏分支"
```

---

### Task 10: 设置页与 magpie 嵌入页

**Files:**
- Create: `client/src/mobile/SettingsScreen.tsx`、`client/src/mobile/MagpieScreen.tsx`、`client/src/mobile/sheets/InfoSheet.tsx`
- Modify: `client/src/mobile/MobileShell.tsx`（`view` 状态：`sessions | settings | magpie`）、`client/src/desktop/settings/*`（删除 `narrow`）
- Test: `tests/client/mobile/settings.test.tsx`；改写 `e2e/magpie.spec.ts` 的 390 用例

**Interfaces:**
- Consumes: `core/api` 的 `fetchMagpieStatus`、`core/store/auth` 的 `signOut`。
- Produces: `<SettingsScreen onBack onOpenMagpie />`、`<MagpieScreen onBack />`。

- [ ] **Step 1: 写失败测试**

```tsx
it("设置页分三组：模型、账号、关于", () => { ... expect(await screen.findByText("退出登录")) ... });
it("退出登录需要二次确认，确认后调用 signOut", () => { ... });
it("进入模型与供应商后顶部只有返回和 ⓘ", () => {
  expect(screen.getByRole("button", { name: "关于这个页面" })).toBeInTheDocument();
  expect(screen.queryByText(/Callback URL/)).not.toBeInTheDocument();   // 说明收进 ⓘ
  fireEvent.click(screen.getByRole("button", { name: "关于这个页面" }));
  expect(screen.getByText(/Callback URL/)).toBeInTheDocument();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/settings.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现设置页**

分组：模型（模型与供应商 / 新会话默认模型）、账号（退出登录 → 确认 sheet → `signOut()`）、关于（版本）。整屏替换，不是 sheet。

- [ ] **Step 4: 实现 magpie 页**

顶部 `← 设置` + 标题 + `ⓘ`；iframe 撑满剩余高度；未配置时显示空态卡片（`查看配置方法` 打开 `InfoSheet`）。`InfoSheet` 按当前状态只渲染相关说明（Callback URL / 新模型需重连 / 既有供应商 / 配置方法）。

- [ ] **Step 5: 删除桌面设置页的 `narrow` 分支并迁移测试**

`desktop/settings/SettingsShell.tsx`、`MagpieSettings.tsx` 去掉 `narrow` prop 与窄屏布局。
`tests/client/settings-mobile.test.tsx`、`settings-shell.test.tsx`、`settings-magpie.test.tsx` 的 390 用例删除（覆盖由 `settings.test.tsx` 承接）。
`e2e/magpie.spec.ts` 的窄屏用例改写为新壳选择器。

Run: `npx vitest run tests/client`
Run: `npx playwright test e2e/magpie.spec.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add -A client/src tests/client e2e/magpie.spec.ts
git commit -m "feat(mobile): 设置页与 magpie 嵌入页（提示收进 ⓘ）"
```

---

### Task 11: 扩展弹窗改为底部 sheet

**Files:**
- Create: `client/src/mobile/ExtensionSheet.tsx`
- Modify: `client/src/mobile/MobileShell.tsx`
- Test: `tests/client/mobile/extension-sheet.test.tsx`

**Interfaces:**
- Consumes: `view.pendingExtensions`、`useSessionStore.sendExtensionResponse`、`connection`。
- Produces: `<ExtensionSheet requests onRespond connection />`；四种 `kind`：`confirm | select | input | editor`。

- [ ] **Step 1: 写失败测试**

```tsx
it("confirm 的按钮固定在 sheet 底部，取消回 null", () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[{ requestId: "r1", kind: "confirm", message: "删除 dist？" }]} onRespond={onRespond} />);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onRespond).toHaveBeenCalledWith("r1", null);
});

it("可视视口缩到 400px 时，提交按钮仍在可视区内", () => {
  Object.defineProperty(window, "visualViewport", { value: { height: 400, offsetTop: 0 }, configurable: true });
  ...
  const box = screen.getByRole("button", { name: "提交" }).getBoundingClientRect();
  expect(box.bottom).toBeLessThanOrEqual(400);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/client/mobile/extension-sheet.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 `ExtensionSheet`**

`max-height: 85%`；操作区 `position: sticky; bottom: 0`；`editor` 用可滚动文本域；键盘弹出时 sheet 底边跟随 `visualViewport`；已回答禁用按钮，连接未就绪允许重试。

- [ ] **Step 4: 接入手机壳并跑测试**

Run: `npx vitest run tests/client/mobile tests/client/extension-modals.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A client/src/mobile tests/client/mobile
git commit -m "feat(mobile): 扩展弹窗改为底部 sheet"
```

---

### Task 12: 收尾（图片 / 路径 / diff / 子代理提示 / 文档）

**Files:**
- Modify: `client/src/mobile/{ChatFeed,SessionScreen,Composer}.tsx`、`client/src/core/ui/{ImageLightbox,PathFloat,DiffCard,ChatEntryView}.tsx`
- Modify: `AGENTS.md`、`docs/superpowers/specs/2026-12-03-m-pi-mobile-frontend-design.md`
- Test: `tests/client/mobile/media.test.tsx`、`tests/client/mobile/subagents.test.tsx`

**Interfaces:**
- Consumes: `core/ui` 的叶子组件，按 props 传入打开方式（不再读 `hover`/`narrow`）。

- [ ] **Step 1: 写失败测试**

```tsx
it("手机端复制按钮常显且不溢出屏幕", () => { ... expect(getComputedStyle(button).opacity).toBe("1") ... });
it("子代理提示行显示数量，点开展开名字", () => { ... });
it("图片点击后全屏预览，点背景关闭", () => { ... });
```

- [ ] **Step 2: 实现并从共用组件里清除平台分支**

删掉 `core/ui/ChatEntryView.tsx` 里的 `[@media(hover:none)]` 与复制按钮的外置定位；复制按钮改由外壳决定常显。`styles.css` 保留主题与滚动样式，删除不再使用的 `narrow` 相关规则（若有）。

- [ ] **Step 3: 文档同步**

`AGENTS.md` 更新「当前状态」段落：手机端已按独立壳实现、桌面端窄屏分支已移除、断点与选壳方式。设计文档状态改为「已实现」并记录与设计的偏差。

- [ ] **Step 4: 全量回归**

Run: `npm test`
Run: `npm run build:client`
Run: `npx playwright test`
Expected: 全部通过；手机用例覆盖抽屉、对话流、输入区、模型、设置、扩展弹窗。

- [ ] **Step 5: 真机清单（手工，记录结果到文档）**

iOS Safari 与 Android Chrome 各过一遍：登录 → 抽屉 → 新建会话 → 发消息（含换行）→ 运行中排队 → 执行卡展开 → 模型切换 → 设置 → 退出登录。记录软键盘、安全区、旋转三项的实际表现。

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(mobile): 收尾图片、路径、diff、子代理提示与文档同步"
```

---

## Self-Review

- **Spec coverage:** 结构（Task 1–2）、抽屉与动作表（4）、浮动新建（4）、会话头（3）、执行卡与投影（5）、对话流（6）、输入区（7）、命令面板（8）、模型选择器（9）、设置与 magpie（10）、扩展弹窗（11）、图片/路径/diff/子代理（12）、测试策略（每个 task 的迁移步骤 + Task 12 回归）。设计文档第 4.2 节「删除旧窄屏代码与改写窄屏测试」分散在 Task 4/9/10/12 中执行。
- **占位符扫描:** 无 `TBD`；每个实现步骤都给了签名或结构，未把实现原文抄进计划。
- **类型一致性:** `projectPromptRows`、`toolActivity`、`ProcessRow.turnIds` 在 Task 5 定义，Task 6 只引用；`resolvePlatform` 在 Task 2 定义，后续不再重定义。
- **Review Focus 覆盖:** 键盘（Task 7、11）、长会话（Task 6）、断线（Task 7）、抽屉焦点（Task 4）、图片边界（Task 7）。
