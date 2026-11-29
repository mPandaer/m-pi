# m-pi 对话执行过程 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将实时进度与工具详情归入正确的对话轮次，稳定展示流式答复，并在停止和重连后同步权威记录。

**Architecture:** 服务端用 pi 的消息、运行事件与工具 ID 生成可重建的聊天视图。客户端把权威条目投影为聊天行，使用同一个滚动容器和内容列渲染摘要、详情与正文。

**Tech Stack:** TypeScript、Fastify WebSocket、React 19、Zustand、TanStack Virtual、Vitest、Playwright。

**Spec:** [对话与手机浏览器设计](../specs/2026-11-29-m-pi-chat-process-mobile-design.md)。手机全站布局见 [独立适配计划](2026-11-29-m-pi-mobile-web.md)。

## Global Constraints

- Node ≥ 22.19，pi ≥ 1.6。会话正文以 pi JSONL 为准。实时视图和展开状态只保存在内存中。
- 复用 V2 Snapshot + Patch、单连接接管、应用命令和现有认证边界。
- IDEA Dark 主题变量。右侧内容列与输入区共用 `840px` 最大宽度。用户靠右用蓝灰气泡，模型正文靠左。
- 执行过程默认收起。图标按钮提供可访问名称、焦点和手机触控区域。摘要与错误说明保留文字。

## Review Focus

- 历史中缺少关联时，保留助手文字可见。任务 1 固定无法关联的正文用例。
- 扩展先启动再返回 `handled` 时，工具与上一次答复分开。任务 2 固定事件先于响应的用例。
- 中止命令与正常完成交错时，以服务端观察到的结果为准。任务 3 固定抢先完成用例。
- 浏览器刚恢复连接时，停止请求保持未知，直至服务器同步视图。任务 4 固定断线与重连用例。
- 在折叠中被隐藏的阅读锚点回落到所属摘要。任务 6 固定虚拟列表与普通列表用例。

---

### 任务 1：归约实时内容和历史工具

**文件** `src/shared/session.ts`、`src/server/sessions/events.ts`、`src/server/sessions/history.ts`、`src/server/sessions/content.ts`（新增）、`tests/fixtures/chat-process.ts`（新增）、`tests/session-reducer.test.ts`、`tests/session-history.test.ts`。

**接口** 在 `ChatEntry` 中提供 `assistantEnd?: "tool" | "final" | "aborted" | "error"`、`toolPhase?: "declared" | "running" | "finished" | "unknown"`。`readAssistantContent(content: unknown): { text: string; thinking: string; tools: AssistantToolCall[] }` 供实时消息结束和历史复用。`AssistantToolCall` 包含 `id: string`、`name: string`、`arguments: unknown`。

- [ ] 编写同源 pi 夹具，包含两段 `text`、两段 `thinking`、两个工具（一个失败、一个无结果）和最后的助手正文。分别通过事件与 `get_entries` 恢复。断言 `text_end` 后正文仍是 `先读。再查。`，思考块同理，历史工具参数与实时一致，无结果为 `unknown`，无工具关联的旧正文没有 `assistantEnd: "tool"`。
- [ ] 运行 `npm test -- tests/session-reducer.test.ts tests/session-history.test.ts`，确认现有归约在多块内容或历史工具还原断言上失败。
- [ ] 实现按 `contentIndex` 写入的活动消息缓存和共用内容提取。仅可直接追加的字符串发 `entry.append`，块结束或较早块改动发 `entry.replace`。`message_end` 使用完整消息校正。按 `toolCallId` 合并工具调用和结果，保留失败标志与现有工具卡需要的 `details`。
- [ ] 运行目标测试及 `npm test -- tests/pi-contract-shape.test.ts tests/performance/reduce.test.ts`，确认通过。提交 `fix: normalize live and historical chat content`。

### 任务 2：确认轮次归属并重建历史

**文件** `src/shared/session.ts`、`src/server/sessions/events.ts`、`src/server/sessions/manager.ts`、`src/server/sessions/history.ts`、`tests/user-message-order.test.ts`、`tests/session-history.test.ts`。

**接口** `ChatEntry.turnId?: string` 用于关联同轮消息。新增 `ChatEntryType` 的 `turn` 类型，作为每轮的稳定状态条目。其 `turnState?: "running" | "stopping" | "completed" | "stopped" | "interrupted" | "error"` 用同一条目的 `entry.upsert` 更新。工具和助手正文继续用自己的 ID。

- [ ] 增加 `普通运行 → handled 扩展独立运行 → 下一次发送` 用例。断言两个普通运行绑定各自用户消息，扩展失败仅属于独立轮次。分别测试 `handled` 在事件前和事件后，以及 RPC 明确拒绝时乐观气泡没有对应轮次。历史用例断言同样的语义归属，无法确定的历史片段保持独立。
- [ ] 运行 `npm test -- tests/user-message-order.test.ts tests/session-history.test.ts`，确认缺少轮次信息时失败。
- [ ] 运行开始建立新的 `turn`，运行结束封口。通过同一个 prompt 的 RPC 关联与 pi 用户消息证据把运行挂到乐观气泡上，允许事件先于响应到达。服务端临时标记候选关联，在 pi 发送对应用户消息事件或普通 `started` 响应能唯一确认归属时补齐关联。`handled`、明确拒绝和关联不明时保持独立。用真实 RPC 形状验证归属，不能仅以气泡顺序关联。以已记录的用户条目、助手终止原因和明确工具关联推导历史分组。识别已完成的回复后，后续无关联的历史运行单独展示。遇到不足以确定边界的旧条目，优先展示正文。
- [ ] 运行上述目标测试和 `npm test -- tests/session-manager.test.ts tests/session-events.test.ts`，确认通过。提交 `feat: track confirmed chat turns`。

### 任务 3：以服务端结果确认停止

**文件** `src/server/sessions/manager.ts`、`src/server/rpc/process.ts`、`src/server/sessions/events.ts`、`tests/session-manager.test.ts`、`tests/ws-control.test.ts`。

**接口** 保留 `manager.abort(sessionId: string): Promise<void>` 与 `closePi` 清理接口。通过任务 2 的 `turnState` 发布轮次的停止进度和结果。

- [ ] 编写停止前无正文、工具执行中、自然完成抢先、异常退出四个用例。断言 `stopping → stopped` 只在 `agent_settled.aborted === true` 且进程关闭后出现。断言自然完成保持 `completed`，强制关闭且未收到确认得到 `interrupted`。半截文字留在实时视图，未收到结果的工具为 `unknown`。
- [ ] 运行 `npm test -- tests/session-manager.test.ts tests/ws-control.test.ts`，确认现有提前结束状态的路径失败。
- [ ] 将同一运行的停止请求合并。在现有关闭流程中先发送 `abort`，在关闭 RPC 前给同一运行的 `agent_settled` 留有界等待窗口，复用进程关闭宽限期。超时仍按原方式关闭进程。关闭完成后发布轮次结果。普通关闭与异常退出按实际证据更新对应轮次。
- [ ] 运行目标测试及 `npm test -- tests/rpc-process.test.ts tests/session-e2e.test.ts`，确认通过。提交 `fix: confirm stop before settling chat UI`。

### 任务 4：重建快照与断线恢复

**文件** `src/server/sessions/manager.ts`、`src/server/ws/hub.ts`、`src/server/ws/outbound.ts`、`client/src/store/session.ts`、`client/src/components/AppShell.tsx`、`client/src/components/ChatView.tsx`、`client/src/components/Composer.tsx`、`tests/protocol-ws.test.ts`、`tests/client/session-store.test.ts`。

**接口** 新增 `ManagerEvent` 的 `{ type: "view-rebuilt"; sessionId: string }`。客户端可通过 `stopRequest` 读取 `{ sessionId: string; turnId: string; status: "requested" | "unknown" } | null`。

- [ ] 编写停止后原连接立即继续发送的 WS 测试。断言服务端历史以 pi ID 重建后，客户端先收到权威 `snapshot` 或先收到 `view-rebuilt` 失效并通过 `resync` 收到 `snapshot`。后续 `patch.baseRevision` 等于接收者最新版本，旧临时条目消失。同进程断线重连只恢复一次视图。客户端测试断言停止请求不重复发送，断线置为 `unknown`，在同步后按同轮服务器状态清理。
- [ ] 运行 `npm test -- tests/protocol-ws.test.ts tests/client/session-store.test.ts`，确认缺少重建栅栏与停止状态时失败。
- [ ] 整体换条目前清除旧视图待发送的条目操作。提交重建后的视图并推进 revision，再发 `view-rebuilt`。Hub 对可见订阅丢弃旧待发队列并按 Snapshot + Patch 机制同步新快照。需等待背压时发失效并暂缓该会话增量，重同步返回当时的权威视图。对后台会话标记失效，保持按需同步。正常热路径保留现有补丁批处理。
- [ ] 发送与停止入口使用当前会话的连接和同步状态，`stopping` 或本地等待确认时禁用重复操作。断线后显示「停止状态未知」。服务端错误与新快照到来后按同一轮的证据更新界面。
- [ ] 运行目标测试、`npm test -- tests/outbound-queue.test.ts tests/client/patch.test.ts` 和 `npm run test:e2e -- e2e/protocol.spec.ts e2e/protocol-throttle.spec.ts`，确认通过。提交 `fix: resync rebuilt chat history before streaming`。

### 任务 5：执行过程与居中对话界面

**文件** `client/src/lib/chat-rows.ts`（新增）、`client/src/components/ProcessSummary.tsx`（新增）、`client/src/components/{ChatView,VirtualEntries,ChatEntryView,ToolCard,Composer,CopyButton}.tsx`、`client/src/styles.css`、`tests/client/chat-render.test.tsx`、`tests/client/composer.test.tsx`、`e2e/idea-dark.spec.ts`、`e2e/server.ts`。

**接口** `projectChatRows(entries: readonly ChatEntry[], expanded: ReadonlySet<string>): ChatRow[]`。`ChatRow` 有稳定 `id`，分为 `entry`、`process` 和 `interruption`。`process` 行包含 `turnId`、工具计数、失败计数和可确认的进度提示。展开后用子行表示思考、进度文字和工具。

- [ ] 测试 `getByRole("button", { name: /执行过程/ })` 默认 `aria-expanded=false`，折叠时正文可见、工具细节隐藏。展开过程和指定工具后显示参数与输出。更新同轮状态后仍展开，工具失败数准确。断言过程缺失时普通问答没有过程按钮，停止但无正文时仍显示「已停止」。桌面 `1440px` 验证右侧对话内容列宽 `840px`，输入框同宽同轴。以 `发送`、`停止`、`复制回复` 的可访问名称验证图标按钮及复制反馈。
- [ ] 运行 `npm test -- tests/client/chat-render.test.tsx tests/client/composer.test.tsx` 与 `npm run test:e2e -- e2e/idea-dark.spec.ts`，确认新断言失败。
- [ ] 实现共享投影、默认收起的过程摘要及可控工具卡。按会话与稳定条目 ID 保存展开选择。同轮流式补丁复用已完成轮的投影，切换权威快照时重新派生。正文仅在同一助手消息的工具调用得到确认时移入过程。延续代码、diff、Markdown 和 `onOpenPath` 操作。
- [ ] 将列表与输入区放入同一居中内容列，虚拟和普通渲染使用相同投影。用主题变量实现蓝灰用户气泡与左对齐正文。发送、停止、复制用明确图标，复制成功用对勾和读屏状态提示，失败提供可见反馈。
- [ ] 重跑目标测试，确认通过。提交 `feat: render collapsible chat processes in a centered column`。

### 任务 6：滚动锚点与对话验收

**文件** `client/src/hooks/useAutoScroll.ts`、`client/src/components/ChatView.tsx`、`client/src/components/VirtualEntries.tsx`、`tests/client/scroll.test.tsx`、`e2e/chat-process.spec.ts`（新增）、`docs/acceptance.md`、`docs/superpowers/specs/2026-11-22-m-pi-goals.md`。

**接口** 通过 `data-chat-row-id` 暴露稳定行标识。展开子行附 `data-chat-parent-id` 用于折叠时回落到摘要。`VIRTUAL_THRESHOLD` 以原始条目数计算。

- [ ] 在普通列表和超过 200 条的虚拟列表测试首个可见行。记录 ID 和视口偏移，触发上方高度变化，断言同一行仍可见且偏移误差 ≤ 2px。锚点被收起时断言对齐所属摘要。重挂虚拟行后确认两层展开状态保留。贴底时验证末尾正文仍在可视区域。
- [ ] 运行 `npm test -- tests/client/scroll.test.tsx` 与 `npm run test:e2e -- e2e/chat-process.spec.ts`，确认新断言失败。
- [ ] 实现行 ID 与偏移恢复，在列表测高、折叠和视口变化后校正。会话切换沿用现有贴底规则。端到端复用任务 1 的持久历史与实时样例，覆盖普通问答、扩展独立运行、重连、取消前后及停止后继续发送。
- [ ] 运行 `npm run build`、`npm test`、`npm run test:e2e`。记下真实 pi 的停止与重开冒烟结果，若缺 provider 则在验收记录标明未验证。更新能力版图与验收记录。提交 `test: cover chat reading position and lifecycle end to end`。
