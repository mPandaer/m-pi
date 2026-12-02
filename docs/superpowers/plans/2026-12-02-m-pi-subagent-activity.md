# 子代理运行提示 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在会话输入框上方显示一条 chips 行：该会话正在运行的子代理数量与名字，0 个时隐藏。

**Architecture:** pi 进程内的 helper 订阅 pi-subagents 的三类信号（前台 lifecycle、工作流 child-status、后台作业 + `status.json`），按会话维护名单，经已有的 fd 3 私有通道上报；服务端把它并入会话状态随 V2 补丁下发；前端渲染 chips 行。

**Tech Stack:** Node 22+ / TypeScript、Fastify + WebSocket、React 19 + Zustand + Tailwind、Vitest + Playwright。

**Spec:** `docs/superpowers/specs/2026-12-02-m-pi-subagent-activity-design.md`

## Global Constraints

- 前端配色只用 `client/src/styles.css` 的 IDEA Dark 变量（`--mpi-*`）；不新增颜色常量。
- 所有前端改动必须在 330px 窄屏可用：计数 chip 永不被挤掉，`+N` 可点开，不引入横向滚动。
- 不引入任何新依赖（package.json 的 dependencies/devDependencies 不变）。
- pi 是内核：只读 `status.json` 的展示字段（`agent`/`label`/`status`/`currentStep`/`state`），不写它、不解析会话文件、不改 pi 的协议。
- 文案固定：`N 个运行中`、`收起`；名字超过 40 字符截断，名单上限 20 条。
- 服务端不得信任 helper 的内容：`agents` 逐项校验，非法帧按“无变化”处理。
- 测试命令一律带 `env -u NODE_ENV`（本机环境变量 `NODE_ENV=production` 会让 React 19 的 `act` 缺失，客户端测试全红）。
- 提交信息沿用仓库风格：`feat: …` / `fix: …` / `test: …` / `docs: …`（中文描述）。

## Review Focus

- **旧 helper / fd 3 不可用**：提示整条不出现，会话与保活不受影响 → Task 4、5 的兜底测试。
- **`status.json` 缺失、损坏或已是终态**：不产生 chip、不残留旧 chip → Task 5 的测试。
- **重复事件**（同一 `started` 到达两次、workflow 根与子代理并存）：同一子代理只算一次 → Task 4、5 的幂等测试。
- **进程退出、关闭、重开**：前端不能残留旧名字 → Task 3 的清空测试。
- **窄屏与展开**：`+N` 点开后能看到全部名字，收起态输入区高度不变 → Task 6 的测试。

---

### Task 1: 共享类型与名单帧解析

**Files:**
- Modify: `src/shared/session.ts`（`SessionState` 附近，第 112-122 行）
- Modify: `src/server/rpc/liveness.ts`
- Test: `tests/liveness-parse.test.ts`

**Interfaces:**
- Produces:
  - `export interface SubagentInfo { id: string; agent: string; label?: string }`（`src/shared/session.ts`）
  - `SessionState.subagents?: SubagentInfo[]`（可选字段，旧服务端不带时不渲染）
  - `PiLiveness.agents: SubagentInfo[]`、`PiLiveness.onAgents?: (agents: SubagentInfo[]) => void`；`close()` 后 `agents` 为空数组并触发一次回调。

- [ ] **Step 1: 写失败测试**

```ts
// tests/liveness-parse.test.ts
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { PiLiveness } from "../src/server/rpc/liveness.js";

function frame(liveness: PiLiveness, value: unknown): void {
  (liveness as unknown as { stream: PassThrough }).stream.write(JSON.stringify(value) + "\n");
}

it("解析 agents 帧并只在名单变化时回调", () => { /* idle+2 agents → 回调 1 次、agents 长度 2；同名单再发 → 回调仍 1 次；agents: [] → 回调 2 次 */ });
it("非法 agents 按无变化处理", () => { /* agents: [{id:1}], agents: "x" 都不覆盖上一份有效名单 */ });
it("缺失 agents 视为空名单", () => { /* 先发 2 个，再发 {version:1,status:"busy"} → agents 为空 */ });
it("close 清空名单并回调", () => { /* close() 后 agents 为 []，回调次数 +1 */ });
```

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/liveness-parse.test.ts`
Expected: FAIL —— `PiLiveness` 没有 `agents` 字段。

- [ ] **Step 3: 实现**

`src/shared/session.ts` 加 `SubagentInfo` 与 `SessionState.subagents?: SubagentInfo[]`。

`src/server/rpc/liveness.ts`：

```ts
readAgents(value: unknown): SubagentInfo[] | undefined  // module-local
// 数组、每项 id/agent 为非空字符串且 ≤ 200 字符、label 可选字符串；
// 条数 > 20 时截断；任何一项非法返回 undefined。
sameAgents(a: SubagentInfo[], b: SubagentInfo[]): boolean  // JSON.stringify 比较
// 收到带 agents 的帧（无论是否有 id）→ 更新 this.agents 并比较；
// 缺失 agents 的帧 → this.agents = []；两者都在变化时调用 this.onAgents?.(this.agents)。
```

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/liveness-parse.test.ts`
Expected: PASS（4 个测试）。

- [ ] **Step 5: 提交**

```bash
git add src/shared/session.ts src/server/rpc/liveness.ts tests/liveness-parse.test.ts
git commit -m "feat: 解析子代理名单帧"
```

---

### Task 2: 服务端把名单并入会话状态

**Files:**
- Modify: `src/server/sessions/manager.ts`（`RpcSession` 字段、`startProcess`、`snapshotState`、`finishClose`、`handleExit`）
- Modify: `src/server/ws/hub.ts:181-184`（`sendSummary` 剔除 `subagents`）
- Modify: `tests/fixtures/fake-pi.mjs:161-200`（liveness 帧带 `agents`，支持 `livenessIntervalMs` 周期重发）
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `PiLiveness.agents` / `PiLiveness.onAgents`。
- Produces: `SessionState.subagents: SubagentInfo[]`（快照与 `state.patch` 都带，默认 `[]`）；侧栏 `sessionUpdate` 不含该字段。假 pi 场景新增 `livenessIntervalMs?: number`（默认 0 关闭），帧形如 `{ version: 1, status, agents }`，`agents` 来自 `sample().agents`。

- [ ] **Step 1: 写失败测试**

```ts
// tests/session-manager.test.ts 追加（复用 backgroundContext，场景加 livenessIntervalMs: 50）
it("名单随 state.patch 推送，进程退出后清空", async () => {
  // create 后 setWork({ [id]: { status: "idle", agents: [{id:"a1",agent:"explorer"},{id:"a2",agent:"reviewer"}] } })
  // await vi.waitFor(() => expect(manager.getSnapshot(id)!.state.subagents).toHaveLength(2))
  // 订阅到的 patch 中至少一条 state.subagents 长度为 2
  // setWork({ [id]: { status: "idle", agents: [] } }) → waitFor 长度为 0
  // await manager.closeSession(id) → getSnapshot(id) 为 null（或重新 open 后 subagents 为 []）
});
```

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-manager.test.ts -t "名单随 state.patch"`
Expected: FAIL —— `state.subagents` 不存在。

- [ ] **Step 3: 实现**

- 假 pi：`openLivenessSocket()` 之后的初始帧与探针回复都加 `agents: Array.isArray(sample().agents) ? sample().agents : []`；若场景给了 `livenessIntervalMs > 0`，用 `setInterval` 每 N ms 比对 `status`+`agents` 序列化值，变化时再写一帧（`unref`）。
- `RpcSession` 加 `subagents: SubagentInfo[]`（新建会话对象时初始化 `[]`；为减少改动也可声明为可选并在 `snapshotState` 里 `?? []`）。
- `startProcess` 里 `session.proc = proc;` 之前的同一同步段绑定：
  ```ts
  proc.liveness?.onAgents = (agents) => {
    if (session.proc !== proc) return;
    if (JSON.stringify(session.subagents ?? []) === JSON.stringify(agents)) return;
    session.subagents = agents;
    emitOps(session, true);
  };
  ```
- `snapshotState` 返回对象加 `subagents: session.subagents ?? []`。
- `finishClose` 与 `handleExit` 里清空 `session.subagents = []`（各一次，放在已有状态收束代码旁）。
- `hub.ts` 的 `sendSummary`：`const { contextUsage: _contextUsage, subagents: _subagents, ...summary } = sessionState;`

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-manager.test.ts`
Expected: 全部 PASS（含新增用例）。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/ws/hub.ts tests/session-manager.test.ts tests/fixtures/fake-pi.mjs
git commit -m "feat: 会话状态携带子代理名单"
```

---

### Task 3: 通道常开（与空闲回收解耦）

**Files:**
- Modify: `src/server/sessions/manager.ts:694-703`（`startProcess` 的 `livenessClock` 传参）
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `state.subagents` 与假 pi 的 `livenessIntervalMs`。
- Produces: `protectBackgroundWork: true` 时进程仍创建 `proc.liveness`（只为通道；回收行为不变，`sweepOnce` 开头照旧早退）。

- [ ] **Step 1: 写失败测试**

现有 `backgroundContext()` 只透传 `managerOptions`；先给它加一个 `configOptions` 参数（合并进 `context({ configOptions })`），本用例用 `{ protectBackgroundWork: true }`。

```ts
// tests/session-manager.test.ts 追加
it("protectBackgroundWork 开启时仍看到子代理名单", async () => {
  // backgroundContext({}, { protectBackgroundWork: true })，场景 livenessIntervalMs: 50
  // setWork({ [id]: { status: "idle", agents: [{id:"a1",agent:"explorer"}] } })
  // await vi.waitFor(() => expect(manager.getSnapshot(id)!.state.subagents).toHaveLength(1))
});
```

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-manager.test.ts -t "protectBackgroundWork 开启时仍看到"`
Expected: FAIL —— 没有通道，名单一直为空。

- [ ] **Step 3: 实现**

`startProcess` 里 `livenessClock: titleOnly || config.protectBackgroundWork ? undefined : now` 改为 `livenessClock: titleOnly ? undefined : now`。`sweepOnce` 的 `config.protectBackgroundWork` 早退保持原样。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-manager.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts tests/session-manager.test.ts
git commit -m "feat: 会话进程常开保活通道"
```

---

### Task 4: helper 名单（前台委派与工作流子代理）

**Files:**
- Create: `extensions/subagent-roster.js`
- Modify: `extensions/m-pi-helper.js`（通道帧、事件订阅、`release`）
- Test: `tests/subagent-roster.test.ts`、`tests/liveness-fd.test.ts`

**Interfaces:**
- Produces:

  ```js
  // extensions/subagent-roster.js
  export function createSubagentRoster(options = {}) // options.now?: () => number
  // 返回 { applyLifecycle(payload), applyChildStatus(payload), beginJob({id, asyncDir}),
  //        refreshJob(id, statusPayload), endJob(id), list(), clear() }
  // list() → [{ id: string, agent: string, label?: string }]，最多 20 条，name 截断 40 字符
  ```

- Consumes: Task 1/3 的 `SubagentInfo` 形状（`{id, agent, label?}`）。

- [ ] **Step 1: 写失败测试**

```ts
// tests/subagent-roster.test.ts
import { createSubagentRoster } from "../extensions/subagent-roster.js";

it("lifecycle started 加入、终态移除", () => { /* started{id:"r1",agent:"explorer",description:"验收清单"} → list 1 条；completed → 0 条 */ });
it("child-status 以 runId:childId 去重且幂等", () => { /* 同一 started 两次 → 1 条；stopped → 0 条；label 作为名字回退 */ });
it("只有 childId 时用 childId 当名字并截断 40 字符", () => { /* agent/label 缺失 → childId.slice(0,40) */ });
it("超过 20 条丢最旧", () => { /* 推 25 条 lifecycle → list 长度 20 且保留最后 20 个 id */ });
it("未知 payload 不抛错", () => { /* null / {} / {status:"weird"} 都不改变名单 */ });
```

`tests/liveness-fd.test.ts` 追加一例：helper 在收到 `task:subagent:lifecycle` 后写出的帧包含 `agents: [{ id, agent }]`，`status` 字段仍在。

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/subagent-roster.test.ts tests/liveness-fd.test.ts`
Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 实现**

`extensions/subagent-roster.js`：一个 `Map` 以 `id` 为键；`applyLifecycle` 读 `{id, status, agent, description}`（`description` 存入 `label`），`status === "started"` 时写入，否则删除；`applyChildStatus` 读 `{runId, childId, status, agent, label}`，键为 `${runId}:${childId}`（`started`/`stopping` 写入，`stopped` 删除），名字取 `label ?? agent ?? childId`；所有输入先做类型校验。

`extensions/m-pi-helper.js`：
- `const roster = createSubagentRoster()`；在 `session_start` 的 RPC 分支里订阅 `pi.events.on("task:subagent:lifecycle", …)` 与 `pi.events.on("subagent:child-status", …)`，回调里 `try { roster.applyX(payload) } catch { stderr }` 后调用 `channel.publish()`；`release` 里取消订阅并 `roster.clear()`。
- 帧改为 `{ version: 1, status, agents: roster.list() }`；`channel.report` 的去重键改为 `status + JSON.stringify(agents)`；`publish()` 与探针回复都用同一份。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/subagent-roster.test.ts tests/liveness-fd.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add extensions/subagent-roster.js extensions/m-pi-helper.js tests/subagent-roster.test.ts tests/liveness-fd.test.ts
git commit -m "feat: helper 上报前台与工作流子代理"
```

---

### Task 5: helper 后台作业（status.json）

**Files:**
- Modify: `extensions/subagent-roster.js`
- Modify: `extensions/m-pi-helper.js`
- Test: `tests/subagent-roster.test.ts`、`tests/liveness-fd.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `createSubagentRoster` 与通道帧。
- Produces: `beginJob({id, asyncDir})` / `refreshJob(id, statusPayload)` / `endJob(id)` 的 `agent` 语义：`statusPayload.steps` 中 `status === "running"` 的条各生成一条 `{ id: \`${id}:${index}\`, agent, label? }`；`parentWorkflowRunId` 或 `mode === "workflow"` 的作业忽略。

- [ ] **Step 1: 写失败测试**

```ts
// tests/subagent-roster.test.ts 追加
it("single 作业按 running 步骤产生 chip", () => { /* steps:[{agent:"explorer",status:"running"}] → 1 条 */ });
it("chain 只显示当前运行步", () => { /* steps: completed + running → 1 条，名字是 running 的那个 */ });
it("parallel 整组显示", () => { /* 两个 running → 2 条 */ });
it("终态或损坏的 status 清掉该作业的 chip", () => { /* state:"completed" 或 null → 0 条，且不影响其他作业 */ });
it("workflow 根作业不产生 chip", () => { /* parentWorkflowRunId 或 mode:"workflow" → 0 条 */ });
it("endJob 移除整组", () => { /* 2 条 running → endJob → 0 条 */ });
```

`tests/liveness-fd.test.ts` 追加一例：把临时 `status.json` 写入 `asyncDir`，helper 收到 `subagent:async-started` 后用 1 秒内的帧带出对应 chip；文件损坏时不带 chip 且 stderr 无异常堆栈。

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/subagent-roster.test.ts tests/liveness-fd.test.ts`
Expected: FAIL —— `beginJob` 未定义 / 帧里没有该 chip。

- [ ] **Step 3: 实现**

- roster：`jobs: Map<jobId, {asyncDir, entries: SubagentInfo[]}>`；`beginJob` 记录 `asyncDir`，`refreshJob` 解析 `steps`（数组、每项 `agent` 字符串、`status` 字符串），`mode`/`parentWorkflowRunId` 命中即清空该作业；`endJob` 删除；`list()` 合并前台与作业条目。
- helper：订阅 `subagent:async-started`（`{id, asyncDir, mode, agent, parentWorkflowRunId}`）、`subagent:async-complete`（`{id|runId}`）、`subagent:jobs-changed`；`jobs-changed` 与作业存在期间每秒最多一次时，`fs.readFileSync(join(asyncDir, "status.json"))` + `JSON.parse` 后 `roster.refreshJob(id, payload)`；`beginJob` 后立刻读一次。读取异常只记 stderr。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/subagent-roster.test.ts tests/liveness-fd.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add extensions/subagent-roster.js extensions/m-pi-helper.js tests/subagent-roster.test.ts tests/liveness-fd.test.ts
git commit -m "feat: helper 上报后台作业的子代理"
```

---

### Task 6: chips 行组件

**Files:**
- Create: `client/src/lib/subagent-chips.ts`
- Create: `client/src/components/SubagentActivity.tsx`
- Test: `tests/client/subagent-chips.test.ts`、`tests/client/subagent-activity.test.tsx`

**Interfaces:**
- Consumes: `SubagentInfo` from `src/shared/session.ts`。
- Produces:
  - `export function chipTexts(subagents: readonly SubagentInfo[]): string[]` —— 同名 agent 出现多次时用 `agent · label`（无 label 用 `agent 2`），否则只用 `agent`。
  - `export function visibleChipCount(widths: readonly number[], available: number): number` —— 从左侧贪心放入，返回放得下的个数；`available <= 0` 或 `widths.every(w => w === 0)` 时返回 `widths.length`（jsdom 无布局时的兜底）。
  - `export function SubagentActivity({ subagents }: { subagents: readonly SubagentInfo[] }): JSX.Element | null`
  —— 根元素带 `data-testid="subagent-activity"`（Task 8 的 e2e 依赖）。

- [ ] **Step 1: 写失败测试**

```ts
// tests/client/subagent-chips.test.ts
it("同名 agent 追加 label 或序号", () => { /* 2 个 explorer（1 个带 label）→ ["explorer · 验收清单", "explorer 2"] */ });
it("宽度不够时只保留放得下的", () => { /* widths [50,50,50,50], available 120 → 2 */ });
it("没有布局信息时全部显示", () => { /* widths [0,0], available 0 → 2 */ });

// tests/client/subagent-activity.test.tsx（@vitest-environment jsdom）
it("空名单不渲染", () => { /* render(<SubagentActivity subagents={[]} />) → container.firstChild === null */ });
it("渲染计数与两个名字", () => { /* 断言 "2 个运行中"、"explorer"、"reviewer" */ });
it("有 aria 信息且 +N 可展开收起", () => { /* role=status 的 aria-label 含两个名字；点击 +N 后出现全部名字与 "收起" */ });
```

`+N` 需要可控的溢出：组件接受可选 `measureWidths?: () => number[]` 仅供测试注入，缺省用真实测量。

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/client/subagent-chips.test.ts tests/client/subagent-activity.test.tsx`
Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 实现**

- `subagent-chips.ts`：两个纯函数，行为见 Interfaces。
- `SubagentActivity.tsx`：`useState(expanded)`；`useLayoutEffect` + `ResizeObserver` 测量容器宽度与每个 chip 宽度（隐藏测量行），`visibleChipCount` 决定可见数；收起态渲染 `role="status"` 的计数 chip + 可见名字 chips + `+N` 按钮；展开态渲染全部 chips（`flex-wrap`）与 `收起` 按钮。样式用 `--mpi-border`/`--mpi-raised`/`--mpi-text`/`--mpi-strong` 与 `text-[11.5px]`、`rounded-full`、`px-2 py-0.5` 级别，计数 chip 用 `--mpi-focus` 圆点。空数组返回 `null`。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/client/subagent-chips.test.ts tests/client/subagent-activity.test.tsx`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/subagent-chips.ts client/src/components/SubagentActivity.tsx tests/client/subagent-chips.test.ts tests/client/subagent-activity.test.tsx
git commit -m "feat: 输入框上方的子代理 chips 行"
```

---

### Task 7: 接入聊天视图与状态

**Files:**
- Modify: `client/src/components/ChatView.tsx:20-46`（props）、`:242-258`（输入区）
- Modify: `client/src/components/AppShell.tsx:657` 附近
- Test: `tests/client/chat-render.test.tsx`

**Interfaces:**
- Consumes: Task 6 的 `SubagentActivity`；Task 2 的 `SessionState.subagents`。
- Produces: `ChatViewProps.subagents?: readonly SubagentInfo[]`，缺省不渲染该行。

- [ ] **Step 1: 写失败测试**

```ts
// tests/client/chat-render.test.tsx 追加
it("输入区上方渲染子代理行，空名单不占位", () => {
  // 传 subagents=[{id:"a",agent:"explorer"}] → 出现 "1 个运行中" 且在 composer 之前的 DOM 顺序
  // 不传或 [] → 文本不存在
});
```

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npx vitest run tests/client/chat-render.test.tsx -t "子代理行"`
Expected: FAIL —— `ChatView` 不接受 `subagents`。

- [ ] **Step 3: 实现**

`ChatView` 解构 `subagents`，在 `composer-column` 里 `<Composer>` 之前渲染 `{subagents === undefined || subagents.length === 0 ? null : <SubagentActivity subagents={subagents} />}`；`AppShell` 处按 `view.state.subagents` 传入（`undefined` 时不传）。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npx vitest run tests/client/chat-render.test.tsx`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ChatView.tsx client/src/components/AppShell.tsx tests/client/chat-render.test.tsx
git commit -m "feat: 聊天视图接入子代理行"
```

---

### Task 8: 端到端与文档

**Files:**
- Modify: `e2e/server.ts`（给假 pi 场景加 `livenessFile`，写入固定的会话键）
- Create: `e2e/subagents.spec.ts`
- Modify: `AGENTS.md`（“当前状态”加一句）

**Interfaces:**
- Consumes: Task 2 的假 pi `agents` 帧、Task 7 的 DOM。
- Produces: e2e 断言用的选择器 `[data-testid="subagent-activity"]`（Task 6 的根元素已带）。

- [ ] **Step 1: 写失败测试**

```ts
// e2e/subagents.spec.ts
test("子代理运行时输入区上方显示数量与名字", async ({ page }) => {
  // login → 进入一个新会话
  // expect(getByTestId("subagent-activity")).toContainText("2 个运行中")
  // 且同时含 "explorer"、"reviewer"
});
```

- [ ] **Step 2: 运行确认失败**

Run: `env -u NODE_ENV npm run test:e2e -- e2e/subagents.spec.ts`
Expected: FAIL —— 找不到 `subagent-activity`。

- [ ] **Step 3: 实现**

`e2e/server.ts`：在 `scenario` 里加 `livenessFile: join(tempDir, "liveness.json")`，启动前写入：

```json
{ "e2e-session": { "status": "idle", "agents": [{ "id": "a1", "agent": "explorer" }, { "id": "a2", "agent": "reviewer" }] } }
```

键就是场景里固定的 `state.sessionId`。`AGENTS.md` “当前状态”补一句：输入区上方显示本会话运行中的子代理数量与名字。

- [ ] **Step 4: 运行确认通过**

Run: `env -u NODE_ENV npm run test:e2e -- e2e/subagents.spec.ts`
Expected: PASS。同一次改动后再跑 `env -u NODE_ENV npm run test:e2e -- e2e/session.spec.ts`，确认既有用例未受影响。若本机缺少 Playwright 浏览器或构建产物，记录实际输出，不伪造结果。

- [ ] **Step 5: 提交**

```bash
git add e2e/server.ts e2e/subagents.spec.ts AGENTS.md
git commit -m "test: 子代理行的端到端覆盖"
```
