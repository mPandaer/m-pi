# m-pi 手机浏览器适配 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** 让手机浏览器访问现有服务，完成从登录、管理项目到聊天、查看设置和响应扩展弹窗的操作。

**Architecture** 共享现有页面组件和 IDEA Dark 主题。工作区、输入区和弹窗以可视视口为尺寸依据，项目抽屉、设置导航及宽内容使用各自的滚动容器。

**Tech Stack** React 19、TypeScript、Vite、Tailwind CSS、Vitest、Playwright。

**Spec** [对话与手机浏览器设计](../specs/2026-11-29-m-pi-chat-process-mobile-design.md)。聊天分组和桌面居中见 [对话执行过程计划](2026-11-29-m-pi-chat-process.md)。

## Global Constraints

- 手机访问同一 Web 服务，沿用现有访问边界、登录和单连接接管。
- 页面和组件沿用 IDEA Dark 变量。主要操作有触屏入口，图标有可访问名称。
- 验证 `320px` 与约 `390px` 的窄屏，保留桌面交互。宽代码、表格、日志与 diff 在内容区域内横滚。
- 两端分别记录 iOS Safari 和 Android Chrome 真机验收结果。

## Review Focus

- 横屏或键盘把可视高度大幅压缩时，发送区保持可见。任务 1 模拟高度变化并检查几何位置。
- 抽屉菜单关闭后，焦点回到可见入口。任务 2 固定触屏及键盘路径。
- 长扩展表单在键盘开启时仍能确认和取消。任务 2 加入长编辑表单用例。
- 设置窄屏下返回列表再切回时，仍遵循现有草稿规则。任务 3 固定未保存编辑用例。
- 在非安全 HTTP 上复制时，验证真实内容或可见失败反馈。任务 4 固定失败路径与真机剪贴板检查。

---

### 任务 1：浏览器可视视口与聊天输入

**文件** `client/src/hooks/useVisibleViewport.ts`（新增）、`client/src/components/{AppShell,ChatView,Composer,CommandPalette,ModelPicker,LoginPage}.tsx`、`client/src/styles.css`、`client/index.html`、`tests/client/composer.test.tsx`、`e2e/mobile.spec.ts`（新增）。

**接口** `useVisibleViewport(): { width: number; height: number; offsetTop: number; offsetLeft: number }`。首选 `window.visualViewport`，回退到 `window.innerWidth`、`window.innerHeight` 与零偏移。工作区和浮层共用这组尺寸。

- [ ] 在 `390px` 视口测试多行输入、模拟可视高度缩至 `360px` 以及横屏高度缩短。断言发送按钮位于可视区域内，命令面板和模型列表仍可滚动及点选。中文合成期间 `Enter` 的发送次数为零，点击发送后为一。`320px` 检查页面水平溢出为零。
- [ ] 运行 `npm test -- tests/client/composer.test.tsx` 和 `npm run test:e2e -- e2e/mobile.spec.ts`，确认新视口断言失败。
- [ ] 监听可视视口的 `resize` 和 `scroll`，清理监听器，并保留 `100dvh` 布局回退。工作区与弹出选择器使用同一可见矩形。输入区预留底部安全区，键盘期间约束输入区与面板高度，剩余内容依然可滚动。窄屏输入保留中文 IME 保护及触屏发送入口。
- [ ] 重跑目标测试和 `npm test -- tests/client/model-picker.test.tsx tests/client/command-palette.test.tsx tests/client/login.test.tsx`，确认通过。提交 `fix: keep chat controls inside the mobile viewport`。

### 任务 2：触屏入口与受限高度的弹窗

**文件** `client/src/components/{AppShell,Sidebar,ProjectGroup,SessionRow,SessionHeader,ProjectDialog,DirectoryPicker,ExtensionModals,ConfirmDialog,PathFloat}.tsx`、`client/src/styles.css`、`tests/client/sidebar.test.tsx`、`tests/client/extension-modals.test.tsx`、`e2e/mobile.spec.ts`。

**接口** 项目和会话复用现有菜单动作与回调，增加可访问名称为「项目操作」和「会话操作」的触屏入口。在表单与弹窗中复用任务 1 的可视矩形。

- [ ] 在 `320px` 测试打开抽屉、从操作图标进入项目与会话菜单、选择会话和关闭返回焦点。另加载长扩展编辑弹窗，模拟 `360px` 可视高度后验证滚动能到达输入内容，确认和取消可点击。目录选择长路径及确认弹窗也在窄屏可读。
- [ ] 运行 `npm test -- tests/client/sidebar.test.tsx tests/client/extension-modals.test.tsx` 及 `npm run test:e2e -- e2e/mobile.spec.ts`，确认现有触屏或弹窗断言失败。
- [ ] 给既有菜单增加可见图标入口，复用鼠标和键盘动作，保留确认流程。在移动会话头为状态和操作分配宽度，允许标题与路径收缩。弹窗的内容区在可视区域内滚动并保留可达的操作区，关闭后恢复至可见入口。
- [ ] 运行目标测试及 `npm test -- tests/client/layout.test.tsx tests/client/project-dialog.test.tsx tests/client/session-header.test.tsx`，确认通过。提交 `feat: make project actions and dialogs usable by touch`。

### 任务 3：窄屏单列设置

**文件** `client/src/components/settings/{SettingsShell,ProviderSettings,ProviderList,ProviderDetail,ProviderForm,ModelRow,AdvancedJson,BackupList,TakeoverDialog}.tsx`、`tests/client/settings-shell.test.tsx`、`e2e/mobile.spec.ts`、`e2e/providers.spec.ts`。

**接口** `ProviderSettings` 复用现有供应商选中状态、草稿和保存逻辑。窄屏以列表与详情分步展示，导航提供「返回供应商」和「返回会话」。

- [ ] 在 `320px` 测试打开设置、选中供应商、编辑模型项、返回列表并按既有规则处理草稿，再返回聊天。断言主页面没有横滚，长名称与字段区域仍可读。桌面保留现有并排界面。
- [ ] 运行 `npm test -- tests/client/settings-shell.test.tsx` 与 `npm run test:e2e -- e2e/mobile.spec.ts e2e/providers.spec.ts`，确认窄屏用例失败。
- [ ] 在设置使用单列布局和可见返回入口。沿用现有编辑实例及草稿变化规则。表单长字段、备份列表和 Advanced JSON 等内容约束在自己的滚动区域，接管弹窗使用任务 1 的可见高度。
- [ ] 重跑目标测试，确认通过。提交 `feat: fit provider settings on narrow screens`。

### 任务 4：全站检查与真机记录

**文件** `client/src/components/{CopyButton,CodeBlock,Markdown,DiffCard,ToolCard}.tsx`、`e2e/mobile.spec.ts`、`docs/acceptance.md`、`docs/superpowers/specs/2026-11-22-m-pi-goals.md`。

**接口** 复用 `CopyButton` 和 `.mpi-scroll-x`。复制成功反馈对勾及读屏状态。Clipboard API 不可用时尝试现有降级，失败时显示「复制失败，请手动选择」。

- [ ] 用端到端用例验证 `320px` 和 `390px` 下登录、项目、会话、宽正文和设置不出现整页横滚。宽表格、代码、日志和 diff 的局部区域可滚动。模拟两种复制路径都失败后断言可见反馈。
- [ ] 运行 `npm run test:e2e -- e2e/mobile.spec.ts`，确认未满足的局部溢出与复制反馈断言失败。
- [ ] 局部修复现有宽内容容器、触屏复制入口及可见结果提示。已有行为达到验收条件时保留原实现。
- [ ] 运行 `npm run build`、`npm test`、`npm run test:e2e` 并记录结果。在 iOS Safari 与 Android Chrome 用现有受保护地址测试软键盘、中文候选、一次发送、模型选择、命令面板、长弹窗、实际剪贴板、安全区和横竖屏切换。对每项分别记录通过、失败或未验证。更新能力版图和验收记录。提交 `test: verify mobile web flows and record device checks`。
