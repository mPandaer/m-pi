# m-pi 会话协议 V2 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把会话同步从「每帧整份快照」改成「Snapshot 一次 + Patch 流」，用有界出站队列和客户端热会话把「流式中切会话」从 24 秒降到 1 秒内。

**Architecture:** 服务端保留唯一权威 `SessionView`，每个会话一个单调递增的 `revision`；订阅时发一次 snapshot，之后只发 `entry.*` / `state.patch` / `commands.replace` / `extensions.replace` 补丁。正在生成的 assistant 消息就是 `entries` 里一条 `pending: true` 的条目。Hub 的每个连接维护一个按会话合并、受高低水位约束的出站队列。客户端按会话保存视图，最多 5 个热会话持续接收补丁，切换先画缓存再校正。

**Tech Stack:** Node ≥ 22.19 + TypeScript、Fastify + `@fastify/websocket`、better-sqlite3、React 19 + Vite + Tailwind + Zustand、Vitest、Playwright、假 pi RPC 脚本。

**Spec:** `docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md`

## Global Constraints

- 分支：`feat/session-protocol-v2`（设计文档已提交于此）。
- 开始前：`npm ci`；E2E 需要时 `npx playwright install chromium`。
- pi ≥ 1.6；pi 是内核，不改 agent 循环、模型接入、工具系统、会话格式。
- 单活动 WebSocket；同一会话文件只允许一个 RPC 子进程写入；DB 只存元数据，不复制消息正文。
- `PROTOCOL_VERSION = 2`；前后端同版本发布，不做旧客户端兼容。
- 默认值（来自 spec §8.1）：`HIGH_WATERMARK = 1 MiB`、`LOW_WATERMARK = 256 KiB`、`MAX_FRAME_BYTES = 256 KiB`、`MAX_ENTRY_BYTES = 2 MiB`、`SESSION_QUEUE_CAP = 4 MiB`、`MAX_HOT = 5`、`MAX_OPEN_PROC = 8`、`IDLE_CLOSE_MS = 30 * 60 * 1000`。
- 性能预算（spec §11）：文本 op 帧 p95 < 2KB；待发队列 < 1MiB（单条超大 entry 在途除外）；本机切换 p95 < 200ms；25Mbps 流式中切换 p95 < 1s；5MB 会话冷开 < 1s；每 token < 0.2ms；快照构造（5MB）< 100ms。
- 文档用中文；每个任务结束提交一次；不要提交无关的未跟踪文件。
- 测试命令：`npx vitest run tests/<file>`；类型检查：`npm run build:server` 与 `npm run build:client`；E2E：`npx playwright test e2e/<file>`。

## Review Focus

1. **热会话重连**：连接断开重连后，后台会话的补丁链不能悄悄接错；服务端必须用 `session.invalidate` + 客户端 `resync` 收敛，不能拿旧 revision 继续应用。
2. **慢消费者 / 队列溢出**：出站队列到高水位必须暂停并合并；超过 `SESSION_QUEUE_CAP` 必须失效重同步，内存有界且不丢正文。
3. **流式条目与工具卡的顺序**：正在生成的 assistant 正文必须在它触发的工具卡之前；实时视图与重开会话后的历史顺序一致。
4. **中止/进程退出**：正在生成的消息被中止时，半截正文用 `entry.finalize` + `interrupted: true` 保留，不静默消失。
5. **prompt 与事件的竞态**：用户消息必须在回复之前出现，且不会被 pi 的 user message 事件重复插入。

---

## File Structure

**Shared**
- `src/shared/session.ts`：`ChatEntry`（`pending`/`interrupted`）、`SessionSnapshot`（`revision`、无 `draft`/`seq`）、`PatchOp`。
- `src/shared/ws.ts`：`PROTOCOL_VERSION`、`ServerMessage`、`ClientMessage`、`PatchFrame`、`session.invalidate`。

**Server**
- `src/server/sessions/events.ts`：`reducePiLine(state, line): PatchOp[]`；pending entry 归约；工具 details 合并；中止收尾。
- `src/server/sessions/manager.ts`：`revision`、ops 缓冲、`state`/`commands` 所有权、`markRead`、进程 LRU。
- `src/server/ws/outbound.ts`（新建）：按会话合并、水位、优先级、失效。
- `src/server/ws/hub.ts`：hello/subscribe/watch/resync/invalidate；摘要合并；命令表合并。
- `src/server/ws/app-commands.ts`：沿用 `mergeCommands`。
- `src/server/routes/sessions.ts`：`/read` 改调 `manager.markRead`。

**Client**
- `client/src/store/session.ts`：`views: Map`、`hot`、`applyPatch`、`hello`/`subscribe`/`watch`/`resync`。
- `client/src/components/ChatView.tsx`、`ChatEntryView.tsx`、`VirtualEntries.tsx`：只读 entries（含 pending）；memo；rAF 通知。
- `client/src/components/AppShell.tsx`：从 visible view 取 entries。

**Tests**
- 修改：`tests/session-events.test.ts`、`tests/session-manager.test.ts`、`tests/session-manager-ws.test.ts`、`tests/ws-*.test.ts`、`tests/client/session-store.test.ts`、`tests/client/chat-render.test.tsx`、`tests/client/session-lifecycle.test.tsx`、`e2e/session.spec.ts`、`e2e/server.ts`。
- 新建：`tests/outbound-queue.test.ts`、`tests/protocol-ws.test.ts`、`tests/client/patch.test.ts`、`tests/performance/reduce.test.ts`、`e2e/protocol.spec.ts`。
- 测试夹具：`tests/fixtures/fake-pi.mjs` 增加流式步骤支持。

---

## Task 1: Pending entries 模型（仍在快照协议内）

**Files:**
- Modify: `src/shared/session.ts`
- Modify: `src/server/sessions/events.ts`
- Modify: `src/server/sessions/manager.ts`（snapshot 形状、revision）
- Modify: `client/src/store/session.ts`（只消费 entries）
- Modify: `client/src/components/ChatView.tsx`（无 draft）
- Test: `tests/session-events.test.ts`、`tests/client/session-store.test.ts`、`tests/client/chat-render.test.tsx`

**Interfaces:**
- Consumes: 现有 `PiLine`、`ChatEntry`。
- Produces:
  - `SessionSnapshot { sessionId: string; revision: number; state: SessionState; entries: ChatEntry[]; commands: CommandInfo[]; pendingExtensions: ExtensionRequest[] }`
  - `ChatEntry.pending?: boolean`、`ChatEntry.interrupted?: boolean`、`ChatEntry.truncated?: boolean`
  - `reducePiLine(state: SessionViewState, line: PiLine): PatchOp[]`
  - `SessionViewState` 删除 `draft` / `liveDraftIds`；`entries` 包含 pending 条目。

- [ ] **Step 1: 写失败测试**

在 `tests/session-events.test.ts` 增加：

```ts
it("流式文本进入 entries 的 pending 条目，message_end 原地转正", () => {
  const state = createViewState();
  const begin = reducePiLine(state, {
    kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } },
  });
  expect(begin).toEqual([
    { op: "entry.begin", entry: expect.objectContaining({ type: "assistant", text: "", pending: true }) },
  ]);
  const id = state.currentAssistantId!;
  const append = reducePiLine(state, {
    kind: "event", name: "message_update",
    data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" } },
  });
  expect(append).toEqual([{ op: "entry.append", id, field: "text", offset: 0, text: "你" }]);
  const finalize = reducePiLine(state, {
    kind: "event", name: "message_end",
    data: { message: { role: "assistant", content: [{ type: "text", text: "你好！" }] } },
  });
  expect(finalize).toEqual([
    { op: "entry.finalize", entry: expect.objectContaining({ id, text: "你好！" }) },
  ]);
  expect(state.entries).toHaveLength(1);
  expect(state.entries[0]).toMatchObject({ id, text: "你好！" });
  expect(state.entries[0].pending).not.toBe(true);
});

it("工具卡排在 pending assistant 之后", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "t1", name: "bash", arguments: { command: "npm test" } } } } });
  expect(state.entries.map((e) => e.type)).toEqual(["assistant", "tool"]);
  expect(state.entries[0].pending).toBe(true);
});
```

同时把现有 `tests/session-events.test.ts` 中对 `state.draft`、`flushDraft` 的断言改为 `state.entries` 上的 pending/finalize 断言；删除 `flushDraft` 的 import。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/session-events.test.ts`
Expected: FAIL（`reducePiLine` 返回 undefined、`state.draft` 不存在、`entry.begin` 未定义）。

- [ ] **Step 3a: 定义共享模型**

- `src/shared/session.ts`：`ChatEntry` 加 `pending?: boolean`、`interrupted?: boolean`、`truncated?: boolean`；删除 `SessionSnapshot.seq` 与 `SessionSnapshot.draft`，加 `revision: number`；新增：

```ts
export type PatchOp =
  | { op: "entry.begin"; entry: ChatEntry }
  | { op: "entry.append"; id: string; field: "text" | "thinking"; offset: number; text: string }
  | { op: "entry.replace"; entry: ChatEntry }
  | { op: "entry.finalize"; entry: ChatEntry }
  | { op: "entry.upsert"; entry: ChatEntry }
  | { op: "entry.remove"; id: string }
  | { op: "state.patch"; state: Partial<SessionState> }
  | { op: "commands.replace"; commands: CommandInfo[] }
  | { op: "extensions.replace"; pendingExtensions: ExtensionRequest[] };
```

- [ ] **Step 3b: 归约改为产出 ops**

- `src/server/sessions/events.ts`：`SessionViewState` 删除 `draft`、`liveDraftIds`；`reducePiLine` 返回 `PatchOp[]`。要点：
  - `message_start`（assistant）：创建 `{ id: assistant-<uuid>, type:"assistant", text:"", pending:true }`，push 到 `entries`，记录 `currentAssistantId`，返回 `entry.begin`。
  - `text_delta` / `thinking_delta`：在 `entries` 中按 `currentAssistantId` 找到 pending 条目，**原地追加字段文本**（不要每帧重建 entries 数组），返回 `entry.append`，`offset` 为追加前的字符串长度。
  - `text_end` / `thinking_end`：用权威内容替换字段，返回 `entry.replace`（同 id）。
  - `toolcall_end`：`entry.upsert` 工具条目（arguments 写入 `details.arguments`）；条目追加在 pending assistant 之后。
  - `message_end`：用完整 content 重建文本/思考；有内容返回 `entry.finalize`（清除 `pending`），无内容则 `entry.remove` 并清 `currentAssistantId`；provider 错误另加 system `entry.upsert`。
  - 其它分支（notify/compaction/entry_appended/extension/response）返回对应 `entry.upsert` / `extensions.replace`。
  - 删除 `ensureAssistantDraft`、`settleAssistantDraft`、`flushDraft`、`upsert`/`upsertBy` 中只为 draft 服务的路径；保留按 id 替换 entries 的辅助函数。
- [ ] **Step 3c: manager 快照与 revision**

- `src/server/sessions/manager.ts`：`RpcSession` 加 `revision: number`（初始 0）；`snapshot()` 返回 `{ sessionId, revision, state, entries, commands, pendingExtensions }`；**`handleLine` 用 `ops.length > 0` 判断变化，删除 `viewFingerprint`**；ops 暂不发送（Task 2 使用）；每次 notify 前 `revision += 1`；flusher 仍然每 16ms 在 dirty 时 notify。
- [ ] **Step 3d: 客户端与测试适配**

- `client/src/store/session.ts`：`SessionSnapshot` 类型更新；`handleMessage` 的 `snapshot`/`event` 分支去掉 `seq` 比较，改为 `incoming.revision <= current.revision` 时忽略；其余不变。
- `client/src/components/ChatView.tsx`：删除 `draft` prop 与 `[...entries, ...draft]`；只用 `entries`；`AppShell` 传 `snapshot.entries`。
- 更新所有引用 `snapshot.seq` / `snapshot.draft` / `flushDraft` 的测试与代码，直到 `npm run build:server && npm run build:client` 通过。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/session-events.test.ts tests/client/session-store.test.ts tests/client/chat-render.test.tsx`
Expected: PASS。
Run: `npm run build:server && npm run build:client`
Expected: 无类型错误。

- [ ] **Step 5: 提交**

```bash
git add src/shared/session.ts src/server/sessions/events.ts src/server/sessions/manager.ts client/src/store/session.ts client/src/components/ChatView.tsx client/src/components/AppShell.tsx tests/session-events.test.ts tests/client/session-store.test.ts tests/client/chat-render.test.tsx
git commit -m "feat: model streaming assistant as a pending entry"
```

---

## Task 2: Patch 协议端到端（服务端 + 客户端）

**Files:**
- Modify: `src/shared/ws.ts`
- Modify: `src/server/sessions/manager.ts`、`src/server/ws/hub.ts`
- Modify: `client/src/store/session.ts`、`client/src/lib/socket.ts`、`client/src/components/AppShell.tsx`
- Test: `tests/protocol-ws.test.ts`（新建）、`tests/client/patch.test.ts`（新建）、`tests/session-manager-ws.test.ts`、`tests/ws-*.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `PatchOp`、`reducePiLine`、`SessionSnapshot.revision`。
- Produces:
  - `PROTOCOL_VERSION = 2`
  - `ServerMessage`：`hello` / `snapshot` / `patch` / `subscribed` / `session.invalidate` / `sessionUpdate` / `commandResult` / `error` / `sessionsChanged`
  - `ClientMessage`：`hello` / `subscribe` / `unsubscribe` / `watch` / `resync` / `entry.sync` / 既有控制帧
  - `ManagerEvent = { type:"ops"; sessionId; revision; ops: PatchOp[]; state: SessionState } | { type:"process-closed"; sessionId: string } | { type:"sessions-changed" }`
  - `manager.getSnapshot(id): SessionSnapshot | null`、`manager.getRevision(id): number | null`
  - `applyPatch(view: SessionView, frame: PatchFrame): "ok" | "resync" | "entry-sync"`

- [ ] **Step 1: 写失败测试**

新建 `tests/protocol-ws.test.ts`（使用 `tests/helpers/app.ts` + `tests/helpers/ws.ts`，场景的 prompt 步骤发出 `agent_start`、`message_start`、两条 `text_delta`、`message_end`）：

```ts
it("hello 后订阅拿到 snapshot，然后只收 patch 帧", async () => {
  const ctx = makeTestContext({ scenario: streamingScenario() });
  const server = await listenForWs(ctx);
  const socket = openWs(server.url.replace("http", "ws") + "/ws", await login(ctx.app));
  socket.send(JSON.stringify({ type: "hello", protocolVersion: 2 }));
  await expect(nextOfType(socket, "hello")).resolves.toMatchObject({ protocolVersion: 2 });
  const session = await ctx.manager.create({ projectPath: sessionProject(ctx) });
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot.revision).toBeGreaterThanOrEqual(0);
  const sessionId = session.id;
  socket.send(JSON.stringify({ type: "prompt", sessionId, text: "hi", clientMessageId: "c1" }));
  const patch = await nextOfType(socket, "patch");
  expect(patch.baseRevision).toBe(snapshot.revision);
  expect(patch.ops.some((op: any) => op.op === "entry.begin")).toBe(true);
  const final = await nextPatchWith(socket, (p: any) => p.ops.some((op: any) => op.op === "entry.finalize"));
  expect(final.ops.find((op: any) => op.op === "entry.finalize").entry.text).toBe("你好！");
});
```

新建 `tests/client/patch.test.ts`：

```ts
it("按 baseRevision 应用 begin/append/finalize，不改动其它条目", () => {
  const view = makeView({ revision: 1, entries: [{ id: "u", type: "user", text: "旧" }] });
  expect(applyPatch(view, patch(1, 2, [
    { op: "entry.begin", entry: { id: "a", type: "assistant", text: "", pending: true } },
    { op: "entry.append", id: "a", field: "text", offset: 0, text: "你" },
  ]))).toBe("ok");
  expect(view.entries[1]).toMatchObject({ id: "a", text: "你", pending: true });
  expect(view.entries[0]).toBe(view.entries[0]); // 未变化的条目对象保持不变
});

it("revision 不连续返回 resync，offset 不符返回 entry-sync", () => {
  const view = makeView({ revision: 5 });
  expect(applyPatch(view, patch(4, 6, []))).toBe("resync");
  view.revision = 6;
  expect(applyPatch(view, patch(6, 7, [
    { op: "entry.begin", entry: { id: "a", type: "assistant", text: "", pending: true } },
    { op: "entry.append", id: "a", field: "text", offset: 3, text: "x" },
  ]))).toBe("entry-sync");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/protocol-ws.test.ts tests/client/patch.test.ts`
Expected: FAIL（新类型/函数不存在）。

- [ ] **Step 3a: 共享协议类型**

**Shared（`src/shared/ws.ts`）**：加 `PROTOCOL_VERSION`、`PatchFrame`、新的 `ServerMessage`/`ClientMessage`。删除 `event`、`commandsUpdate`、`extensionUpdate`。`WsErrorCode` 增加 `protocol-mismatch`。

- [ ] **Step 3b: 服务端 manager 产出 ops**

**服务端（`manager.ts`）**：
- `RpcSession` 加 `pendingOps: PatchOp[]`、`pendingState: SessionState | null`。
- `handleLine`：`const ops = reducePiLine(view, decoded)`；`if (ops.length) session.pendingOps.push(...ops)`；`updateState` 的变更也 push `state.patch`；命令/扩展变化 push `commands.replace` / `extensions.replace`。`markDirty(session)` 标记；16ms flusher 或 immediate 时调用 `emitOps(session)`。
- `emitOps`：若 `pendingOps` 非空，`revision += 1`，`state = snapshotState(session)`，`emit({ type:"ops", sessionId, revision, ops, state })`，清空 pendingOps；`commands`/`extensions` 也走 ops。
- `snapshot()`：返回 Task 1 的形状；`revision` 不递增（读取当前）。
- `getRevision(id)`：返回 `sessions.get(id)?.revision ?? null`；没有视图返回 null。
- `open`：重建视图后 `revision += 1`。
- `state` 从 DB + view 派生为 `snapshotState(session)`（Task 8 会把它移进 view，本任务先保留函数）。

- [ ] **Step 3c: hub 帧、订阅与失效**

**Hub（`src/server/ws/hub.ts`）**：
- 连接状态：`subscribedId` 保留为可见会话；`hot: Set<string>`（本任务可为空，Task 10 使用）；`lastSentRevision: Map<string, number>`；`pendingBySession` 暂时直接发送（Task 3/4 接队列）。
- `hello`：校验 `protocolVersion`；不符发 `error {code:"protocol-mismatch"}`；一致回 `hello`。
- `subscribe`：`await manager.open(sessionId)`；若 `knownRevision` 等于 `manager.getRevision(sessionId)` → 发 `subscribed`；否则发 `snapshot`。记录 `lastSentRevision`。
- `watch`：记录热集合；对每个会话，若 `getRevision` 存在且与给定 revision 一致 → 不发；否则发 `session.invalidate {reason:"no-view"|"view-rebuilt"}`（本任务只做基本分支）。
- `resync`：发该会话的 snapshot（不改可见性）。
- `entry.sync`：找到该会话的 pending entry，发一帧只含 `entry.replace` 的 patch（`baseRevision = lastSentRevision ?? revision`，`revision + 1`）。
- `process-closed` 事件：删除该会话的发送状态，向该会话的订阅者发 `session.invalidate {reason:"process-closed"}`。
- `handleManagerEvent` 的 `ops`：更新 `pendingBySession`（本任务直接发 `patch`：`baseRevision = lastSentRevision ?? revision`，`revision`，`ops`；发完更新 `lastSentRevision`）；对该会话的所有监听（可见或热）都发。`sessionUpdate` 仍发。
- 删除 `snapshot` 事件路径与 `event` 帧。
- `commands`/`extensions` 的独立帧删除；由 ops 发。

- [ ] **Step 3d: 客户端 store、applyPatch 与 socket**

**客户端（`client/src/store/session.ts`）**：
- 新增 `SessionView`（字段见 spec §9.1）与 `views: Map<string, SessionView>`、`visibleId`、`hot: string[]`（本任务 hot 为空）。
- `handleMessage`：
  - `hello`：`protocol = "ready"`；`error(code:"protocol-mismatch")`：`protocol = "mismatch"`。
  - `snapshot`：构造/替换 view，`revision` 设置；`visibleId = sessionId`。
  - `patch`：`applyPatch`；返回 `resync` 时发 `resync {sessionId}`；`entry-sync` 时发 `entry.sync`。
  - `subscribed`：无正文，更新 revision（若视图存在）。
  - `session.invalidate`：标记 view stale；可见会话发 `resync`。
  - 保留 `sessionUpdate` / `commandResult` / `error` / `sessionsChanged`。
- `subscribe(sessionId)`：`visibleId = id`；`getSocket().send({type:"subscribe", sessionId, knownRevision: views.get(id)?.revision})`。
- `connect()`：socket 打开后先发 `hello`，再按需 `subscribe`（`socket.ts` 的 `onopen` 里发 `hello`；`sendSubscription` 改为发 `subscribe`）。
- `applyPatch` 导出在 `client/src/store/session.ts`；实现 Task 2 测试中的规则；保持不变条目的对象引用。
- `sendMessage`/`abort`/`runCommand` 用 `visibleId`。
- `AppShell`：从 `views.get(selectedSessionId)` 取 `entries/state/commands/pendingExtensions`；`snapshotMatches` 改为 `view?.status !== "loading"`；`protocol === "mismatch"` 时显示「版本不一致，请刷新页面」横幅（在 `tests/client/session-lifecycle.test.tsx` 加断言）。

**socket.ts**：`ClientMessage` 新类型；`subscribe(sessionId, knownRevision?)` 签名；`onopen` 先发 `hello`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/protocol-ws.test.ts tests/client/patch.test.ts tests/client/session-store.test.ts tests/client/session-lifecycle.test.tsx tests/client/chat-render.test.tsx tests/session-manager-ws.test.ts tests/ws-e2e.test.ts tests/ws-subscribe.test.ts tests/ws-control.test.ts tests/ws-commands.test.ts tests/ws-settings.test.ts tests/ws-handshake.test.ts`
Expected: PASS（按新帧形状更新这些测试：`seq`→`revision`、`event`→`patch`、删除 `commandsUpdate`/`extensionUpdate` 断言，改为 patch op）。
Run: `npm run build:server && npm run build:client`
Expected: 无类型错误。

- [ ] **Step 5: 提交**

```bash
git add src/shared/ws.ts src/server/sessions/manager.ts src/server/ws/hub.ts client/src/store/session.ts client/src/lib/socket.ts client/src/components/AppShell.tsx tests/protocol-ws.test.ts tests/client/patch.test.ts tests/session-manager-ws.test.ts tests/ws-e2e.test.ts tests/ws-subscribe.test.ts tests/ws-control.test.ts tests/ws-commands.test.ts tests/ws-settings.test.ts tests/ws-handshake.test.ts
git commit -m "feat: stream session updates as revisioned patches"
```

---

## Task 3: 出站队列模块（合并、水位、优先级）

**Files:**
- Create: `src/server/ws/outbound.ts`
- Test: `tests/outbound-queue.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface OutboundHooks {
    send(message: ServerMessage): void;
    bufferedAmount(): number;
    onInvalidate(sessionId: string, reason: "queue-overflow"): void;
  }
  export interface OutboundOptions {
    highWatermark?: number; lowWatermark?: number;
    maxFrameBytes?: number; maxEntryBytes?: number; sessionQueueCap?: number;
    now?(): number;
  }
  export class OutboundQueue {
    constructor(hooks: OutboundHooks, options?: OutboundOptions);
    setVisible(sessionId: string | null): void;
    setHot(sessionIds: string[]): void;
    push(sessionId: string, ops: PatchOp[], revision: number): void;
    noteSnapshot(sessionId: string, revision: number): void;
    lastSentRevision(sessionId: string): number | undefined;
    pendingBytes(): number;
    flush(): void;
    drop(sessionId: string): void;
  }
  ```

- [ ] **Step 1: 写失败测试**

`tests/outbound-queue.test.ts`：

```ts
it("同一 (id, field) 的 append 合并，offset 取第一次", () => {
  const sent: any[] = [];
  const q = new OutboundQueue({ send: (m) => sent.push(m), bufferedAmount: () => 0, onInvalidate: () => {} });
  q.push("s", [{ op: "entry.append", id: "a", field: "text", offset: 0, text: "你" }], 1);
  q.push("s", [{ op: "entry.append", id: "a", field: "text", offset: 1, text: "好" }], 2);
  q.flush();
  expect(sent[0].ops).toEqual([{ op: "entry.append", id: "a", field: "text", offset: 0, text: "你好" }]);
  expect(sent[0].revision).toBe(2);
});

it("高水位不发送，低水位恢复；可见会话优先", () => {
  let buffered = 2 * 1024 * 1024;
  const sent: any[] = [];
  const q = new OutboundQueue({
    send: (m) => sent.push(m), bufferedAmount: () => buffered, onInvalidate: () => {},
    highWatermark: 1024 * 1024, lowWatermark: 256 * 1024,
  });
  q.setVisible("v");
  q.push("v", [{ op: "state.patch", state: { title: "v" } }], 1);
  q.push("h", [{ op: "state.patch", state: { title: "h" } }], 1);
  q.flush();
  expect(sent).toEqual([]);
  buffered = 0;
  q.flush();
  expect(sent.map((m) => m.sessionId)).toEqual(["v", "h"]);
});

it("单会话超过 cap 时失效并清空", () => {
  const invalid: string[] = [];
  const q = new OutboundQueue({ send: () => {}, bufferedAmount: () => 0, onInvalidate: (id) => invalid.push(id), sessionQueueCap: 10 });
  q.push("s", [{ op: "state.patch", state: { title: "x".repeat(100) } }], 1);
  q.flush();
  expect(invalid).toEqual(["s"]);
  expect(q.pendingBytes()).toBe(0);
});

it("单条 entry 超过 maxEntryBytes 时截断文本并标记 truncated", () => {
  const sent: any[] = [];
  const q = new OutboundQueue({ send: (m) => sent.push(m), bufferedAmount: () => 0, onInvalidate: () => {}, maxEntryBytes: 32 });
  q.push("s", [{ op: "entry.upsert", entry: { id: "t", type: "tool", text: "x".repeat(100) } }], 1);
  q.flush();
  const entry = sent[0].ops[0].entry;
  expect(entry.truncated).toBe(true);
  expect(entry.text.length).toBeLessThanOrEqual(32);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/outbound-queue.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `OutboundQueue`**

按 spec §8.2/8.3：
- `PendingOps`：state 合并、entry.append 同 `(id, field)` 拼接、entry.* 按 id 取最终状态、commands/extensions 取最新。
- `push` 记录 `order`（可见 0、热 1、其它 2），更新每会话字节数；超过 `sessionQueueCap` 立即清空该会话、调用 `onInvalidate`、标记 `needsSnapshot`。
- `flush`：`bufferedAmount() >= high` 直接返回；否则按优先级为每个会话组一帧 `{ type:"patch", sessionId, baseRevision: lastSent ?? revision, revision, ops }`，`send`，更新 `lastSent`；一帧超过 `maxFrameBytes` 时优先发最大的单条 entry（单条 entry 可超），其余留到下一轮；`bufferedAmount` 超过 high 停止。
- 单条 entry 的 JSON 超过 `maxEntryBytes`（默认 2MiB）时，浅拷贝 entry、把 `text` 截断到上限并置 `truncated: true`；完整正文仍留在服务端视图与 pi 会话文件（按需取全文本期不做）。
- `noteSnapshot` 设置 `lastSent`。
- `pendingBytes()` 返回所有 pending 的近似 JSON 字节。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/outbound-queue.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/outbound.ts tests/outbound-queue.test.ts
git commit -m "feat: add coalescing outbound queue with watermarks"
```

---

## Task 4: 接入出站队列 + invalidate/resync

**Files:**
- Modify: `src/server/ws/hub.ts`
- Modify: `client/src/store/session.ts`
- Test: `tests/protocol-ws.test.ts`、`tests/client/patch.test.ts`、`tests/ws-e2e.test.ts`

**Interfaces:**
- Consumes: Task 3 的 `OutboundQueue`；Task 2 的帧。
- Produces: 服务端在队列溢出时发 `session.invalidate {reason:"queue-overflow"}`；客户端收到 `session.invalidate` 后标记 stale并对可见会话发 `resync`；热会话延迟到切换时 `subscribe`。

- [ ] **Step 1: 写失败测试**

在 `tests/protocol-ws.test.ts` 增加：

```ts
it("队列溢出时发 invalidate，客户端 resync 后重新拿到 snapshot", async () => {
  // 用 OutboundQueue 的 sessionQueueCap=64 注入，触发一次 overflow
  // 断言收到 { type:"session.invalidate", reason:"queue-overflow" }，
  // 发送 { type:"resync", sessionId } 后收到新的 snapshot。
});
```

在 `tests/client/patch.test.ts` 增加：

```ts
it("session.invalidate 把视图标记 stale，可见会话立即 resync", () => {
  const store = createSessionStore({ createSocket: fakeSocket });
  store.getState().handleMessage({ type: "snapshot", ...snapshot(1) });
  store.getState().handleMessage({ type: "session.invalidate", sessionId: "s1", reason: "queue-overflow" });
  expect(store.getState().views.get("s1")?.status).toBe("stale");
  expect(fakeSocket.sent).toContainEqual({ type: "resync", sessionId: "s1" });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/protocol-ws.test.ts tests/client/patch.test.ts`
Expected: FAIL（invalidate 未处理、队列未接入）。

- [ ] **Step 3: 实现接线**

- Hub 每个连接构造 `OutboundQueue`：`send` 为 `socket.send(JSON.stringify(msg))`；`bufferedAmount` 为 `socket.bufferedAmount`；`onInvalidate` 发 `session.invalidate`。`subscribe`/`watch` 调 `setVisible`/`setHot`；`handleManagerEvent` 的 ops 调 `push`；snapshot 发送后 `noteSnapshot`；`flush` 在 ops 到达、16ms 定时器、`ws.send` 回调、以及 `socket` drain 时调用。
- 为测试注入队列参数：`AppDeps` 增加可选 `outboundOptions?: OutboundOptions`（生产不传），`buildApp` 传给 `createWsHub`。
- 删除 Task 2 的直接发送路径。
- 客户端 `handleMessage` 的 `session.invalidate`：设置 `view.status = "stale"`；若 `sessionId === visibleId` 发 `resync`；热会话不发（切过去时 `subscribe`）。
- 服务端 `resync` 发 snapshot 并 `noteSnapshot`；失效后到 resync 前不发该会话 patch（`needsSnapshot` 标志）。
- `watch` 对无视图/版本不一致的会话发 `session.invalidate`（`no-view` / `view-rebuilt`）。
- `watch` 的服务端热集合最多 `MAX_HOT`（5）个：保留最近传入的 5 个，忽略多余的。
- `sessionUpdate` 每会话最多 10Hz：用 `lastSummaryAt` 合并，只发最新状态；`sessionsChanged` 不变。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/protocol-ws.test.ts tests/client/patch.test.ts tests/ws-e2e.test.ts tests/outbound-queue.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts client/src/store/session.ts tests/protocol-ws.test.ts tests/client/patch.test.ts tests/ws-e2e.test.ts
git commit -m "feat: bound outbound patches and invalidate on overflow"
```

---

## Task 5: 用户消息在回复之前

**Files:**
- Modify: `src/server/sessions/manager.ts`
- Modify: `src/server/ws/hub.ts`（`prompt` 传 `clientMessageId`）
- Modify: `src/shared/ws.ts`（`prompt` 带 `clientMessageId?`）
- Test: `tests/session-manager.test.ts` 或新建 `tests/user-message-order.test.ts`

**Interfaces:**
- Consumes: `manager.prompt(sessionId, text, clientMessageId?)`。
- Produces: prompt 时先 `entry.upsert` 用户条目并 `emitOps`，再 `proc.client.send("prompt")`。

- [ ] **Step 1: 写失败测试**

```ts
it("用户消息在 assistant 事件之前进入 ops 流", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/s.jsonl", leafId: null }, entries: [],
    steps: [{ match: "prompt", response: { disposition: "handled" }, events: [
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "答" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答" }] } },
    ] }],
  } });
  const seen: any[] = [];
  ctx.manager.subscribe((e) => { if (e.type === "ops") seen.push(...e.ops); });
  const session = await ctx.manager.create({ projectPath: ctx.projectPath });
  await ctx.manager.prompt(session.id, "问", "c1");
  const userAt = seen.findIndex((op) => op.op === "entry.upsert" && op.entry.id === "user-c1");
  const beginAt = seen.findIndex((op) => op.op === "entry.begin");
  expect(userAt).toBeGreaterThanOrEqual(0);
  expect(userAt).toBeLessThan(beginAt);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/user-message-order.test.ts`
Expected: FAIL（用户条目在 prompt 响应之后）。

- [ ] **Step 3: 实现**

- `manager.prompt(sessionId, text, clientMessageId?)`：在 `withPromptLock` 内、`await proc.client.send("prompt")` **之前**：
  ```ts
  const id = clientMessageId !== undefined ? `user-${clientMessageId}` : `user-${randomUUID()}`;
  session.view.entries = upsertEntry(session.view.entries, { id, type: "user", text });
  session.pendingOps.push({ op: "entry.upsert", entry: { id, type: "user", text } });
  markDirty(session); // 立即 emit
  ```
  删除现在位于响应之后的 `user-${randomUUID()}` 合并。
- `hub` 的 `prompt` 分支把 `message.clientMessageId` 传给 manager。
- `ClientMessage.prompt` 加 `clientMessageId?: string`；客户端 `sendMessage` 生成 `crypto.randomUUID()` 并带上（重试复用由调用方决定）。
- 失败时保留用户条目，追加 system 错误 `entry.upsert`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/user-message-order.test.ts tests/session-manager.test.ts tests/protocol-ws.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/ws/hub.ts src/shared/ws.ts client/src/store/session.ts tests/user-message-order.test.ts tests/session-manager.test.ts
git commit -m "fix: emit user message before the assistant turn"
```

---

## Task 6: 工具条目合并 details（bash 命令不再消失）

**Files:**
- Modify: `src/server/sessions/events.ts`
- Modify: `client/src/components/ToolCard.tsx`（如需读合并后的字段）
- Test: `tests/session-events.test.ts`、`tests/client/chat-render.test.tsx`

**Interfaces:**
- Consumes: pi 的 `tool_execution_start.args`、`tool_execution_end.result`/`durationMs`/`isError`。
- Produces: `ChatEntry.details` 合并形态 `{ arguments, result: { content, details }, durationMs, isError }`。

- [ ] **Step 1: 写失败测试**

```ts
it("工具结束合并 arguments 与 result，命令在完成后仍可读", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: {
    toolCallId: "t1", toolName: "bash", args: { command: "npm test" },
  } });
  reducePiLine(state, { kind: "event", name: "tool_execution_end", data: {
    toolCallId: "t1", durationMs: 1200, isError: false,
    result: { content: [{ type: "text", text: "ok" }], details: {} },
  } });
  const tool = state.entries.find((e) => e.toolCallId === "t1")!;
  expect(tool.details).toMatchObject({
    arguments: { command: "npm test" }, durationMs: 1200, isError: false,
  });
  expect(JSON.stringify(tool.details)).toContain("\"ok\"");
});
```

在 `tests/client/chat-render.test.tsx` 增加：用上述 details 渲染 `ChatEntryView`，展开 `<details>` 后能看到 `npm test`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/session-events.test.ts tests/client/chat-render.test.tsx`
Expected: FAIL（details 被 result 覆盖，arguments 丢失）。

- [ ] **Step 3: 实现**

- `tool_execution_start`：`details.arguments = data.args`（保留已有字段）。
- `tool_execution_end`：`details = { ...existing, result: data.result, durationMs: data.durationMs, isError: data.isError }`，不覆盖 `arguments`。
- `toolcall_end` 的 `addToolCall` 继续写 `details.arguments`。
- `ToolCard` 的 `toolDetail` 兼容 `details.arguments` 与 `details.result.content`；`BashBody` 从 `result.content` 提取文本（`resultText` 已支持数组时补一个分支）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/session-events.test.ts tests/client/chat-render.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/events.ts client/src/components/ToolCard.tsx tests/session-events.test.ts tests/client/chat-render.test.tsx
git commit -m "fix: keep tool arguments when merging execution results"
```

---

## Task 7: 中止/退出保留半截正文

**Files:**
- Modify: `src/server/sessions/events.ts`（`finalizePending(state, interrupted)`）
- Modify: `src/server/sessions/manager.ts`（`closeProcess`/`handleExit` 调用）
- Test: `tests/session-events.test.ts`、`tests/session-manager.test.ts`

**Interfaces:**
- Produces: `finalizePending(state: SessionViewState, interrupted: boolean): PatchOp[]`；有 pending 时返回 `entry.finalize`（`interrupted: true` 若中止），无则返回 `[]`。

- [ ] **Step 1: 写失败测试**

```ts
it("中止时保留 pending 的半截正文并标记 interrupted", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写到一半" } } });
  const ops = finalizePending(state, true);
  expect(ops).toEqual([{ op: "entry.finalize", entry: expect.objectContaining({ text: "写到一半", interrupted: true }) }]);
  expect(state.entries[0]).toMatchObject({ text: "写到一半", interrupted: true });
  expect(state.entries[0].pending).not.toBe(true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/session-events.test.ts`
Expected: FAIL（`finalizePending` 不存在）。

- [ ] **Step 3: 实现**

- `events.ts`：导出 `finalizePending`；把 `currentAssistantId` 对应的 pending entry 转正；`interrupted` 为 true 时设置字段；清 `currentAssistantId`。
- `manager.closeProcess` / `handleExit`：在清空视图/关闭前调用 `finalizePending`，把返回的 ops 推入 `pendingOps` 并 emit；进程异常退出再加 system `entry.upsert`。
- 删除现在直接 `view.draft = []` 的路径（Task 1 已删除 draft）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/session-events.test.ts tests/session-manager.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/events.ts src/server/sessions/manager.ts tests/session-events.test.ts tests/session-manager.test.ts
git commit -m "fix: preserve partial assistant text on abort"
```

---

## Task 8: state 归 SessionView 所有，markRead 走 manager

**Files:**
- Modify: `src/server/sessions/manager.ts`
- Modify: `src/server/routes/sessions.ts`
- Test: `tests/session-manager.test.ts`、`tests/sessions-routes.test.ts`

**Interfaces:**
- Produces:
  - `RpcSession.state: SessionState`，由 `updateState(session, patch: Partial<SessionState>): void` 统一更新。
  - `manager.markRead(sessionId): SessionSummary`（写 DB + 更新 state + `state.patch`）。
  - `POST /api/sessions/:id/read` 调 `manager.markRead`。

- [ ] **Step 1: 写失败测试**

```ts
it("markRead 通过 manager 更新视图并发 state.patch", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: ctx.projectPath });
  await ctx.manager.prompt(session.id, "hi");
  const seen: any[] = [];
  ctx.manager.subscribe((e) => { if (e.type === "ops" && e.sessionId === session.id) seen.push(...e.ops); });
  ctx.manager.markRead(session.id);
  expect(seen).toContainEqual({ op: "state.patch", state: { lastReadAt: expect.any(String) } });
  expect(ctx.manager.getSnapshot(session.id)?.state.lastReadAt).toBeTruthy();
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/session-manager.test.ts`
Expected: FAIL（`markRead` 不存在）。

- [ ] **Step 3: 实现**

- `manager`：把 `snapshotState(session)` 的结果缓存到 `session.state`；`updateState` 写 DB、更新 `session.state`、push `state.patch`、`markDirty`。
- `agent_start`/`agent_settled`/`handleExit`/标题同步/错误变化全部改调 `updateState`。
- `markRead`：写 DB（`updateSession {lastReadAt}`）、`updateState {lastReadAt, status: ...}`、返回最新 `SessionSummary`。
- `src/server/routes/sessions.ts` 的 `/read` 改为调 `manager.markRead`，保留返回形状。
- `snapshot()` 使用 `session.state`，不再每次从 DB 拼。
- 更新现有测试中对 `snapshot.state` 的断言。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/session-manager.test.ts tests/sessions-routes.test.ts tests/ws-e2e.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/routes/sessions.ts tests/session-manager.test.ts tests/sessions-routes.test.ts
git commit -m "refactor: make state a view-owned field updated via manager"
```

---

## Task 9: 命令表合并归服务端所有

**Files:**
- Modify: `src/server/ws/hub.ts`（或 `src/server/sessions/manager.ts`）
- Test: `tests/ws-commands.test.ts`、`tests/protocol-ws.test.ts`

**Interfaces:**
- Consumes: `mergeCommands(piCommands, { status, canReload })`。
- Produces: `RpcSession.commands` 存合并结果；输入（pi 命令表 / status / canReload）变化时重算并发 `commands.replace`。

- [ ] **Step 1: 写失败测试**

```ts
it("运行状态变化时重算命令表并发 commands.replace", async () => {
  // 场景 get_commands 返回 /review；agent_start 后断言 commands.replace 中
  // /reload 的 disabledReason 为「运行中无法重载」；agent_settled 后消失。
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/ws-commands.test.ts tests/protocol-ws.test.ts`
Expected: FAIL（commands 只发 pi 原始表或只在 refresh 时发）。

- [ ] **Step 3: 实现**

- hub 维护每个会话的 `mergedCommandsKey`（JSON of inputs）；`handleManagerEvent` 在 status/canReload/pi commands 变化时重算，把 `commands.replace` push 到该会话的 ops。
- `session.commands` 存合并结果；`snapshot()` 直接用它。
- 删除旧 `commandsUpdate` 的发送路径（Task 2 已删）。
- `refreshCommands` 后重算并 emit。
- 关闭/丢弃会话时清空 `mergedCommandsKey`，避免复用时误判未变化。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/ws-commands.test.ts tests/protocol-ws.test.ts tests/session-commands.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts src/server/sessions/manager.ts tests/ws-commands.test.ts tests/protocol-ws.test.ts
git commit -m "refactor: keep the merged command table on the server"
```

---

## Task 10: 客户端热会话、LRU 与缓存

**Files:**
- Modify: `client/src/store/session.ts`
- Test: `tests/client/session-store.test.ts`、`tests/client/patch.test.ts`

**Interfaces:**
- Produces:
  - `hot: string[]`（最多 5，LRU；可见会话不会被淘汰；优先淘汰非 running）。
  - `touchHot(sessionId)`、`evictIfNeeded()`、`sendWatch()`。
  - 切换时先画缓存（`status: "stale"` 也渲染），再 `subscribe`。
  - 非可见热会话的 patch 更新其 view，不触发可见渲染。

- [ ] **Step 1: 写失败测试**

```ts
it("热会话最多 5 个，优先淘汰非 running 的最久未用", () => {
  const store = createSessionStore({ createSocket: fakeSocket });
  for (const id of ["a", "b", "c", "d", "e"]) store.getState().touchHot(id);
  store.getState().touchHot("f"); // 淘汰 a
  expect(store.getState().hot).toEqual(["b", "c", "d", "e", "f"]);
  expect(fakeSocket.sent).toContainEqual({ type: "watch", sessions: expect.arrayContaining([{ sessionId: "f" }]) });
});

it("切换回热会话先保留旧视图，再等新 snapshot", () => {
  // 先构造 s1 的 view + revision，调用 subscribe(s1)，断言 views 仍有旧 entries；
  // 到达 snapshot 后替换。
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/client/session-store.test.ts tests/client/patch.test.ts`
Expected: FAIL（hot/touchHot 不存在）。

- [ ] **Step 3: 实现**

- `touchHot`：移动/插入；超过 5 时按 spec §9.3 淘汰；发送 `watch`（带每个 session 的 revision）。
- `subscribe(id)`：`visibleId = id`；先 `touchHot`；若 `views.has(id)` 保持渲染（`status` 不改或标 stale），再发 `subscribe { knownRevision }`。
- `handleMessage` 的 `patch`：对 `views.get(sessionId)` 应用，即使不是可见会话；只通知 UI 如果 `sessionId === visibleId`。
- 视图淘汰时从 `views` 删除；服务器侧 `watch` 更新后不再收补丁。
- `session.invalidate` 的热会话：标记 stale，不立即 resync；切过去时 `subscribe`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/client/session-store.test.ts tests/client/patch.test.ts tests/client/session-lifecycle.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/store/session.ts tests/client/session-store.test.ts tests/client/patch.test.ts tests/client/session-lifecycle.test.tsx
git commit -m "feat: keep up to five hot sessions with cached views"
```

---

## Task 11: 切换会话端到端（缓存首绘 + 后台更新）

**Files:**
- Modify: `e2e/server.ts`（假 pi 支持流式步骤）
- Modify: `e2e/session.spec.ts`
- Test: `e2e/protocol.spec.ts`（新建）

**Interfaces:**
- Consumes: Task 10 的 hot/cache；Task 2 的 subscribe/patch。
- Produces: E2E 断言：切回热会话无白屏、后台会话在流式时切过去能看到最新正文。

- [ ] **Step 1: 写失败测试**

`e2e/protocol.spec.ts`：

```ts
test("流式会话在后台更新，切回时无白屏且正文是最新的", async ({ page }) => {
  // 登录、确保项目、新建会话 A；发送触发长流式回复的 prompt；
  // 新建会话 B；等 A 的流式推进；点击 A；
  // 断言点击后 100ms 内 chat 区域可见（不是“正在加载会话…”），
  // 且最终能看到流式文本。
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx playwright test e2e/protocol.spec.ts`
Expected: FAIL（当前实现仍清空快照/无缓存）。

- [ ] **Step 3: 实现**

- `e2e/server.ts` 的假 pi 增加 `stream` 步骤支持：`{ match:"prompt", stream:{ count: 40, intervalMs: 25, size: 4 } }`，按 `message_start`/`message_update`/`message_end` 输出；保留现有场景。
- 断言里用 `page.evaluate` 记录点击时间与 `[data-testid="chat-scroll"]` 可见时间；对“正在加载会话…”的可见性做否定断言。
- 需要的话给 `ChatView` 的缓存态加 `data-stale="true"`（不阻塞正文）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx playwright test e2e/protocol.spec.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add e2e/server.ts e2e/protocol.spec.ts e2e/session.spec.ts client/src/components/ChatView.tsx
git commit -m "test: cover hot-session switching without a blank screen"
```

---

## Task 12: 渲染调度（memo、rAF、稳定 key）

**Files:**
- Modify: `client/src/components/ChatEntryView.tsx`、`client/src/components/ChatView.tsx`、`client/src/components/VirtualEntries.tsx`
- Test: `tests/client/patch.test.ts`、`tests/client/chat-render.test.tsx`

**Interfaces:**
- Produces:
  - `ChatEntryView` 用 `React.memo` 包裹；未变化的 entry 对象引用不变（Task 2 的 applyPatch 已保证）。
  - store 通知按 rAF 合并：一帧内多次 patch 只触发一次 React 更新（`useSyncExternalStore` 或等价的 version + rAF）。
  - 虚拟列表 key 保持 entry id；pending → finalize 不重挂。

- [ ] **Step 1: 写失败测试**

在 `tests/client/patch.test.ts` 增加：一次 patch 更新一条 entry 后，其它条目的对象引用保持不变（memo 的前提）：

```ts
it("applyPatch 只替换变化的条目对象", () => {
  const view = makeView({ entries: [entry("a"), entry("b")] });
  const beforeB = view.entries[1];
  applyPatch(view, patch(view.revision, view.revision + 1, [
    { op: "entry.upsert", entry: { ...entry("a"), text: "新" } },
  ]));
  expect(view.entries[1]).toBe(beforeB);
});
```

在 `tests/client/chat-render.test.tsx` 增加：渲染 pending entry 时显示正文，finalize 后仍在原位置、没有重复。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/client/patch.test.ts tests/client/chat-render.test.tsx`
Expected: FAIL（或确认现有行为不满足）。

- [ ] **Step 3: 实现**

- `ChatEntryView`：`export const ChatEntryView = memo(function ChatEntryView(...) { ... })`；props 只依赖 `entry`/`onOpenPath`；`onOpenPath` 在 `ChatView` 用 `useCallback` 稳定。
- `ChatView`：从 store 的可见 view 取 entries；不再构造新数组（若必须，保持条目引用）；`VirtualEntries` 的 `getItemKey` 用 `entry.id`。
- store：用 rAF 合并通知（`scheduleNotify`：如果已排队则跳过；`requestAnimationFrame` 里 `set` 一次）。测试环境用 `vi.useFakeTimers`/`requestAnimationFrame` mock。
- pending entry 的 Markdown 渲染保持现有路径；不额外 memo 文本。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/client/patch.test.ts tests/client/chat-render.test.tsx tests/client/session-store.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ChatEntryView.tsx client/src/components/ChatView.tsx client/src/components/VirtualEntries.tsx client/src/store/session.ts tests/client/patch.test.ts tests/client/chat-render.test.tsx
git commit -m "perf: memoize entries and batch store notifications by frame"
```

---

## Task 13: 进程空闲 LRU

**Files:**
- Modify: `src/server/sessions/manager.ts`
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface SessionManagerOptions {
    maxOpenProcesses?: number; // default 8
    idleCloseMs?: number;      // default 30 * 60 * 1000
    sweepIntervalMs?: number;  // default 60 * 1000
  }
  ```
  - `sweepIdleSessions(): Promise<void>`（测试可直接调用）。
  - `lastUsedAt` 在 `open`/`prompt`/`subscribe`/控制命令时更新。

- [ ] **Step 1: 写失败测试**

```ts
it("超过上限时关闭最久未用的非运行会话，保留运行中的", async () => {
  // 用 maxOpenProcesses=2 的 manager，create/open 三个会话；
  // 让 A 运行中（agent_start 未 settled），B/C 空闲；
  // 调 sweepIdleSessions；断言 A 仍 open、最久未用的 B 被关闭（proc 不存在），C 保留。
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/session-manager.test.ts`
Expected: FAIL（接口不存在）。

- [ ] **Step 3: 实现**

- manager options 加三项；`RpcSession.lastUsedAt`；`touch(session)`。
- `sweepIdleSessions`：收集 `sessions` 中 `proc` 存在且非 running/closing 的；按 `lastUsedAt` 升序；超过 `maxOpenProcesses` 或 `now - lastUsedAt > idleCloseMs` 的调用 `closeProcess(session, false)`；关闭后 `sessions.delete`，并 `emit({ type:"process-closed", sessionId })`，由 hub 向订阅者发 `session.invalidate {reason:"process-closed"}`。
- `open` 时重建视图并 `revision += 1`。
- `startSweeper`：每 `sweepIntervalMs` 调用；`unref`；`shutdown` 清理。
- `open`/`prompt`/`subscribe` 更新 `lastUsedAt`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/session-manager.test.ts tests/ws-e2e.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts tests/session-manager.test.ts
git commit -m "feat: evict idle pi processes with an LRU bound"
```

---

## Task 14: 性能基准与限速切换验收

**Files:**
- Create: `tests/performance/reduce.test.ts`
- Create: `e2e/protocol-throttle.spec.ts`
- Modify: `e2e/server.ts`（长流式步骤）

**Interfaces:**
- Consumes: 全部实现。
- Produces: 可重复的基准与验收断言。

- [ ] **Step 1: 写失败测试**

`tests/performance/reduce.test.ts`：

```ts
it("5MB 视图上 10k delta 的归约不做整历史 stringify，且平均 < 0.2ms", () => {
  const state = createViewState();
  // 构造 356 条约 600KB 的 entries
  // 覆盖 JSON.stringify，统计第一参数为 entries 数组的调用
  // 10k 次 text_delta，计时
  expect(fullHistoryStringifyCalls).toBe(0);
  expect(avgMs).toBeLessThan(0.2);
});
```

`e2e/protocol-throttle.spec.ts`：

```ts
test("25Mbps 下流式中切会话 < 1s", async ({ page }) => {
  // CDP Network.emulateNetworkConditions 25Mbps
  // 大会话流式 3s 后点击另一个会话
  // 断言点击→画面 < 1000ms（CI 宽松 2000ms）
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/performance/reduce.test.ts`
Run: `npx playwright test e2e/protocol-throttle.spec.ts`
Expected: 基准可能通过或失败，E2E 在未实现前失败；记录基线。

- [ ] **Step 3: 实现/修正**

- 若基准暴露残留 O(历史)（例如 `viewFingerprint`、整帧 stringify），删除并改用 revision/ops。
- E2E 复用 Task 11 的流式假 pi；用 CDP 限速；断言时间。
- 更新 `docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md` 附录 A 的实测数字（如果实现后复测）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/performance/reduce.test.ts`
Run: `npx playwright test e2e/protocol-throttle.spec.ts`
Expected: PASS（或记录与预算的差距并在 PR 里说明）。

- [ ] **Step 5: 提交**

```bash
git add tests/performance/reduce.test.ts e2e/protocol-throttle.spec.ts e2e/server.ts docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md
git commit -m "test: benchmark patch reduction and throttled switching"
```

---

## Task 15: 文档与能力版图同步

**Files:**
- Modify: `AGENTS.md`
- Modify: `docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md`（状态 → 已实现）
- Modify: `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（V2 引用）
- Test: `npm test`（全量）

**Interfaces:**
- Consumes: 全部实现。
- Produces: 文档与代码一致；`AGENTS.md` 的当前状态、命令、测试说明更新。

- [ ] **Step 1: 写失败测试（文档一致性）**

在 `tests/deploy-artifacts.test.ts` 或新建 `tests/docs-protocol.test.ts` 加一个断言：设计文档状态不再是「待批准」，`AGENTS.md` 包含 `PROTOCOL_VERSION = 2` 或「补丁流」说明。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/docs-protocol.test.ts`
Expected: FAIL。

- [ ] **Step 3: 更新文档**

- `AGENTS.md`：当前状态加「V2 会话协议：snapshot + patch、有界出站队列、热会话」；测试命令补 `tests/performance`。
- 设计文档状态改为「已实现」；附录 A 写实现后的实测。
- V1 spec 的「图片 prompt 等 V1 不用」保持不变；在 goals 7.2 引用本设计。

- [ ] **Step 4: 运行全量测试**

Run: `npm test`
Expected: PASS。
Run: `npm run build`
Expected: 成功。

- [ ] **Step 5: 提交**

```bash
git add AGENTS.md docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md tests/docs-protocol.test.ts
git commit -m "docs: mark session protocol V2 as implemented"
```

---

## Self-Review

**Spec coverage:**
- Snapshot 一次 + Patch 流：Task 2。
- revision 语义/不拆分：Task 2、Task 14 基准。
- pending entry 与工具顺序：Task 1、Task 6。
- 背压/合并/水位/溢出：Task 3、Task 4。
- invalidate/resync/watch 不 spawn：Task 4、Task 10。
- 用户消息顺序：Task 5。
- 工具 details 合并：Task 6。
- 中止保留：Task 7。
- state/commands 所有权：Task 8、Task 9。
- 客户端热会话/缓存：Task 10、Task 11。
- 渲染 memo/rAF/key：Task 12。
- 进程 LRU：Task 13。
- 性能预算/验收：Task 14。
- 文档同步：Task 15。
- 历史分页、图片、压缩明确留给后续（spec §15），本计划不做。

**Review Focus 对应：**
1. 热会话重连 → Task 4（invalidate/resync）+ Task 10（热会话失效处理）。
2. 慢消费者/溢出 → Task 3（队列）+ Task 4（接线）+ Task 14（限速 E2E）。
3. 流式条目/工具顺序 → Task 1（结构）+ Task 6（工具合并）+ Task 12（渲染）。
4. 中止/退出 → Task 7。
5. prompt 竞态 → Task 5。

**Type consistency:** `PatchOp`、`SessionSnapshot.revision`、`SessionView`、`applyPatch`、`OutboundQueue` 的签名在任务间一致；`ManagerEvent.ops` 带 `state`；`markRead`/`getRevision` 在 Task 2/8 一致。
