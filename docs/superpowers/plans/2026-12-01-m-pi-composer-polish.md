# 输入区打磨实施计划

> **给执行者：** 按任务顺序执行，每个任务都是一轮 TDD（先写失败的测试，再实现，再跑测试，再提交）。任务之间有依赖，不能跳步或合并提交。设计与取舍的权威来源是 [2026-12-01-m-pi-composer-polish-design.md](../specs/2026-12-01-m-pi-composer-polish-design.md)。

**目标：** 输入区三处打磨——用户消息气泡不再为复制按钮留白；模型选择器改为「模型在上、思考滑杆在下」的竖向面板且模型列表平铺；输入区显示当前上下文占用环，数据由服务端缓存并随 V2 快照/补丁推送。

**架构：** 服务端在 `RpcSession` 上缓存 `contextUsage`，由 `snapshotState` 写进 `SessionState.contextUsage`，因此快照、`state.patch`、重连都自然带上；刷新只调用 `emitOps(session, true)`，不新增 PatchOp、不提升 `PROTOCOL_VERSION`。客户端只多一个展示组件 `ContextRing`，其余是纯 UI 改造。

**技术栈：** TypeScript + React 19 + zustand + Vitest + Playwright；Tailwind 工具类 + `client/src/styles.css` 的 IDEA Dark 变量。

**验证命令（在仓库根目录）：**

```bash
npx vitest run tests/context-usage.test.ts      # 单文件
npm test                                        # 全量单测（含性能基准）
npm run build                                   # 服务端 tsc + 前端构建
npm run test:e2e                                # Playwright（自动构建前端、起假 pi）
```

---

## Task 1：共享 `ContextUsage` 类型与 `parseContextUsage`

**Files:**

- 修改 `src/shared/session.ts`（在 `SessionState` 前加入 `ContextUsage`，并给 `SessionState` 加可选字段）
- 新建 `src/server/sessions/context-usage.ts`
- 新建 `tests/context-usage.test.ts`

**Step 1：写失败测试**

`tests/context-usage.test.ts`：

```ts
import { expect, it } from "vitest";
import { parseContextUsage } from "../src/server/sessions/context-usage.js";

it("原样保留 pi 返回的 tokens 与 percent", () => {
  expect(parseContextUsage({ tokens: 82400, contextWindow: 200000, percent: 41.2 }))
    .toEqual({ tokens: 82400, contextWindow: 200000, percent: 41.2 });
});

it("percent 缺失时按 tokens/contextWindow 补齐一位小数", () => {
  expect(parseContextUsage({ tokens: 500, contextWindow: 2000 }))
    .toEqual({ tokens: 500, contextWindow: 2000, percent: 25 });
  expect(parseContextUsage({ tokens: 1, contextWindow: 3 }))
    .toEqual({ tokens: 1, contextWindow: 3, percent: 33.3 });
});

it("刚压缩后 tokens 为 null：保留 null，不补 0", () => {
  expect(parseContextUsage({ tokens: null, contextWindow: 200000, percent: null }))
    .toEqual({ tokens: null, contextWindow: 200000, percent: null });
  expect(parseContextUsage({ contextWindow: 200000 }))
    .toEqual({ tokens: null, contextWindow: 200000, percent: null });
});

it("contextWindow 非法或不是对象时返回 null", () => {
  expect(parseContextUsage(null)).toBeNull();
  expect(parseContextUsage("x")).toBeNull();
  expect(parseContextUsage({})).toBeNull();
  expect(parseContextUsage({ tokens: 10 })).toBeNull();
  expect(parseContextUsage({ contextWindow: 0 })).toBeNull();
  expect(parseContextUsage({ contextWindow: -1 })).toBeNull();
  expect(parseContextUsage({ contextWindow: Number.NaN })).toBeNull();
});

it("超过 100 的 percent 保留真实值，只在展示时截断", () => {
  expect(parseContextUsage({ tokens: 300000, contextWindow: 200000, percent: 150 }))
    .toEqual({ tokens: 300000, contextWindow: 200000, percent: 150 });
});
```

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/context-usage.test.ts
```

预期：`Failed to resolve import "../src/server/sessions/context-usage.js"`。

**Step 3：实现**

`src/shared/session.ts` 在 `SessionState` 之前插入：

```ts
/** 当前上下文占用；由 pi 的 `get_session_stats` 提供，服务端按会话缓存。 */
export interface ContextUsage {
  /** 已用 token；`null` 表示刚压缩完、下一轮才有新值。 */
  tokens: number | null;
  contextWindow: number;
  /** 百分比；缺失时服务端按 tokens/contextWindow 补齐。可能超过 100。 */
  percent: number | null;
}
```

并给 `SessionState` 加：

```ts
  /** 可选：旧服务端不返回时不渲染上下文环。 */
  contextUsage?: ContextUsage | null;
```

`src/server/sessions/context-usage.ts`：

```ts
import type { ContextUsage } from "../../shared/session.js";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

/** 只接受有限的非负数；其余一律按缺失处理。 */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 解析 pi `get_session_stats` 返回对象上的 `contextUsage` 字段。
 * `contextWindow` 必须为正数，否则整条统计不可用；`tokens` 与 `percent` 可以是 null。
 */
export function parseContextUsage(value: unknown): ContextUsage | null {
  const item = record(value);
  if (item === null) return null;
  const contextWindow = count(item.contextWindow);
  if (contextWindow === null || contextWindow <= 0) return null;
  const tokens = count(item.tokens);
  const given = count(item.percent);
  const percent = given
    ?? (tokens === null ? null : Math.round((tokens / contextWindow) * 1000) / 10);
  return { tokens, contextWindow, percent };
}
```

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/context-usage.test.ts
npx tsc -p tsconfig.json --noEmit
```

**Step 5：提交**

```bash
git add src/shared/session.ts src/server/sessions/context-usage.ts tests/context-usage.test.ts
git commit -m "feat: 解析 pi 的 contextUsage 统计"
```

---

## Task 2：服务端缓存上下文占用并随补丁推送

**Files:**

- 修改 `src/server/sessions/manager.ts`
- 修改 `src/server/ws/hub.ts`（`sendSummary` 剥离 `contextUsage`）
- 修改 `tests/session-manager.test.ts`（测试放在文件末尾附近，风格沿用现有 `context({ scenario })`）
- 修改 `tests/ws-subscribe.test.ts`（摘要不含 `contextUsage`）
- 修改 `tests/fixtures/fake-pi.mjs`（`get_session_stats` 支持场景 `response`，默认仍返回 `{}`）

**Step 1：写失败测试**

在 `tests/session-manager.test.ts` 末尾加入（注意 `repeat: true` 让同一个步骤可重复匹配，`callsFile` 记录 pi 实际收到的命令）：

```ts
it("打开会话后缓存 contextUsage，并随 state.patch 推送", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [{
      match: "get_session_stats", repeat: true,
      response: { contextUsage: { tokens: 1000, contextWindow: 8000, percent: 12.5 } },
    }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage)
        .toEqual({ tokens: 1000, contextWindow: 8000, percent: 12.5 });
    });
  } finally {
    await ctx.manager.shutdown();
  }
});

it("agent_settled 后刷新 contextUsage，回包缺失时保留旧值", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [
      { match: "get_session_stats", response: { contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 } } },
      { match: "get_session_stats", repeat: true, response: {} },
      { match: "prompt", response: { disposition: "started" }, events: [
        { type: "agent_start" }, { type: "agent_settled" },
      ] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage?.tokens).toBe(100);
    });
    await ctx.manager.prompt(session.id, "hi");
    // 第二轮统计回包为空：解析失败，保留上一次已知值，不写 null 也不报错。
    await vi.waitFor(() => {
      const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
        .trim().split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string });
      expect(calls.filter((call) => call.method === "get_session_stats").length).toBeGreaterThanOrEqual(2);
    });
    expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage?.tokens).toBe(100);
    expect(ctx.manager.getSnapshot(session.id)!.state.error).toBeNull();
  } finally {
    await ctx.manager.shutdown();
  }
});

it("同一会话同时只允许一个统计请求在飞，重复触发只补一次", async () => {
  const ctx = context({ scenario: {
    version: "1.6.0", state: { sessionFile: "/tmp/fake.jsonl", leafId: null }, entries: [],
    callsFile: "calls.jsonl",
    steps: [{ match: "get_session_stats", repeat: true, responseDelayMs: 60,
      response: { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } } }],
  } });
  try {
    const session = await ctx.manager.create({ projectPath: ctx.projectPath });
    // 连续打开三次：create 已取过一次统计，这里再触发两次刷新。
    await Promise.all([ctx.manager.open(session.id), ctx.manager.open(session.id), ctx.manager.open(session.id)]);
    await vi.waitFor(() => {
      expect(ctx.manager.getSnapshot(session.id)!.state.contextUsage?.tokens).toBe(10);
    });
    const calls = readFileSync(join(ctx.dir, "calls.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string });
    // 在飞期间只记脏标记：并发触发最多形成「一次在飞 + 一次补发」。
    expect(calls.filter((call) => call.method === "get_session_stats").length).toBeLessThanOrEqual(3);
  } finally {
    await ctx.manager.shutdown();
  }
});
```

在 `tests/ws-subscribe.test.ts` 末尾加入：

```ts
it("sessionUpdate 摘要不带 contextUsage", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await ctx.manager.prompt(session.id, "hi");
  await new Promise((resolve) => setTimeout(resolve, 250));
  const updates = received.filter((message) => message.type === "sessionUpdate");
  expect(updates.length).toBeGreaterThan(0);
  expect(updates.every((message) => message.contextUsage === undefined)).toBe(true);
  await server.close();
  await ctx.close();
});
```

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/session-manager.test.ts tests/ws-subscribe.test.ts
```

预期：`state.contextUsage` 为 `undefined`，摘要测试因为当前实现会透传而失败（若该用例已通过，说明摘要路径需要先确认——不要跳过实现）。

**Step 3：实现**

`src/server/sessions/manager.ts`：

1. 顶部 import（与其它 `./commands.js` 导入放一起）：

```ts
import { parseContextUsage } from "./context-usage.js";
import type { ContextUsage } from "../../shared/session.js";
```

2. `RpcSession` 增加三个字段（放在 `hasReloadHelper` 之后）：

```ts
  /** 最近一次成功解析的上下文占用；从未取到时不设置。 */
  contextUsage?: ContextUsage | null;
  statsInFlight?: boolean;
  statsDirty?: boolean;
```

3. `snapshotState` 的 `session.state = {...}` 里加一行：

```ts
      contextUsage: session.contextUsage ?? null,
```

4. 在 `snapshotState` 定义之后、`emitOps` 之前加入刷新函数（必须能访问 `sessions`、`emitOps`、`requestSessionStats`）：

```ts
  /**
   * 取一次上下文统计。同一会话只允许一个请求在飞；飞行中的重复触发只记脏标记，
   * 结束后补一次。回包前校验进程与会话仍有效，迟到的旧进程统计直接丢弃。
   */
  const refreshContextUsage = async (session: RpcSession): Promise<void> => {
    if (session.closing || session.replayingStartup) return;
    const proc = session.proc;
    if (proc === undefined || proc.exited) return;
    if (session.statsInFlight === true) {
      session.statsDirty = true;
      return;
    }
    session.statsInFlight = true;
    try {
      const stats = await requestSessionStats(proc.client);
      if (sessions.get(session.id) !== session || session.proc !== proc || proc.exited) return;
      const usage = parseContextUsage(stats.contextUsage);
      // 解析失败或字段缺失：保留上一次已知值，不产生错误 UI。
      if (usage === null) return;
      session.contextUsage = usage;
      emitOps(session, true);
    } catch {
      // 统计失败只影响环形展示，不能影响对话与模型切换。
    } finally {
      session.statsInFlight = false;
      if (session.statsDirty === true) {
        session.statsDirty = false;
        void refreshContextUsage(session);
      }
    }
  };
```

5. 刷新时机：

- `open()` 里「进程已在跑」的快路径：`touch(session);` 之后、`return snapshot(session);` 之前加 `void refreshContextUsage(session);`。
- `open()` 函数末尾（`touch(session);` 之后、`return snapshot(session);` 之前）同样加一次。
- `handleLine` 的 `agent_settled` 分支（`sessionsChanged = true;` 附近）加 `void refreshContextUsage(session);`。
- `handleLine` 的 `compaction_end`：在 `if (decoded.name === "message_end" || ... || decoded.name === "compaction_end" ...)` 块内加

```ts
        if (decoded.name === "compaction_end") void refreshContextUsage(session);
```

- `setModel` 实现：`emitOps(session, true);` 之后加 `void refreshContextUsage(session);`。
- `reload` 实现：`await proc.client.send("prompt", { message: "/m-pi:reload" });` 之后加 `void refreshContextUsage(session);`。

`src/server/ws/hub.ts` 的 `sendSummary`：在函数开头把状态剥成摘要再用（两个发送点都要用剥离后的对象）：

```ts
  function sendSummary(state: ConnectionState, sessionId: string, sessionState: SessionState): void {
    // 上下文占用只属于会话视图，不进 10Hz 的侧栏摘要，避免每次摘要多传一份统计。
    const { contextUsage: _contextUsage, ...summary } = sessionState;
    state.latestSummary.set(sessionId, summary);
    ...
      send(state, { type: "sessionUpdate", sessionId, ...summary });
```

`tests/fixtures/fake-pi.mjs`：`get_session_stats` 默认仍返回 `{}`（保持 `tests/session-manager-ws.test.ts` 的 `resolves.toEqual({})` 不变）；场景已可通过 `steps[].response` 指定返回，无需改动夹具逻辑——**先跑测试确认，只有确实不支持时才改夹具**。

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/session-manager.test.ts tests/ws-subscribe.test.ts tests/session-manager-ws.test.ts
npx tsc -p tsconfig.json --noEmit
```

**Step 5：提交**

```bash
git add src/server/sessions/manager.ts src/server/ws/hub.ts tests/session-manager.test.ts tests/ws-subscribe.test.ts
git commit -m "feat: 服务端缓存上下文占用并随会话补丁推送"
```

---

## Task 3：客户端上下文环与 Composer 接线

**Files:**

- 新建 `client/src/components/composer/ContextRing.tsx`
- 新建 `tests/client/context-ring.test.tsx`
- 修改 `client/src/components/Composer.tsx`
- 修改 `client/src/components/ChatView.tsx`
- 修改 `client/src/components/AppShell.tsx`
- 修改 `tests/client/composer.test.tsx`

**Step 1：写失败测试**

`tests/client/context-ring.test.tsx`：

```tsx
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { ContextRing, formatTokens } from "../../client/src/components/composer/ContextRing.js";

it("数值按 K 格式化并保留一位小数", () => {
  expect(formatTokens(82400)).toBe("82.4K");
  expect(formatTokens(200000)).toBe("200K");
  expect(formatTokens(999)).toBe("999");
});

it("没有 contextUsage 或上限非法时不渲染", () => {
  const { container, rerender } = render(<ContextRing usage={null} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<ContextRing usage={{ tokens: 10, contextWindow: 0, percent: 50 }} />);
  expect(container).toBeEmptyDOMElement();
});

it("tokens 为 null 时显示等待态而不是 0%", () => {
  render(<ContextRing usage={{ tokens: null, contextWindow: 200000, percent: null }} />);
  expect(screen.getByRole("button", { name: /上下文用量待更新/ })).toBeInTheDocument();
  expect(screen.queryByText(/0%/)).toBeNull();
});

it("可访问名称包含已用、上限与百分比", () => {
  render(<ContextRing usage={{ tokens: 82400, contextWindow: 200000, percent: 41.2 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  expect(ring).toHaveAccessibleName(/82\.4K/);
  expect(ring).toHaveAccessibleName(/200K/);
  expect(ring).toHaveAccessibleName(/41%/);
});

it("75%/90% 阈值改变色调", () => {
  const { rerender } = render(<ContextRing usage={{ tokens: 20, contextWindow: 100, percent: 20 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "normal");
  rerender(<ContextRing usage={{ tokens: 80, contextWindow: 100, percent: 80 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "warning");
  rerender(<ContextRing usage={{ tokens: 92, contextWindow: 100, percent: 92 }} />);
  expect(screen.getByTestId("context-ring")).toHaveAttribute("data-tone", "danger");
});

it("点击展开数字（触摸设备没有 hover 时的入口）", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  expect(screen.queryByText(/剩余/)).toBeNull();
  await user.click(screen.getByRole("button", { name: /上下文/ }));
  expect(screen.getByText(/剩余 150K/)).toBeInTheDocument();
});
```

`tests/client/composer.test.tsx` 追加：

```tsx
it("传入 contextUsage 时在发送键左侧渲染上下文环", () => {
  setup({ contextUsage: { tokens: 50000, contextWindow: 200000, percent: 25 } });
  const ring = screen.getByRole("button", { name: /上下文/ });
  expect(ring).toBeInTheDocument();
  // 环在发送键之前（DOM 顺序即视觉顺序）。
  const send = screen.getByRole("button", { name: "发送" });
  expect(ring.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
```

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/client/context-ring.test.tsx tests/client/composer.test.tsx
```

预期：模块不存在 / `contextUsage` 属性不被接受。

**Step 3：实现**

`client/src/components/composer/ContextRing.tsx`：

```tsx
import { useState } from "react";
import type { JSX } from "react";
import type { ContextUsage } from "@shared/session.js";

/** `>= 1000` 用 K，保留一位小数；整千不留 `.0`。 */
export function formatTokens(value: number): string {
  if (value < 1000) return String(Math.round(value));
  const scaled = Math.round((value / 1000) * 10) / 10;
  return `${Number.isInteger(scaled) ? scaled.toFixed(0) : scaled.toFixed(1)}K`;
}

type Tone = "normal" | "warning" | "danger";

function toneOf(percent: number): Tone {
  if (percent >= 90) return "danger";
  if (percent >= 75) return "warning";
  return "normal";
}

const TONE_STROKE: Record<Tone, string> = {
  normal: "var(--mpi-focus)",
  warning: "#d9a441",
  danger: "#e05252",
};

export interface ContextRingProps {
  usage?: ContextUsage | null;
}

export function ContextRing({ usage }: ContextRingProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  if (usage === undefined || usage === null) return null;
  const { tokens, contextWindow } = usage;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;

  const rawPercent = usage.percent ?? (tokens === null ? null : (tokens / contextWindow) * 100);
  const percent = rawPercent === null ? null : Math.max(0, rawPercent);
  const waiting = tokens === null || percent === null;
  const shown = percent === null ? 0 : Math.min(100, percent);
  const tone: Tone = waiting ? "normal" : toneOf(shown);
  const label = waiting
    ? "上下文用量待更新"
    : `上下文 ${formatTokens(tokens)} / ${formatTokens(contextWindow)} · ${Math.round(shown)}%`;

  const radius = 8;
  const circumference = 2 * Math.PI * radius;

  return (
    <div className="relative">
      <button
        type="button"
        data-testid="context-ring"
        data-tone={tone}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="group inline-flex size-[22px] items-center justify-center rounded-full text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--mpi-focus)]"
      >
        <svg aria-hidden="true" viewBox="0 0 22 22" className={`size-[18px] ${waiting ? "opacity-40" : ""}`}>
          <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--mpi-border)" strokeWidth="2" />
          {waiting ? null : (
            <circle
              cx="11" cy="11" r={radius} fill="none"
              stroke={TONE_STROKE[tone]} strokeWidth="2" strokeLinecap="round"
              strokeDasharray={`${(shown / 100) * circumference} ${circumference}`}
              transform="rotate(-90 11 11)"
              className="transition-[stroke-dasharray] duration-200 motion-reduce:transition-none"
            />
          )}
        </svg>
      </button>
      <div
        role="tooltip"
        className={`pointer-events-none absolute bottom-full right-0 z-30 mb-1 w-48 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-2 py-1.5 text-[11px] leading-snug text-[var(--mpi-strong)] shadow-xl ${
          open ? "block" : "hidden group-hover:block group-focus-within:block"
        }`}
        data-open={open ? "true" : undefined}
      >
        {waiting ? (
          <p className="text-[var(--mpi-muted)]">上下文将在下一轮更新</p>
        ) : (
          <>
            <p>上下文 {formatTokens(tokens)} / {formatTokens(contextWindow)} · {Math.round(shown)}%</p>
            <p className="text-[var(--mpi-muted)]">剩余 {formatTokens(Math.max(0, contextWindow - tokens))}</p>
          </>
        )}
      </div>
    </div>
  );
}
```

注意：`group-hover` 作用在 `group` 上，但 tooltip 是 `button` 的兄弟节点，`group-hover` 需要 `group` 类在父级 `div` 上。把 `className="group relative"` 放到最外层 `div`，并删掉 `button` 上的 `group`。

`Composer.tsx`：

- import：`import type { CommandInfo, ContextUsage, ModelState, SessionStatus } from "@shared/session.js";`、`import { ContextRing } from "./composer/ContextRing.js";`
- props 增加 `/** 当前上下文占用；缺省时不渲染上下文环。 */ contextUsage?: ContextUsage | null;`，并在解构里加入 `contextUsage`。
- 底部操作区（`<div className="flex shrink-0 items-center gap-2">`）里，模型 chip 之前插入：

```tsx
            <ContextRing usage={contextUsage} />
```

`ChatView.tsx`：`ChatViewProps` 增加 `contextUsage?: ContextUsage | null;`（import 类型），解构加入 `contextUsage` 并在 `<Composer ... />` 上传 `{...(contextUsage === undefined ? {} : { contextUsage })}`。

`AppShell.tsx`：`<ChatView ... />` 增加 `{...(view.state.contextUsage === undefined ? {} : { contextUsage: view.state.contextUsage })}`。用条件展开是为了兼容 `exactOptionalPropertyTypes`（仓库开了该选项时直接传 `undefined` 会报错）。

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/client/context-ring.test.tsx tests/client/composer.test.tsx
npx tsc -p tsconfig.client.json --noEmit
```

**Step 5：提交**

```bash
git add client/src/components/composer/ContextRing.tsx tests/client/context-ring.test.tsx \
  client/src/components/Composer.tsx client/src/components/ChatView.tsx client/src/components/AppShell.tsx \
  tests/client/composer.test.tsx
git commit -m "feat: 输入区显示上下文占用环"
```

---

## Task 4：用户消息气泡的复制按钮不再占位

**Files:**

- 修改 `client/src/components/ChatEntryView.tsx`
- 修改 `tests/client/chat-render.test.tsx`

**Step 1：写失败测试**

在 `tests/client/chat-render.test.tsx` 加入：

```tsx
it("用户气泡的复制按钮绝对定位在气泡外，不再参与宽度", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={[userEntry("你好")]} />);
  const article = screen.getByText("你好").closest("article")!;
  expect(article.className).not.toMatch(/\bgap-2\b/);
  const copy = screen.getByTestId("user-copy");
  expect(copy.className).toMatch(/\babsolute\b/);
  expect(copy).toHaveStyle({ right: "calc(100% + 6px)" });
});
```

（`userEntry` 之类的小工具按该文件里现有条目标造方式写；若文件里直接用内联 `ChatEntry` 对象，就沿用同样写法。）

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/client/chat-render.test.tsx
```

**Step 3：实现**

`ChatEntryView.tsx` 的 `case "user"` 改为：

```tsx
    case "user":
      return (
        <article className="group relative ml-auto w-fit max-w-[90%] rounded-xl border border-[var(--mpi-bubble-border)] bg-[var(--mpi-bubble)] px-3 py-2">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-[var(--mpi-strong)]">{entry.text}</div>
          <div
            data-testid="user-copy"
            className="absolute top-1/2 -translate-y-1/2 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
            style={{ right: "calc(100% + 6px)" }}
          >
            <CopyButton text={entry.text} label="复制消息" />
          </div>
        </article>
      );
```

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/client/chat-render.test.tsx
```

**Step 5：提交**

```bash
git add client/src/components/ChatEntryView.tsx tests/client/chat-render.test.tsx
git commit -m "fix: 用户消息复制按钮不再占气泡右侧空白"
```

---

## Task 5：模型列表平铺

**Files:**

- 修改 `client/src/components/model-picker/ModelList.tsx`
- 修改 `client/src/components/ModelPicker.tsx`
- 修改 `tests/client/model-picker.test.tsx`

**Step 1：写失败测试（改现有断言）**

在 `tests/client/model-picker.test.tsx` 中：

1. 把「按供应商分组、显示前缀，选中模型后切换思考级别」改成：

```tsx
it("平铺模型列表：顺序沿用供应商排序，每行显示 provider/modelId，无分组标题", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  const options = within(screen.getByRole("listbox", { name: "模型" })).getAllByRole("option");
  expect(options.map((option) => option.getAttribute("data-model-key")))
    .toEqual(["relay/m0", "relay/m1", "other/m2"]);
  // 分组标题不再渲染。
  expect(screen.queryByText("Relay")).toBeNull();
  expect(screen.queryByText("other")).toBeNull();
  // 每行主标题保留完整 key。
  expect(options[0]).toHaveAccessibleName(/relay\/m0/);
});
```

2. 把「移动端单栏：选模型后切到级别列表」改成窄面板用例：

```tsx
it("窄屏面板仍是同一份模型列表，点击行立即切换", async () => {
  const originalWidth = window.innerWidth;
  act(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
  });
  try {
    const { setModel } = installMocks();
    seed();
    const user = userEvent.setup();
    renderPicker();
    await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
    expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
    expect(screen.getByRole("listbox", { name: "模型" })).toBeInTheDocument();
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  }
});
```

3. 删除或改写「非当前模型按 thinkingLevelMap 推导级别」（Task 6 会整体替换滑杆用例），本任务先把它改成只验证「滑杆不随悬停改变」的占位断言：

```tsx
it("悬停非当前模型只做视觉高亮，不触发切换", async () => {
  const { setModel } = installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();
  await user.hover(screen.getByRole("option", { name: /relay\/m1/ }));
  expect(setModel).not.toHaveBeenCalled();
});
```

其余用例（搜索、键盘、警告行、加载失败等）保留，只把 `modelsList()` 的用法保持不变——`ModelList` 仍渲染 `role="listbox"` 名为「模型」。

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/client/model-picker.test.tsx
```

**Step 3：实现**

`ModelList.tsx`：

- props 从 `groups: ModelGroup[]` 改为 `models: ModelOption[]`；删除 `ModelGroup` 接口与分组渲染。
- 行内主标题拆成两段：

```tsx
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">
                        <span className="text-neutral-500">{model.provider}/</span>
                        <span className="text-neutral-100">{model.modelId}</span>
                      </span>
                      {model.label === undefined ? null : (
                        <span className="block truncate text-xs text-neutral-500">{model.label}</span>
                      )}
                    </span>
```

- 其余（搜索框、`unavailableLabel` 警告行、空列表、✓/★、右侧上下文窗口与「推理」标记、`role="option"`、`data-model-key`、`onMouseEnter` 高亮）保持不变。

`ModelPicker.tsx`：

- 删除 `buildModelGroups`（连同 `ModelGroup` import），保留 `providersOf`、`matchesQuery`。
- `visibleModels(state, query)` 改为直接遍历 `modelsOf(state)` 过滤：

```ts
function visibleModels(state: ModelState, query: string): ModelOption[] {
  const rank = new Map(providersOf(state).map((provider, index) => [provider.id, index] as const));
  const managedOrder = [
    ...providersOf(state).filter((provider) => provider.managed),
    ...providersOf(state).filter((provider) => !provider.managed).sort((a, b) => a.id.localeCompare(b.id)),
  ].map((provider) => provider.id);
  const order = new Map(managedOrder.map((id, index) => [id, index] as const));
  return modelsOf(state)
    .filter((model) => matchesQuery(state, model, query))
    .sort((a, b) => {
      const left = order.get(a.provider) ?? Number.MAX_SAFE_INTEGER;
      const right = order.get(b.provider) ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
      return a.provider.localeCompare(b.provider);
    });
}
```

（删除未使用的 `rank` 变量；排序必须稳定地保持同 provider 内的原始顺序——`Array.prototype.sort` 在 Node/V8 中稳定。）

- `groups` 的 `useMemo` 换成 `const models = useMemo(() => state === null ? [] : visibleModels(state, query), [state, query]);`
- `<ModelList ... groups={groups} />` 改为 `models={models}`。

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/client/model-picker.test.tsx
npx tsc -p tsconfig.client.json --noEmit
```

**Step 5：提交**

```bash
git add client/src/components/model-picker/ModelList.tsx client/src/components/ModelPicker.tsx tests/client/model-picker.test.tsx
git commit -m "feat: 模型列表改为平铺并显示 provider 前缀"
```

---

## Task 6：思考强度滑杆与面板布局

**Files:**

- 新建 `client/src/components/model-picker/ThinkingSlider.tsx`
- 修改 `client/src/components/ModelPicker.tsx`
- 删除 `client/src/components/model-picker/ThinkingLevelList.tsx`（被滑杆取代；如仍有测试引用，先改测试再删）
- 修改 `tests/client/model-picker.test.tsx`

**Step 1：写失败测试**

把 `tests/client/model-picker.test.tsx` 中与思考级别相关的用例整体替换为（保留 `installMocks` 的 `setThinkingLevel` mock）：

```tsx
it("滑杆按当前模型的服务端级别生成档位，拖动后只在松手时提交一次", async () => {
  const { setThinkingLevel, setModel } = installMocks();
  seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
  const user = userEvent.setup();
  renderPicker();

  const slider = screen.getByRole("slider", { name: "思考强度" });
  expect(slider).toHaveAttribute("aria-valuetext", "low");
  expect(slider).toHaveAttribute("max", "2");

  // 拖动（连续 input）只改本地视觉，不立即提交。
  fireEvent.change(slider, { target: { value: "1" } });
  fireEvent.change(slider, { target: { value: "2" } });
  expect(setThinkingLevel).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider);
  await waitFor(() => expect(setThinkingLevel).toHaveBeenCalledTimes(1));
  expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
  // 调级别不切换模型。
  expect(setModel).not.toHaveBeenCalled();
});

it("键盘方向键调级别并按 150ms 去抖合并提交", async () => {
  vi.useFakeTimers();
  try {
    const { setThinkingLevel } = installMocks();
    seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
    renderPicker();
    const slider = screen.getByRole("slider", { name: "思考强度" });
    fireEvent.change(slider, { target: { value: "1" } });
    fireEvent.change(slider, { target: { value: "2" } });
    expect(setThinkingLevel).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(200));
    await waitFor(() => expect(setThinkingLevel).toHaveBeenCalledTimes(1));
    expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
  } finally {
    vi.useRealTimers();
  }
});

it("点击档位文字立即提交该档位", async () => {
  const { setThinkingLevel } = installMocks();
  seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
  const user = userEvent.setup();
  renderPicker();
  await user.click(screen.getByRole("button", { name: "medium" }));
  await waitFor(() => expect(setThinkingLevel).toHaveBeenCalledWith("s1", "medium"));
});

it("切换模型后滑杆显示服务端返回的 currentThinkingLevel，不自动提交", async () => {
  const { setModel, setThinkingLevel } = installMocks();
  seed({ thinkingLevels: ["low", "medium", "high"], currentThinkingLevel: "low" });
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
  // installMocks 的 setModel 只更新 current 与 thinkingLevels；这里手工模拟 pi 夹取后的级别。
  act(() => {
    const state = useSessionStore.getState().modelStates.get("s1")!;
    useSessionStore.setState({
      modelStates: new Map([["s1", { ...state, currentThinkingLevel: "high" }]]),
    });
  });

  await waitFor(() =>
    expect(screen.getByRole("slider", { name: "思考强度" })).toHaveAttribute("aria-valuetext", "high"),
  );
  expect(setThinkingLevel).not.toHaveBeenCalled();
  expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
});

it("不支持思考的模型显示禁用滑杆", () => {
  installMocks();
  const plain: ModelOption = { provider: "relay", modelId: "plain", reasoning: false };
  seed({ models: [plain], current: plain, thinkingLevels: [], currentThinkingLevel: null });
  renderPicker();
  expect(screen.getByText("该模型不支持思考")).toBeInTheDocument();
  expect(screen.queryByRole("slider", { name: "思考强度" })).toBeNull();
});

it("窄屏时面板渲染为底部面板，遮罩点击关闭", async () => {
  const originalWidth = window.innerWidth;
  act(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  });
  try {
    installMocks();
    seed();
    const onClose = vi.fn();
    renderPicker(onClose);
    expect(screen.getByTestId("model-sheet-backdrop")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByTestId("model-sheet-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  }
});
```

同时把文件顶部 import 补上 `fireEvent`。

**Step 2：跑测试确认失败**

```bash
npx vitest run tests/client/model-picker.test.tsx
```

**Step 3：实现**

`client/src/components/model-picker/ThinkingSlider.tsx`：

```tsx
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

const COMMIT_DEBOUNCE_MS = 150;

export interface ThinkingSliderProps {
  /** 当前模型可用的思考级别；空数组表示不可用。 */
  levels: string[];
  /** 服务端返回的当前生效级别；模型切换后这里是 pi 夹取后的值。 */
  current: string | null;
  /** 正在提交上一条改动时禁用输入，避免连点堆叠。 */
  pending: boolean;
  /** 仅在拖动/点击后提交一次；与当前值相同时不提交。 */
  onCommit(level: string): void;
}

export function ThinkingSlider({ levels, current, pending, onCommit }: ThinkingSliderProps) {
  const currentIndex = current === null ? -1 : levels.indexOf(current);
  const [index, setIndex] = useState(currentIndex < 0 ? 0 : currentIndex);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 服务端值变化（切换模型、回执到达）时同步滑杆，不做本地推算。
  useEffect(() => {
    if (currentIndex >= 0) setIndex(currentIndex);
  }, [currentIndex, levels.length]);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  if (levels.length === 0) {
    return <p data-testid="thinking-unsupported" className="px-3 py-2 text-xs text-[var(--mpi-muted)]">该模型不支持思考</p>;
  }

  function schedule(level: string): void {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (level !== current) onCommit(level);
    }, COMMIT_DEBOUNCE_MS);
  }

  function flush(): void {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const level = levels[index];
    if (level !== undefined && level !== current) onCommit(level);
  }

  function moveTo(next: number): void {
    const clamped = Math.min(Math.max(next, 0), levels.length - 1);
    setIndex(clamped);
    const level = levels[clamped];
    if (level !== undefined) schedule(level);
  }

  return (
    <div className="flex flex-col gap-1 px-3 py-2">
      <div className="flex items-baseline justify-between">
        <label htmlFor="thinking-slider" className="text-xs font-medium uppercase tracking-wide text-neutral-500">
          思考强度
        </label>
        <span className="text-xs text-neutral-300">{levels[index] ?? current ?? ""}</span>
      </div>
      <input
        id="thinking-slider"
        type="range"
        min={0}
        max={levels.length - 1}
        step={1}
        value={index}
        aria-label="思考强度"
        aria-valuetext={levels[index] ?? ""}
        disabled={pending}
        onChange={(event) => moveTo(Number(event.target.value))}
        onPointerUp={flush}
        onKeyUp={() => flush()}
        onBlur={() => flush()}
        className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-neutral-700 accent-[var(--mpi-focus)] disabled:cursor-not-allowed disabled:opacity-40"
      />
      <div className="flex items-center justify-between">
        {levels.map((level, position) => (
          <button
            key={level}
            type="button"
            aria-label={level}
            aria-pressed={position === index}
            disabled={pending}
            onClick={() => {
              setIndex(position);
              if (level !== current) onCommit(level);
            }}
            className={`rounded px-1 text-[11px] transition disabled:cursor-not-allowed ${
              position === index ? "text-neutral-100" : "text-neutral-500 hover:text-neutral-300"
            }`}
          >
            {level}
          </button>
        ))}
      </div>
    </div>
  );
}
```

`ModelPicker.tsx` 改造：

- 删除 `ThinkingLevelList` import、`deriveThinkingLevels`/`levelInfoFor`/`LevelInfo`/`DEFAULT_THINKING_LEVELS`/`MAPPED_ONLY_THINKING_LEVELS`/`thinkingLevelsOf`（若无其它引用）、`activeColumn`/`narrowView`/`levelIndex`/`highlightedIsCurrent`/`levelsSignature`/`moveLevel`/`activateLevel`。
- 保留 `sameModel`、`modelsOf`、`visibleModels`、`highlight`、`moveModel`、`activateModel`、`switchChain`、`selectModel`、默认模型相关逻辑。
- 当前模型与级别：

```ts
  const currentModel = state?.current ?? null;
  const currentLevel = state?.currentThinkingLevel ?? null;
  const currentLevels = state === null ? [] : thinkingLevelsOf(state);
```

（保留一个最小的 `thinkingLevelsOf`：`return Array.isArray(state.thinkingLevels) ? state.thinkingLevels : [];`）

- `selectLevel` 简化为只提交级别，不再切换模型：

```ts
  function selectLevel(level: string): void {
    setError(null);
    setPending(true);
    void enqueue(async () => {
      const latest = currentState();
      if (latest === null || latest.currentThinkingLevel === level) return;
      await setThinkingLevel(sessionId, level);
    }).then(
      () => setPending(false),
      (err: unknown) => {
        setError(errorMessage(err));
        setPending(false);
      },
    );
  }
```

- 键盘处理只保留 ↑↓（移动高亮）与 Enter（切换模型）、Esc（关闭）；删除 ←→ 换栏。
- 面板结构（替换返回的 JSX 主体）：

```tsx
    <div ref={rootRef} role="dialog" aria-label="模型与思考级别" aria-busy={pending || undefined}
      style={style} onKeyDown={handleKeyDown}
      className={...}>
      <div className="flex items-start gap-2 border-b border-neutral-800 px-3 py-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-tight">模型与思考级别</h2>
          <p className="truncate text-[11px] text-neutral-500">
            {currentModel === null ? "未选择模型" : `${modelKey(currentModel)} · 下一轮生效`}
          </p>
        </div>
        <button type="button" aria-label="关闭模型选择器" onClick={onClose}
          className="ml-auto rounded px-2 py-0.5 text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100">
          ×
        </button>
      </div>

      {error === null ? null : (
        <p role="alert" className="border-b border-red-900/50 bg-red-950/40 px-3 py-1.5 text-sm text-red-300">{error}</p>
      )}

      {state === null ? (
        error === null ? <p className="px-3 py-6 text-sm text-neutral-500">正在加载模型状态…</p> : null
      ) : (
        <>
          <div className="flex min-h-0 flex-1 flex-col">
            <ModelList
              models={models}
              query={query}
              unavailableLabel={unavailableLabel}
              currentKey={currentModel === null ? null : modelKey(currentModel)}
              defaultKey={newDefault === null ? null : modelKey(newDefault)}
              highlightedKey={highlightedKey}
              searchRef={searchRef}
              active
              onQueryChange={setQuery}
              onHighlight={highlight}
              onSelect={selectModel}
              onActivate={() => undefined}
            />
          </div>
          <div className="border-t border-neutral-800">
            <ThinkingSlider
              levels={currentLevels}
              current={currentLevel}
              pending={pending}
              onCommit={selectLevel}
            />
          </div>
        </>
      )}

      <div className="flex items-center gap-2 border-t border-neutral-800 px-3 py-2">…现有默认按钮行保持不变…</div>
    </div>
```

- 定位与窄屏：桌面宽度改为 `Math.min(430, viewport.width - 16)`，向上/向下沿用现有 `vertical` 逻辑；`narrow` 时改成底部面板：

```ts
  const style: CSSProperties = narrow
    ? { position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 50, maxHeight: "85vh" }
    : { position: "fixed", left, width: popoverWidth, maxHeight: Math.max(200, viewport.height - 24), zIndex: 50, ...vertical };
```

- 窄屏外观：根 `div` 的类名在 `narrow` 时用 `rounded-t-2xl rounded-b-none border-x-0 border-b-0 pb-[env(safe-area-inset-bottom)]`；并在根 `div` 之前渲染遮罩：

```tsx
      {narrow ? (
        <div
          data-testid="model-sheet-backdrop"
          onClick={onClose}
          className="fixed inset-0 z-40 bg-black/50"
          aria-hidden="true"
        />
      ) : null}
```

注意返回多个节点时需要 `<>{...}</>` 包裹，`rootRef` 仍在面板根节点上（点击外部关闭的 `contains` 判断不受遮罩影响，因为遮罩自己调用 `onClose`）。

- 模型列表在面板里的高度：`ModelList` 根节点已有 `min-h-0 flex-1`；给它在桌面面板里保留 `h-64` 语义即可（用外层的 `flex min-h-0 flex-1` 容器即可，无需写死高度）。

- 删除 `client/src/components/model-picker/ThinkingLevelList.tsx`；确认 `grep -rn "ThinkingLevelList" client src tests` 无引用。

**Step 4：跑测试确认通过**

```bash
npx vitest run tests/client/model-picker.test.tsx tests/client/composer.test.tsx tests/client/model-picker-default.test.tsx
npx tsc -p tsconfig.client.json --noEmit
```

**Step 5：提交**

```bash
git add client/src/components/model-picker client/src/components/ModelPicker.tsx tests/client/model-picker.test.tsx
git commit -m "feat: 思考强度改为离散滑杆并重排模型面板"
```

---

## Task 7：假 pi、端到端测试与文档收尾

**Files:**

- 修改 `e2e/server.ts`（会话场景加 `get_session_stats` 返回 `contextUsage`）
- 修改 `e2e/commands.spec.ts`
- 修改 `docs/superpowers/specs/2026-12-01-m-pi-composer-polish-design.md`（状态行）
- 修改 `AGENTS.md`（若需要补充「输入区上下文环」这一能力）

**Step 1：写失败测试**

`e2e/commands.spec.ts` 的模型选择器段落改为：

```ts
  // `/model` 打开模型与思考级别选择器：模型列表在上，思考滑杆在下。
  await composer.fill("/model");
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await page.keyboard.press("Enter");
  const modelDialog = page.getByRole("dialog", { name: "模型与思考级别" });
  await expect(modelDialog).toBeVisible();
  await expect(modelDialog.getByRole("listbox", { name: "模型" })).toBeVisible();
  await expect(
    modelDialog.getByRole("option", { name: /anthropic\/claude-sonnet-4/ }),
  ).toBeVisible();
  await expect(modelDialog.getByRole("slider", { name: "思考强度" })).toBeVisible();
  // 模型列表平铺：不再有分组标题。
  await expect(modelDialog.getByText("Anthropic")).toHaveCount(0);
  await modelDialog.getByRole("button", { name: "关闭模型选择器" }).click();
  await expect(modelDialog).toBeHidden();

  // 输入区显示上下文占用环（假 pi 的统计会返回 contextUsage）。
  const ring = page.getByRole("button", { name: /上下文/ });
  await expect(ring).toBeVisible();
```

（「Anthropic」是 e2e 假 models 里 provider 的展示名；请以 `e2e/server.ts` 里的实际 `modelsJson`/假 models 返回为准，改成真实存在的展示名。）

`e2e/server.ts`：在会话场景构造处加一个可重复的统计步骤（在 `steps` 数组里加）：

```ts
      { match: "get_session_stats", repeat: true, response: {
        contextUsage: { tokens: 4200, contextWindow: 200000, percent: 2.1 },
      } },
```

**Step 2：跑测试确认失败**

```bash
npm run test:e2e -- e2e/commands.spec.ts
```

**Step 3：实现**

- 若 e2e 的模型列表里 provider 无展示名，则把断言改成 `expect(modelDialog.getByRole("listbox", { name: "模型" }).getByRole("group")).toHaveCount(0)`（或用 `data-testid="model-group"` 不存在来断言，前提是旧实现有该标记；旧实现没有，所以改为断言列表选项数量等于模型数量）。
- `docs/superpowers/specs/2026-12-01-m-pi-composer-polish-design.md` 顶部加一行：`状态：已实现（2026-12-01）。`
- `AGENTS.md` 的「当前状态」段落补一句：输入区显示上下文占用环，数据由服务端缓存并随 V2 补丁推送。

**Step 4：跑全套验证**

```bash
npm test
npm run build
npm run test:e2e
```

**Step 5：提交**

```bash
git add e2e/server.ts e2e/commands.spec.ts docs/superpowers/specs/2026-12-01-m-pi-composer-polish-design.md AGENTS.md
git commit -m "test: 端到端覆盖模型面板与上下文环"
```

---

## 验收清单

- [ ] `npm test` 全绿（含 `tests/performance`）。
- [ ] `npm run build` 无 TS 错误。
- [ ] `npm run test:e2e` 全绿。
- [ ] 用户气泡：悬停前后宽度不变，复制按钮仍可点击并有「已复制」反馈。
- [ ] 模型面板：桌面向上展开约 430px；窄屏为底部面板且滑杆不用滚到底；Esc/遮罩/关闭按钮都能关闭。
- [ ] 滑杆：拖动只提交一次；键盘 ←→ 去抖合并；切换模型显示服务端 `currentThinkingLevel` 且不自动提交。
- [ ] 上下文环：无数据不渲染；`tokens: null` 显示等待态；75%/90% 变色；触摸可点开数字。
- [ ] `sessionUpdate` 摘要不带 `contextUsage`；`PROTOCOL_VERSION` 仍为 2。
