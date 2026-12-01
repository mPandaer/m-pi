# 移动端对话滚动修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 移动端长对话在触屏拖动和惯性期间连续滚动，停下后稳定阅读。

**Architecture:** `useAutoScroll` 统一协调原生触屏滚动、自动贴底与阅读锚点，恢复时从实际视口重新捕获。`VirtualEntries` 将真正改变内容布局的更新与普通窗口迁移区分，并保证待定位的锚点能在新窗口完成对齐。

**Tech Stack:** React 19、TypeScript、TanStack Virtual、Vitest、Playwright Chromium/CDP。

**Spec:** `docs/superpowers/specs/2026-12-01-m-pi-mobile-chat-scroll-design.md`

## Global Constraints

- 保留原始条目数超过 200 的虚拟化门槛、24px 贴底容差和现有稳定行 ID。
- 沿用 React、TanStack Virtual 和现有滚动容器。依赖及锁文件保持原样，改动限定在聊天前端、测试与验收文档。
- Chromium 触屏模拟记录双向滚动位置和程序写入。iOS Safari 与 Android Chrome 真机记录独立的验收结果。

## Review Focus

- 尾部流式增长叠加向上触滑时，内容和视口更新不争抢滚动位置。停下后继续跟随实际底部状态。
- 触点取消或移动端原生接管，以及旧会话卸载时，手势状态、计时器和锚点能收尾。
- 手指轻触折叠按钮、显式回到底部、发送或切换会话时，相关操作维持现有语义。
- 总高相同但视口上方行变高时，以及锚点被卸载后重新挂载时，阅读位置仍可恢复。
- 普通窗口迁移和在惯性中方向切换不会用前一轮锚点校正当前位置。

---

### Task 1: 修复触屏滚动与阅读位置校正的冲突

**Files:**
- Modify: `client/src/hooks/useAutoScroll.ts`，管理手势期间写入和停止后重新捕获。
- Modify: `client/src/components/VirtualEntries.tsx`，区分窗口变化与实际布局变化。
- Modify when needed: `client/src/components/ChatView.tsx`，连接两种通知和显式操作。
- Test: `tests/client/scroll.test.tsx`、`e2e/chat-process.spec.ts` 或专门的 `e2e/chat-touch-scroll.spec.ts`。
- Modify: `docs/acceptance.md`，记录模拟验证和真机状态。

**Test setup:** 工作树使用 `npm ci --include=dev`。先运行 `npm run build:server`，再执行 `unset NODE_ENV`，避免继承生产环境导致 `React.act` 不可用。当前基线 755 项通过。

**Interfaces:**
- Consumes: 浏览器触屏、滚动和可用的 `scrollend` 事件，TanStack Virtual 测量结果与稳定行 ID。
- Produces: 继续使用 `useAutoScroll(ref, deps, options): AutoScrollResult`、`scrollToBottom(): void` 与 `contentResized(): void`。如区分待定位行挂载，允许增加 `windowChanged(): void` 并在 `VirtualEntries` 增加 `onWindowChange?: () => void` 对接，仅用于完成待定位锚点。

- [ ] **Step 1: 写最小失败测试。** 在已完成的 `长对话滚动样例` 中用 390px 左右触屏上下文和 CDP `Input.dispatchTouchEvent` 从历史中部向两个方向连续拖动。用 `scroll` 收集位置，并通过只读式 `scrollTop` setter 包装记录本页面写入，转发所有写入。每个方向断言受控滑动中发生明显位移、反向变化大于 2px 的次数为 0、程序写入为 0。加入快速抬手时检测同向惯性位移和停止后仍停在实际阅读位置，等待由滚动事件或有界采样驱动。补测长会话流式增长期间从底部上翻，停止后查看位置，点击回到底部后继续贴底。用 `tests/client/scroll.test.tsx` 的几何夹具覆盖触屏中内容和视口变化、活动期间重触摸或改变方向、取消和卸载后的清理、轻触折叠以及停下后再发生真实位置变化。复用现有普通/虚拟、折叠回落、等量测高、回到底部用例。
- [ ] **Step 2: 跑红灯。** `npm run test:e2e -- --grep '触屏滚动'` 和 `npm test -- tests/client/scroll.test.tsx`。记录旧代码因滚动回拉或滚动期间写入失败的断言。确保测试信号来自滚动行为。
- [ ] **Step 3: 实现手势所有权。** 在 `useAutoScroll` 的相关自动入口共用触屏活动判定。接触开始取消上一轮校正。用 `touchend` / `touchcancel` 和持续滚动跟踪惯性，在原生 `scrollend` 可用时采用它并提供有界的安静期后备。后备从最近触点结束或滚动事件算起，只有无活动触点时可收尾，排除快速手势切换或已脱离容器的回调。结束时捕获当前实际位置并更新距底状态。显式操作保留语义，轻触触发的内容变化可以正常校正。所有退出路径清掉监听、调度和计时。
- [ ] **Step 4: 收窄虚拟列表通知。** 将测量与窗口更新区分。保留总高度变化、同时挂载的同一行位置或大小变化、行结构变化的校正。等量测高即使总高度没有变化也要处理。等待锚点挂载的窗口迁移仅用于完成该请求。加验证普通窗口迁移不会启动锚点补偿的回归覆盖，避免每次滚动比较整个消息历史。
- [ ] **Step 5: 跑绿灯和回归。** `npm test -- tests/client/scroll.test.tsx`、`npm run test:e2e -- --grep '触屏滚动' --repeat-each=3`、`npm test`、`npm run test:e2e`。记录退出码、测试数和任何环境限制。重点复查现有长对话测高、折叠与重连锚点。
- [ ] **Step 6: 记录验收结果。** 在 `docs/acceptance.md` 追加实际测到的浏览器、触屏场景、单测及 E2E 覆盖和真机结果。无法访问的设备记为待验证。
- [ ] **Step 7: 提交。** 暂存本任务改动，提交 `fix: preserve native touch scrolling in chat`。报告包含失败与通过的命令证据、提交及仍待验证的设备。
