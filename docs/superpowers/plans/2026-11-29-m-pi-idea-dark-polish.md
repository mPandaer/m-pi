# m-pi IDEA Dark 界面微调 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将确认过的 IDEA Dark 配色、项目折叠提示和横竖滚动条行为落到 m-pi 主界面。

**Architecture:** 在现有 React 组件上应用局部色板和滚动样式。浏览器继续负责滚动与滑块拖动，React 只在两处竖滚容器记录短暂的滚动态。现有聊天滚动节点仍由自动贴底和虚拟列表共用。

**Tech Stack:** React 19、TypeScript、Tailwind CSS 4、Vitest、Playwright。

**Spec:** [m-pi 主界面 IDEA Dark 样式微调](../specs/2026-11-29-m-pi-idea-dark-polish-design.md)。实现前阅读设计和其中链接的原型。

## Global Constraints

- 对话背景 `#1e1f22`，侧栏 `#2b2d30`，常规边框 `#393b40`，正文 `#bcbec4`，选中会话 `#2e436e`。运行中、未读和已读继续用蓝、琥珀、灰区分。
- 保留原生滚轮、触控、键盘和滑块拖动。竖条按需显现，横条在块内有溢出时显示。高对比度和系统滚动条覆盖设置下保留原生可操作性。
- 沿用侧栏宽度 `200–420px`、窄屏断点 `768px` 和现有持久化键。沿用 `useAutoScroll`、`VIRTUAL_THRESHOLD = 200` 以及现有会话交互和后端契约。
- 原型右上角的滚动对比开关仅用于预览。正式页面只提供已确认的默认策略。沿用现有依赖，范围限于会话主界面。
- 从 m-pi 项目根目录执行命令。记录 Chromium 与 Firefox 的验证结果。任务结束时记录回归结果，只有用户授权提交时才按任务分别提交。

## Review Focus

- 长项目名或会话名挤占侧栏宽度时，标题可截断，`+` 仍可独立操作。任务 1。
- 从一个会话切到另一个会话后，旧滚动态计时器不能修改新滚动节点。任务 3。
- 选区内的横滚不能改变对话贴底状态，尤其是打开输出卡片后用键盘翻看长行。任务 2、3。
- 无悬停的触屏和无自定义滚动条的浏览器须可滚动，窄屏整页宽度稳定。任务 2、3。
- 强制色模式启用时可看到原生滑块与键盘焦点。任务 3。

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `client/src/styles.css` | `.mpi-workspace` 主题变量、折叠提示样式和横竖滚动样式 |
| `AppShell.tsx`、`Sidebar.tsx`、`ProjectGroup.tsx`、`SessionRow.tsx` | 主框架、侧栏层级和状态样式，保留现有按钮与抽屉行为 |
| `DisclosureIcon.tsx` | 项目和工具卡片共用的装饰性线形箭头 |
| `SessionHeader.tsx`、`ChatEntryView.tsx`、`Composer.tsx`、`ToolCard.tsx`、`CodeBlock.tsx`、`DiffCard.tsx`、`Markdown.tsx` | 会话内表面与内容层级，内容块自有的横滚容器 |
| `client/src/hooks/useScrollActivity.ts`、`ChatView.tsx` | 统一短暂滚动态并应用到原有竖滚节点，后者保留现有滚动引用 |
| `tests/client/sidebar.test.tsx`、`tests/client/chat-render.test.tsx`、`tests/client/scroll.test.tsx` | 侧栏、内容结构、滚动态以及贴底回归 |
| `e2e/server.ts`、`e2e/session.spec.ts`、`e2e/idea-dark.spec.ts` | 扩展假 pi 样例、共用现有登录和建会话流程、验证真实浏览器布局 |

组件路径均在 `client/src/components/` 下。任务 1 提供色板和折叠图标，任务 2 与任务 3 分别接入内容横滚和两栏竖滚。

---

### Task 1: 主界面色板、项目层级与折叠

**Files:** 修改 `client/src/styles.css` 与 `client/src/components/{AppShell,Sidebar,ProjectGroup,SessionRow,SessionHeader,ChatEntryView,Composer,ToolCard}.tsx`。新建 `client/src/components/DisclosureIcon.tsx`。测试 `tests/client/{sidebar,layout,chat-render,composer}.test.tsx`。

**Interfaces:** `DisclosureIcon(): React.JSX.Element` 输出 `aria-hidden="true"`、`focusable="false"` 的 SVG，类名 `mpi-disclosure`。CSS 在 `.mpi-workspace` 提供 `--mpi-canvas`、`--mpi-sidebar`、`--mpi-border`、`--mpi-text`、`--mpi-selected` 与 `--mpi-surface`、`--mpi-raised`、`--mpi-muted`。项目按钮使用现有 `aria-expanded`，工具卡片使用现有 `details[open]`。

- [ ] **补结构测试。** 在 `sidebar.test.tsx` 渲染一个长名称项目和长标题会话，使用现有 `Sidebar` props，给一个 id 传 `selectedId`，给 `onToggleProject` 和 `onNewSession` 传 `vi.fn()`。按 Tab 将焦点移入项目按钮后按 Enter，断言折叠回调收到项目路径。单击 `+` 后仅新增回调收到同一路径。用 `within` 在项目名按钮查找装饰图标，并验证当前会话语义。

  ```tsx
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle.querySelector("svg.mpi-disclosure")).toHaveAttribute("aria-hidden", "true");
  expect(selected).toHaveAttribute("aria-current", "true");
  expect(onToggleProject).toHaveBeenCalledTimes(1);
  expect(onNewSession).toHaveBeenCalledExactlyOnceWith(project.path);
  ```

- [ ] **确认红灯。** `npm test -- tests/client/sidebar.test.tsx`。新增用例在项目按钮缺少 `svg.mpi-disclosure` 时失败。
- [ ] **实现。** 在 `AppShell` 根节点挂 `.mpi-workspace`。在 `styles.css` 按全局约束为五个核心变量取值，表面、抬高表面、次要文字分别取 `#25262a`、`#303236`、`#a6a8ad`。替换同一表面原有 Tailwind 背景、文本或边框类，避免同属性竞争。主界面应用中性深灰、清晰焦点轮廓与克制的蓝色交互状态，沿用已确认原型的字号层级和紧凑行距。侧栏容器保留 `min-w-0`、截断和 `+` 的 `shrink-0`。长标题保留原有无障碍名称。项目行增加文件夹图标，列表增加缩进引导线。线形箭头用 `aria-expanded="true"` 或 `details[open] > summary` 顺时针旋转 90°，隐藏默认 `summary` 标记并尊重 `prefers-reduced-motion`。保留状态点、右键菜单和输入区的所有事件绑定。折叠、抽屉与分隔条的持久化验证复用 `layout.test.tsx`。
- [ ] **确认绿灯。** `npm test -- tests/client/sidebar.test.tsx tests/client/layout.test.tsx tests/client/chat-render.test.tsx tests/client/composer.test.tsx`。上述测试全部通过。任务 3 在浏览器里验证真实箭头方向、颜色和截断布局。

### Task 2: 代码、日志、diff 与表格横滚

**Files:** 修改 `client/src/styles.css`、`client/src/components/{Markdown,CodeBlock,DiffCard,ToolCard}.tsx`、`tests/client/chat-render.test.tsx`、`e2e/server.ts` 和 `e2e/session.spec.ts`。新建 `e2e/idea-dark.spec.ts`，以及 `e2e/helpers/workspace.ts` 用于复用会话 setup。将已有 `login(page: Page): Promise<void>`、`ensureProject(page: Page): Promise<void>` 和 `newSession` 从 `e2e/session.spec.ts` 移到 helper 并导出。`newSession(page: Page, projectName?: string): Promise<void>` 默认使用原来的项目名，长名称测试传入替换后的项目名。登录成功后等待 `main` 可见，窄屏用例随后显式点击 `打开项目列表`，再检查导览区并建会话。`markAllRead` 仍在原文件。

**Interfaces:** 消费 `.mpi-workspace` 色板。现有 `overflow-x-auto` 节点共用 `.mpi-scroll-x`，在需支持键盘滚动的块上加 `tabIndex={0}`、`role="region"` 和按类型区分的可访问名称，例如 `代码`、`命令输出`、`错误输出`、`代码差异`、`表格`。假 pi 增加精确匹配 `滚动样式样例` 的场景，置于通用 prompt 步骤前。回复按正常事件路径发出短代码、长代码、宽 Markdown 表格、长单行 bash stdout 和长单行 edit diff。

- [ ] **补横滚测试。** 在 `chat-render.test.tsx` 用现有 Markdown 与工具 fixtures 渲染代码、表格、bash 与 diff，断言类名和焦点。新建浏览器用例，在 390px 窄屏先用抽屉建立会话，发送 `滚动样式样例`，展开 bash 与 edit，逐个检查长块和短代码。用 DOM 尺寸验证真实溢出，通过聚焦 `代码` 长块并按 `ArrowRight` 验证原生键盘横向滚动。比较滚动前后的对话区 `scrollTop`，并检查页面和对话区自身没有横向溢出。

  ```ts
  await expect(longCode).toHaveClass(/\bmpi-scroll-x\b/);
  await expect(longCode).toHaveAttribute("tabindex", "0");
  expect(await longCode.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await shortCode.evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true);
  await longCode.focus();
  const before = await feed.evaluate(el => el.scrollTop);
  await longCode.press("ArrowRight");
  await expect.poll(() => longCode.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  expect(await feed.evaluate(el => el.scrollTop)).toBe(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  ```

- [ ] **确认红灯。** 先加入测试用假 pi 场景与 setup helper，再运行 `npm test -- tests/client/chat-render.test.tsx` 与 `npm run test:e2e -- e2e/idea-dark.spec.ts`。用现有代码块或工具内容定位目标。新增断言应在缺少 `.mpi-scroll-x` 或横滚焦点入口时失败。
- [ ] **实现。** 在各现有局部溢出节点加 `.mpi-scroll-x` 和焦点属性。保留代码、diff 和 stdout 的空白与行结构，表格尺寸给外层滚动容器约束。给内层滚动容器 `min-width: 0` 和 `max-width: 100%`，以测得的横向溢出为准修正内容宽度。折叠工具的标题与复制操作留在滚动区外。保留 Shiki 和复制逻辑。横条仅在溢出时出现，参考原型用 `#61636a`，交互时提高对比度。`scrollbar-color` 和 `scrollbar-width` 提供标准样式。在支持 `::-webkit-scrollbar` 时先将两属性置回 `auto`，使圆角和透明边距能生效。绘制原生滚动条以外的布局约束应保持在容器上。
- [ ] **确认绿灯。** 重跑上述两条命令。Chromium 键盘横滚通过。短代码、宽表格、长日志与 diff 的几何断言全部通过。任务 3 补测经典横滑块拖动和触控。

### Task 3: 左右独立竖滚与浏览器验证

**Files:** 新建 `client/src/hooks/useScrollActivity.ts`。修改 `client/src/styles.css`、`client/src/components/{Sidebar,ChatView}.tsx`、`tests/client/scroll.test.tsx`、`e2e/{server,idea-dark.spec}.ts`。

**Interfaces:** `useScrollActivity<T extends HTMLElement>(ref: React.RefObject<T | null>, scopeKey?: string): React.UIEventHandler<T>` 返回供现有竖滚节点使用的 `onScroll`。事件后由 hook 在节点标记 `data-scroll-active`，连续 `600ms` 无新滚动后移除。两处容器使用 `.mpi-scroll-y`、`tabIndex={0}` 和命名区域，名称分别为 `会话列表` 与 `对话记录`。新增 `data-testid="sidebar-scroll"`，保留 `data-testid="chat-scroll"`。`ChatView` 使用现有 `scrollRef` 并传 `sessionId` 作为 `scopeKey`。`Sidebar` 使用自己的列表 ref。

- [ ] **补竖滚测试。** 在 `scroll.test.tsx` 使用 `vi.useFakeTimers()`、`act` 和一个条件渲染的测试滚动节点。模拟两次滚动，间隔 500ms，断言第二次重置计时。另测同一节点换 `scopeKey` 和条件渲染替换节点，断言旧标记立刻清除，推进旧计时器后新滚动标记仍在。增加同一个 `ChatView` 实例从快照错配到匹配的 rerender 测试，断言错配时无滚动区，恢复后能显示新内容。复用现有 200/201 条、向上读、收到新消息与回到底部的断言。

  ```tsx
  fireEvent.scroll(first);
  expect(first).toHaveAttribute("data-scroll-active");
  act(() => vi.advanceTimersByTime(500));
  fireEvent.scroll(first);
  act(() => vi.advanceTimersByTime(599));
  expect(first).toHaveAttribute("data-scroll-active");
  act(() => vi.advanceTimersByTime(1));
  expect(first).not.toHaveAttribute("data-scroll-active");
  ```

  在 `idea-dark.spec.ts` 新增桌面用例。对 `GET /api/projects` 回包的测试项目只替换显示名为长字符串，保留项目路径。在 `GET /api/sessions` 成功回包中追加 35 个同项目、唯一 id 的已读样例。假 pi 新增 `长对话滚动样例`，按现有 `message_end` 格式发送 205 条带唯一文本的助手消息。等待 `virtual-entries` 挂载和两栏实测溢出后，分别滚动两栏，并断言非操控栏的 `scrollTop` 保持原值。点 `回到底部` 后确认 `scrollHeight - scrollTop - clientHeight < 24`。在点击两栏以外并移走鼠标后，检查 `data-scroll-active` 自动清除，显隐前后同一栏的 `clientWidth` 相等。在 Chromium 读取 `::-webkit-scrollbar-thumb` 的背景色，比较空闲透明与悬停、键盘焦点时的非透明状态。Firefox 检查 `scrollbar-color` 的等效状态。键盘依次折叠、展开项目，检查 SVG 从朝右到旋转 90°。用现有分隔条键盘控制将侧栏缩到 200px，断言 `+` 的边界仍在侧栏内。用 `toHaveCSS` 检查选中底色 `rgb(46, 67, 110)`。另用 Chromium 启用 `forcedColors: "active"`，检查竖条和横条的 `scrollbar-width`、`scrollbar-color` 均为 `auto`，且键盘焦点轮廓可见。
- [ ] **确认红灯。** `npm test -- tests/client/scroll.test.tsx` 与 `npm run test:e2e -- e2e/idea-dark.spec.ts`。新增用例因 hook 缺失、测试目标没有滚动态或缺少竖滚样式失败。
- [ ] **实现。** 将 hook 接到 `Sidebar`、`ChatView` 的现有竖滚节点。用 ref 管理最近节点与计时器，仅当 `event.target === event.currentTarget` 时处理。每次提交时比较实际节点与上一节点，在换节点或 `scopeKey` 变化时清除旧标记和计时器，卸载时同样清理。把 `ChatView` 的 `handleOpenPath` 移到快照错配提前返回之前，让所有 hook 都在门控前执行。普通模式下用透明 thumb 和 `scrollbar-gutter: stable` 保持宽度，在可悬停设备的 `:hover`、键盘焦点和 `data-scroll-active` 状态下着色。有触屏滚动时由同一个计时器控制反馈。把横竖轨道的定制均限定在 `forced-colors: none`，使强制色模式由浏览器绘制原生滑块。
- [ ] **确认绿灯。** 重跑竖滚测试和横滚浏览器用例，确认两栏独立、停滚隐藏、布局不跳动、强制色焦点和虚拟列表贴底。Playwright Chromium 有 `--hide-scrollbars` 默认参数。在专门验证可见滑块的 Chromium 用例通过 `launchOptions.ignoreDefaultArgs` 移除它，拖动前检查滚动条的实际槽宽。Firefox 可用 `npx playwright install firefox` 准备，使用 `npm run test:e2e -- e2e/idea-dark.spec.ts --browser=firefox` 检查几何、键盘与标准滚动属性，避免对 Firefox 读取 Chromium 专用伪元素。缺少系统依赖或设备时记录未验项目。
- [ ] **验收与回归。** 手动在桌面 Chromium 与 Firefox 查验竖条显隐、横条可发现性和滑块拖动。用触屏设备在窄屏横滑长代码或日志，确认对话仍可纵滑，且整页宽度稳定。运行 `npm run build && npm test && npm run test:e2e`，记录命令和结果。验收记录补入 `docs/acceptance.md`，实现中发现影响用户的差异时同步补充设计文档。
