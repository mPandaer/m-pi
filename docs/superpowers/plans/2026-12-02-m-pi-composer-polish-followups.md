# 输入区打磨后续修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修掉 `feat/composer-polish` 终审后遗留的 1 条 Important、6 条交互/视觉 minor 与 7 条测试强度缺口。

**Architecture:** 全部改动落在客户端组件层与服务端一条命令的兜底路径上，不新增协议字段、不改 `PROTOCOL_VERSION`、不动 pi 内核/会话 JSONL/单一写入者/客户端 store 结构。行为修复用 TDD 落在既有测试文件里；需要几何证据的用 Playwright 在窄屏与桌面各断言一次。

**Tech Stack:** TypeScript、React 19、Tailwind（IDEA Dark CSS 变量）、Vitest + @testing-library、Playwright、Node 24 服务端（无框架）、pi 1.7 RPC。

**Spec:** `docs/superpowers/specs/2026-12-01-m-pi-composer-polish-design.md`（前序设计；本计划的取舍见下方 Constraints 与各任务说明）

## 分支与工作树

继续在既有工作树 `/home/lwh/agent-work/m-pi/.claude/worktrees/composer-polish`、分支 `feat/composer-polish` 上开发。该分支尚未合并，本计划是它的后续修复，不另开分支——否则会产生两条互相依赖的未合并分支。

## Global Constraints

- 本机 shell 导出 `NODE_ENV=production`，所有 vitest / playwright 命令必须写成 `NODE_ENV=test …`，否则 React 测试因生产构建缺少 `act` 假失败。
- bash 工具有约 60s 软超时：单测按文件或 `-t` 过滤运行；Playwright 用 `-g` 过滤单个用例；不要跑全量套件。
- `PROTOCOL_VERSION` 保持 `2`；`contextUsage` 继续可选；不新增 PatchOp、WS 消息类型或 RPC 方法。
- 不改 pi 内核、会话 JSONL 的写入权、`src/server/sessions/manager.ts` 的单写入者不变量；不改 `client/src/store/session.ts` 的对外结构。
- 视觉只使用 `client/src/styles.css` 的 IDEA Dark 变量（`--mpi-*`）；窄屏与桌面都要成立。
- 提交信息用中文，风格沿用现有 `fix: …` / `feat: …` / `test: …`；每个任务一个提交。
- 每个任务先写失败测试再实现（纯测试任务除外），并在报告里写出失败→通过的用例名。

## Review Focus

1. **旧面板排队的默认写入覆盖更新的意图** —— 用户清了默认，几秒后又出现旧默认（Task 1）。
2. **极窄视口下"复制失败"标签跑出视口** —— 390px 长消息时标签被裁或溢出（Task 2）。
3. **保存默认期间面板整体不可用** —— 设置写入慢时切换模型/调级别无响应（Task 3）。
4. **hover/focus/点击三态互相接管导致 tooltip 关不掉** —— 鼠标第二次点击、触控笔点按（Task 4）。
5. **一次统计 RPC 抖动让 `/session` 整体失败** —— 冷启动读会话直接报错（Task 7）。

---

### Task 1: 默认项写入的意图纪元

**Files:**
- Create: `client/src/lib/default-writes.ts`
- Modify: `client/src/components/ModelPicker.tsx`（`saveAsNewDefault`、`followPiDefault`）
- Test: `tests/client/model-picker-default.test.tsx`

**Interfaces:**
- Produces:
  - `export interface DefaultWriteToken { readonly isLatest: () => boolean }`
  - `export function beginDefaultWrite(): DefaultWriteToken` —— 每次调用递增模块级计数器并返回该次令牌；`isLatest()` 表示调用后没有更新的写意图。
  - `export function resetDefaultWritesForTest(): void` —— 仅测试用，重置计数器（`beginDefaultWrite` 的模块级状态跨测试共享）。

- [ ] **Step 1: 写失败测试**

先在文件顶部准备 store 还原（该文件现在没有）：

```tsx
import { beginDefaultWrite, resetDefaultWritesForTest } from "../../client/src/lib/default-writes.js";

const ORIGINAL = useSessionStore.getState();

beforeEach(() => {
  useSessionStore.setState({ modelStates: new Map(), error: null });
  resetDefaultWritesForTest();
});

afterEach(() => {
  useSessionStore.setState({
    modelStates: new Map(),
    setModel: ORIGINAL.setModel,
    setThinkingLevel: ORIGINAL.setThinkingLevel,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
```

新增用例：

```tsx
it("旧面板排队的保存不会覆盖之后发起的清空", async () => {
  const calls = stubFetch(() => ({ provider: "relay", modelId: "m0", thinkingLevel: "low" }));
  seed();
  let releaseLevel: () => void = () => undefined;
  const levelGate = new Promise<void>((resolve) => { releaseLevel = resolve; });
  useSessionStore.setState({
    setThinkingLevel: vi.fn(async (_id: string, level: string) => {
      await levelGate;
      const latest = useSessionStore.getState().modelStates.get("s1")!;
      const next = { ...latest, currentThinkingLevel: level };
      useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
      return next;
    }),
  });
  const user = userEvent.setup();

  const first = renderPicker();
  await user.click(screen.getByRole("button", { name: "high" }));
  await user.click(screen.getByRole("button", { name: "设为新会话默认" }));
  first.unmount();

  renderPicker();
  await user.click(screen.getByRole("button", { name: "跟随 pi 默认" }));
  await waitFor(() => expect(putCalls(calls).map((call) => call.body)).toEqual(["null"]));
  releaseLevel();

  await waitFor(() => expect(putCalls(calls)).toHaveLength(1));
  expect(putCalls(calls)[0]!.body).toBe("null");
});
```

该文件顶部 `STATE.thinkingLevels` 目前是 `["low"]`，档位按钮只有 `low`，无法切换。把 `STATE.thinkingLevels` 改为 `["low", "high"]`（`M0/M1` 的 `thinkingLevelMap` 已含 `high`），并确认既有 3 条用例仍绿。

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker-default.test.tsx -t "旧面板排队的保存"`
Expected: FAIL —— 存在一个 `body` 为 `{"provider":"relay",...}` 的 PUT。

- [ ] **Step 3: 实现纪元并接进面板**

`client/src/lib/default-writes.ts`：

```ts
let latestWrite = 0;

export interface DefaultWriteToken {
  readonly isLatest: () => boolean;
}

/** 每次新的默认项写意图取一次令牌；更强的意图会让旧令牌失效。 */
export function beginDefaultWrite(): DefaultWriteToken {
  const token = ++latestWrite;
  return { isLatest: () => token === latestWrite };
}

export function resetDefaultWritesForTest(): void {
  latestWrite = 0;
}
```

`ModelPicker.saveAsNewDefault()`：

- 函数体第一行（在 `setError` 之前）取 `const token = beginDefaultWrite();`；
- 排队任务里，**在 `await setNewSessionDefault(...)` 之前**加 `if (!token.isLatest()) return;`；
- `setNewDefault(value)` 回写前同样检查 `token.isLatest()`。

`followPiDefault()`：进入时取 `const token = beginDefaultWrite();`，`setNewSessionDefault(null).then` 的成功分支在 `setNewDefault(value)` 与 `setDefaultPending(false)` 前检查 `token.isLatest()`（`defaultPending` 无论如何都要复位，避免按钮永久禁用）。

理由：令牌必须在**用户点击的同步瞬间**取，排队与网络都由它之后的事情决定；PUT 前判latest 才能保证"后点的清空一定赢"。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker-default.test.tsx`
Expected: PASS（含既有 3 条默认项用例）。

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/default-writes.ts client/src/components/ModelPicker.tsx tests/client/model-picker-default.test.tsx
git commit -m "fix: 默认项写入按点击顺序取号，旧面板不再覆盖新意图"
```

---

### Task 2: 窄屏"复制失败"反馈改挂气泡下方

**Files:**
- Modify: `client/src/components/CopyButton.tsx`
- Modify: `client/src/components/ChatEntryView.tsx`
- Test: `tests/client/chat-render.test.tsx`、`e2e/idea-dark.spec.ts`

**Interfaces:**
- Produces: `CopyButtonProps` 新增 `onStateChange?(state: CopyState): void`，`export type CopyState = "idle" | "copied" | "failed"`；每次 `state` 变化后通过 `useEffect` 回调一次。默认不传时行为与现在完全一致（所有其他调用点不受影响）。
- 用户气泡的失败标签不再由 `CopyButton` 自绘，而是 `ChatEntryView` 在气泡内绘制：`data-testid="copy-failure"`、`absolute right-0 top-full mt-1`。

理由（这是本任务唯一容易做错的地方）：失败标签若留在复制槽里，槽本身是 `absolute right-[calc(100%+6px)]`（在气泡左侧），标签只能向左生长；长消息气泡已占 90% 宽，左边只剩约 10% 视口，标签一定出界。把标签挂到气泡（`article` 是 `relative`）内部的右下角，右边缘与气泡右边缘对齐、向左生长，宽度只要小于内容列就永远在视口内。

- [ ] **Step 1: 写失败测试（单元）**

仿照该文件既有 `用户气泡复制失败时反馈不折行，按钮可访问名不变` 的写法：

```tsx
it("用户气泡的复制失败反馈挂在气泡下方，按钮不被撑宽", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error("拒绝")) },
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  renderChat([{ id: "u", type: "user", text: "你好" }]);

  const copy = screen.getByRole("button", { name: "复制消息" });
  fireEvent.click(copy);
  const failure = await screen.findByTestId("copy-failure");
  expect(failure).toHaveTextContent("复制失败");
  expect(failure.className).toContain("top-full");
  expect(failure.className).toContain("right-0");
  // 失败不再把按钮撑宽：成功与失败都是 28px 图标按钮。
  expect(copy.className).toContain("w-7");
  expect(screen.getByTestId("user-copy")).not.toContainElement(failure);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/chat-render.test.tsx -t "复制失败反馈挂在气泡下方"`
Expected: FAIL —— 找不到 `copy-failure`。

- [ ] **Step 3: 实现**

`CopyButton.tsx`：

```tsx
export type CopyState = "idle" | "copied" | "failed";

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
  onStateChange?(state: CopyState): void;
}
```

在组件里加 `useEffect(() => { onStateChange?.(state); }, [state, onStateChange])`（`onStateChange` 由调用方用 `useCallback` 稳定，或允许每帧重跑——回调幂等）。

`ChatEntryView.tsx`：把 `case "user"` 的分支抽成同文件的 `function UserBubble({ entry }: { entry: ChatEntry })`（`ChatEntry` 来自 `@shared/session.js`，`entry.type` 已是联合类型；hooks 不能写在 switch 分支里），组件内 `const [failed, setFailed] = useState(false)`：

```tsx
<article className="group relative ml-auto w-fit max-w-[90%] …">
  <div className="…">{entry.text}</div>
  <div data-testid="user-copy" className="absolute top-1/2 -translate-y-1/2 whitespace-nowrap …" style={{ right: "calc(100% + 6px)" }}>
    <CopyButton text={entry.text} label="复制消息" onStateChange={(state) => setFailed(state === "failed")} />
  </div>
  {failed ? (
    <span
      data-testid="copy-failure"
      className="pointer-events-none absolute right-0 top-full mt-1 whitespace-nowrap rounded border border-red-900/50 bg-red-950/80 px-1.5 py-0.5 text-xs text-red-300"
    >
      复制失败
    </span>
  ) : null}
</article>
```

`CopyButton` 自身的 `inline` 失败内联标签保留（助手回复等其它调用点继续用它）。

- [ ] **Step 4: 跑单测确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/chat-render.test.tsx`
Expected: PASS（含既有复制成功/失败、几何、可访问名用例）。

- [ ] **Step 5: 写窄屏几何 e2e**

`e2e/idea-dark.spec.ts` 增加：

```ts
test("窄屏复制失败标签完整落在视口内且不撑宽气泡", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    Document.prototype.execCommand = () => false;
  });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const text = "这是一条会占满气泡宽度的用户消息".repeat(4);
  await page.getByLabel("输入消息").fill(text);
  await page.keyboard.press("Enter");
  const article = page.getByTestId("chat-scroll").locator("article").filter({ hasText: text }).first();
  const bubbleBefore = (await article.boundingBox())!;
  await article.getByRole("button", { name: "复制消息" }).click();
  const failure = page.getByTestId("copy-failure");
  await expect(failure).toBeVisible();
  const box = (await failure.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  const bubbleAfter = (await article.boundingBox())!;
  expect(Math.abs(bubbleAfter.width - bubbleBefore.width)).toBeLessThan(1);
});
```

- [ ] **Step 6: 跑 e2e 确认通过**

Run: `NODE_ENV=test npx playwright test e2e/idea-dark.spec.ts -g "窄屏复制失败标签"`
Expected: 1 passed。

- [ ] **Step 7: 提交**

```bash
git add client/src/components/CopyButton.tsx client/src/components/ChatEntryView.tsx tests/client/chat-render.test.tsx e2e/idea-dark.spec.ts
git commit -m "fix: 窄屏复制失败反馈改挂气泡下方，避免被裁"
```

### Task 3: 保存默认不再占住会话操作队列

**Files:**
- Modify: `client/src/components/ModelPicker.tsx`（`saveAsNewDefault`）
- Test: `tests/client/model-picker-default.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `beginDefaultWrite()/DefaultWriteToken`。
- Produces: 无新导出；`saveAsNewDefault` 的语义变为"先等模型/级别队列落定并取快照，再在队列之外等待设置写入"。

- [ ] **Step 1: 写失败测试**

```tsx
function stubFetchDeferredPut(gate: () => Promise<void>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (method === "PUT") {
      await gate();
      return { ok: true, status: 200, json: async () => null } as Response;
    }
    const value = method === "GET" && String(input).includes("new-session-default")
      ? null
      : null;
    return { ok: true, status: 200, json: async () => value } as Response;
  }));
  return calls;
}

it("保存默认期间仍可切换模型", async () => {
  let releasePut: () => void = () => undefined;
  const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
  const calls = stubFetchDeferredPut(() => putGate);
  seed();
  const setModel = vi.fn(async (_id: string, provider: string, modelId: string) => {
    const latest = useSessionStore.getState().modelStates.get("s1")!;
    const model = latest.models.find((item) => item.provider === provider && item.modelId === modelId) ?? null;
    const next = { ...latest, current: model };
    useSessionStore.setState({ modelStates: new Map([["s1", next]]) });
    return next;
  });
  useSessionStore.setState({ setModel });
  const user = userEvent.setup();
  renderPicker();

  await user.click(screen.getByRole("button", { name: "设为新会话默认" }));
  await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));

  await user.click(screen.getByRole("option", { name: /relay\/m1/ }));
  await waitFor(() => {
    expect(useSessionStore.getState().modelStates.get("s1")!.current!.modelId).toBe("m1");
  });
  releasePut();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker-default.test.tsx -t "保存默认期间仍可切换模型"`
Expected: FAIL —— 点击 `relay/m1` 后 `current` 仍是 `m0`（排队等待 PUT）。

- [ ] **Step 3: 实现**

`saveAsNewDefault()` 改成两段：

```ts
const token = beginDefaultWrite();
setError(null);
setDefaultPending(true);
const levelCommit = sliderRef.current?.flushKeyboardDraft();
try {
  const payload = await enqueue(async () => {
    if (await levelCommit === false) return null;
    if (!token.isLatest()) return null;
    const current = currentState();
    const model = current?.current ?? null;
    if (model === null) return null;
    const level = current?.currentThinkingLevel ?? null;
    return { provider: model.provider, modelId: model.modelId, ...(level === null ? {} : { thinkingLevel: level }) };
  });
  if (payload !== null && token.isLatest()) {
    const value = await setNewSessionDefault(payload);
    if (token.isLatest()) setNewDefault(value);
  }
} catch (err: unknown) {
  setError(errorMessage(err));
} finally {
  setDefaultPending(false);
}
```

`enqueue` 在返回 payload 后即释放队列，`defaultPending` 只锁两个默认按钮。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker-default.test.tsx tests/client/model-picker.test.tsx`
Expected: PASS（Task 1 与既有默认项/级别用例全绿）。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ModelPicker.tsx tests/client/model-picker-default.test.tsx
git commit -m "fix: 保存新会话默认不再占住模型与级别队列"
```

---

### Task 4: 上下文环的显式开合状态（含触控笔）

**Files:**
- Modify: `client/src/components/composer/ContextRing.tsx`
- Test: `tests/client/context-ring.test.tsx`

**Interfaces:**
- Produces: 无导出变化；内部状态由 `hovered/focused/clickedOpen` 变为 `hovered/focused/explicit: boolean | null`，`expanded = explicit ?? (hovered || focused)`。

- [ ] **Step 1: 写失败测试**

```tsx
it("鼠标点击两次收起，悬停与焦点不再接管", async () => {
  const user = userEvent.setup();
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  await user.hover(ring);
  await user.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  await user.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  await user.unhover(ring);
  await user.hover(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
});

it("触控笔点按按点按语义开合并清除悬停/焦点接管", () => {
  render(<ContextRing usage={{ tokens: 50000, contextWindow: 200000, percent: 25 }} />);
  const ring = screen.getByRole("button", { name: /上下文/ });
  fireEvent.pointerDown(ring, { pointerType: "pen", button: 0 });
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "true");
  fireEvent.pointerDown(ring, { pointerType: "pen", button: 0 });
  fireEvent.click(ring);
  expect(ring).toHaveAttribute("aria-expanded", "false");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/context-ring.test.tsx -t "鼠标点击两次收起"`
Expected: FAIL —— 第二次点击后仍 `aria-expanded="true"`。

- [ ] **Step 3: 实现**

- `const [explicit, setExplicit] = useState<boolean | null>(null);`，删除 `touch` ref 与 `clickedOpen`；
- `const expanded = explicit ?? (hovered || focused);`
- `onPointerEnter`：`if (event.pointerType === "mouse") setHovered(true)`；`onPointerLeave`：`setHovered(false); setExplicit(null);`
- `onPointerDown`：`if (event.pointerType !== "mouse") { setHovered(false); setFocused(false); }`
- `onFocus`：`if (explicit === null) setFocused(true)`（触屏/笔残留的 focus 不再打开提示）；`onBlur`：`setFocused(false); setExplicit(null);`
- `onClick`：`setExplicit((value) => value === true ? false : true)`

语义：`explicit` 一旦存在就压过 hover/focus；离开或失焦后回到隐式规则。触屏的"点开-点关"与鼠标"点开-点关"因此共用一条路径。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/context-ring.test.tsx`
Expected: PASS（含既有触摸、悬停、键盘用例）。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/composer/ContextRing.tsx tests/client/context-ring.test.tsx
git commit -m "fix: 上下文环点击开合不再被悬停与焦点接管"
```

---

### Task 5: 思考强度滑杆让出纵向手势

**Files:**
- Modify: `client/src/components/model-picker/ThinkingSlider.tsx`
- Test: `tests/client/model-picker.test.tsx`

**Interfaces:**
- Produces: 无导出变化；滑杆新增 `touch-action: pan-y`。

- [ ] **Step 1: 写失败测试**

```tsx
it("思考强度滑杆把纵向手势让给面板滚动", async () => {
  seed();
  renderPicker();
  const slider = await screen.findByRole("slider", { name: "思考强度" });
  expect(slider.className).toContain("[touch-action:pan-y]");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx -t "纵向手势让给面板滚动"`
Expected: FAIL。

- [ ] **Step 3: 实现**

在 `<input type="range">` 的 `className` 末尾追加 ` [touch-action:pan-y]`（与既有 `h-6 w-full …` 同一串，注意保留 `disabled:` 等既有类）。横向拖动仍由 range 原生处理。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx -t "纵向手势让给面板滚动"`
Expected: PASS。

- [ ] **Step 5: 窄屏 e2e：从滑杆起手竖拖会滚动面板**

`e2e/commands.spec.ts` 的 150px 视口用例之后追加：

```ts
test("极矮视口从思考滑杆起手竖拖滚动面板而不是改档位", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 150 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByTestId("composer-model").click();
  const dialog = page.getByRole("dialog", { name: "模型与思考级别" });
  const slider = dialog.getByRole("slider", { name: "思考强度" });
  // 先滚到底，保证滑杆可见且下方还有可回滚的余量。
  await dialog.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(slider).toBeVisible();
  const before = await dialog.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(60);
  const level = await slider.getAttribute("aria-valuetext");
  const box = (await slider.boundingBox())!;
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 + 60 }] });
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  // 手指向下拖：内容随之下移，面板 scrollTop 应变小。
  await expect.poll(() => dialog.evaluate((el) => el.scrollTop)).toBeLessThan(before);
  expect(await slider.getAttribute("aria-valuetext")).toBe(level);
});
```

- [ ] **Step 6: 跑 e2e**

Run: `NODE_ENV=test npx playwright test e2e/commands.spec.ts -g "极矮视口从思考滑杆起手竖拖"`
Expected: 1 passed。若 Chromium 对 CDP 触摸与原生 range 的合成不稳定（连续 3 次运行结果不一致），删掉这条 e2e，改为在报告中记录"仅 class 断言 + 需真机手测"，并保留 Step 1 的单测。

- [ ] **Step 7: 提交**

```bash
git add client/src/components/model-picker/ThinkingSlider.tsx tests/client/model-picker.test.tsx e2e/commands.spec.ts
git commit -m "fix: 思考强度滑杆把纵向手势让给面板滚动"
```

---

### Task 6: 模型身份 key 与显示 key 分离

**Files:**
- Modify: `client/src/components/model-picker/ModelList.tsx`
- Modify: `client/src/components/ModelPicker.tsx`
- Test: `tests/client/model-picker.test.tsx`

**Interfaces:**
- Produces: `export function modelIdentity(model: { provider: string; modelId: string }): string` —— 返回 `${provider}\u0000${modelId}`，用于 React key 与所有相等比较。
- `modelKey()` 保留，仅用于显示与 `data-model-key`。
- `ModelListProps` 的 `currentKey/defaultKey/highlightedKey/onHighlight` 值改为身份字符串（属性名不变）。

- [ ] **Step 1: 写失败测试**

```tsx
it("provider 或 modelId 含斜杠时两行仍是不同条目", async () => {
  const tricky: ModelState = {
    models: [
      { provider: "a/b", modelId: "c", label: "Slash One" },
      { provider: "a", modelId: "b/c", label: "Slash Two" },
    ],
    current: { provider: "a/b", modelId: "c" },
    thinkingLevels: ["low"],
    currentThinkingLevel: "low",
    providers: [{ id: "a/b", managed: false }, { id: "a", managed: false }],
  };
  useSessionStore.setState({ modelStates: new Map([["s1", tricky]]) });
  renderPicker();
  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  expect(options[0]).toHaveAttribute("data-model-key", "a/b/c");
  expect(options[1]).toHaveAttribute("data-model-key", "a/b/c");
  expect(options[0]).toHaveAttribute("data-current", "true");
  expect(options[1]).not.toHaveAttribute("data-current");
});
```

`seed` 前先 `vi.spyOn(console, "error")` 并断言未收到重复 key 警告，测试结束后恢复。

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx -t "含斜杠"`
Expected: FAIL —— 两行都 `data-current="true"`，且 React 打出 duplicate key 警告。

- [ ] **Step 3: 实现**

- `ModelList.tsx`：新增 `modelIdentity()`；`models.map` 内 `const identity = modelIdentity(model); const key = modelKey(model);`，React `key={identity}`、`current = identity === currentKey`、`isDefault`、`highlighted` 同样用 identity，`onMouseEnter={() => onHighlight(identity)}`；`data-model-key={`${key}`}` 与 `aria-label` 保持用 `key`。
- `ModelPicker.tsx`：`highlightedKey`、`currentKey`、`defaultKey`、`<ThinkingSlider key=…>`、`highlight()` 的入参与比较全部改用 `modelIdentity(...)`；`unavailableLabel` 与标题行仍用 `modelKey(...)` 显示。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx tests/client/model-picker-default.test.tsx tests/client/session-store.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/model-picker/ModelList.tsx client/src/components/ModelPicker.tsx tests/client/model-picker.test.tsx
git commit -m "fix: 模型列表用身份 key 比较，避免含斜杠的标识冲突"
```

---

### Task 7: `/session` 在共享统计请求失败时自己兜底一次

**Files:**
- Modify: `src/server/sessions/manager.ts`（`getSessionStats`）
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Consumes: `requestStatsOnce(session, proc)`（返回 `{ promise, reused }`）、`requestSessionStats(client)`。
- Produces: 无新导出；`getSessionStats` 在共享 promise 被拒时对同一进程重试一次私有请求，失败才抛错。

- [ ] **Step 1: 写失败测试**

```ts
it("共享统计请求失败时 /session 自己重试一次", async () => {
  const harness = await startFake({
    steps: [
      { match: "get_session_stats", error: "统计暂不可用" },
      { match: "set_model", response: {} },
      { match: "get_session_stats", response: { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } } },
    ],
  });
  const session = await harness.openSession();
  harness.run((manager) => manager.setModel(session.id, "relay", "m1"));
  await harness.waitForCall("get_session_stats");
  await expect(harness.manager.getSessionStats(session.id)).resolves.toMatchObject({
    contextUsage: { contextWindow: 100 },
  });
});
```

（按 `tests/session-manager.test.ts` 现有 harness 写法落地：该文件用 `steps`/`calls` 与 `manager` 直接驱动；不要新造 harness。）

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/session-manager.test.ts -t "共享统计请求失败"`
Expected: FAIL —— `getSessionStats` 以"统计暂不可用"拒绝。

- [ ] **Step 3: 实现**

```ts
async getSessionStats(sessionId) {
  const session = await ensureRunning(sessionId);
  const proc = session.proc;
  if (proc === undefined || proc.exited) throw new Error(`会话未运行：${sessionId}`);
  try {
    return await requestStatsOnce(session, proc).promise;
  } catch (error) {
    // 共享请求可能属于后台刷新：命令自己再试一次，避免一次抖动让 /session 整体失败。
    if (session.proc !== proc || proc.exited) throw error;
    return requestSessionStats(proc.client);
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/session-manager.test.ts -t "统计"`
Expected: PASS（含全部统计相关用例）。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts tests/session-manager.test.ts
git commit -m "fix: 共享统计失败时 /session 兜底重试一次"
```

---

### Task 8: 模型面板的搜索字段与固定行回归网

**Files:**
- Modify: `client/src/components/ModelPicker.tsx`（给三行加 `data-testid`）
- Test: `tests/client/model-picker.test.tsx`

**Interfaces:**
- Produces: `data-testid="model-panel-header" / "model-panel-levels" / "model-panel-footer"`。

- [ ] **Step 1: 写失败的测试**

在 `tests/client/model-picker.test.tsx` 增加 4 条（沿用该文件的 `seed`/`renderPicker`/`modelsList`/`installMocks` helper）：

```tsx
it("搜索可只命中供应商显示名", async () => {
  installMocks();
  seed({ providers: [{ id: "other", name: "Other Lab", managed: false }, ...PROVIDERS] });
  const user = userEvent.setup();
  renderPicker();

  await user.type(screen.getByLabelText("搜索模型"), "lab");
  expect(modelsList().getAllByRole("option")).toHaveLength(1);
  expect(modelsList().getByRole("option", { name: /other\/m2/ })).toBeInTheDocument();
});

it("搜索可只命中模型显示名", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();

  await user.type(screen.getByLabelText("搜索模型"), "Zero");
  expect(modelsList().getAllByRole("option")).toHaveLength(1);
  expect(modelsList().getByRole("option", { name: /relay\/m0/ })).toBeInTheDocument();
});

it("搜索忽略大小写且无结果时给出空态", async () => {
  installMocks();
  seed();
  const user = userEvent.setup();
  renderPicker();
  const search = screen.getByLabelText("搜索模型");

  await user.type(search, "RELAY");
  expect(modelsList().getAllByRole("option")).toHaveLength(2);

  await user.clear(search);
  await user.type(search, "zzz");
  expect(modelsList().queryAllByRole("option")).toHaveLength(0);
  expect(screen.getByText("没有匹配的模型")).toBeInTheDocument();
});

it("面板固定行不可被压缩", async () => {
  installMocks();
  seed();
  renderPicker();
  for (const id of ["model-panel-header", "model-panel-levels", "model-panel-footer"]) {
    const row = screen.getByTestId(id);
    expect(row.className).toContain("shrink-0");
    expect(row).toBeVisible();
  }
});
```

jsdom 没有布局，`getBoundingClientRect().height` 恒为 0，所以这里不断言几何——几何证据来自 Task 5 的 150px 浏览器用例（它能点选模型和调级别）。这条测试的价值是 `data-testid` + `shrink-0` 断言：固定行一旦丢掉 `shrink-0`，它立刻变红。

- [ ] **Step 2: 跑测试确认失败**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx -t "面板固定行不可被压缩"`
Expected: FAIL —— 找不到 `model-panel-header`。

再跑 `-t "搜索"`：三条搜索用例预期**通过**（`matchesQuery` 已覆盖四个字段，它们是防止字段被裁掉的回归网）。把实测结果写进报告，不要为了制造失败去改搜索实现。

- [ ] **Step 3: 实现**

`ModelPicker.tsx`：标题行 `data-testid="model-panel-header"`、滑杆容器 `data-testid="model-panel-levels"`、底部按钮行 `data-testid="model-panel-footer"`；三者已带 `shrink-0`，不改布局。若某行缺 `shrink-0`，补上。

- [ ] **Step 4: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/client/model-picker.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/src/components/ModelPicker.tsx tests/client/model-picker.test.tsx
git commit -m "test: 覆盖模型搜索的各个字段与面板固定行"
```

---

### Task 9: 上下文统计测试的判别力

**Files:**
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Consumes: 现有 `steps`/`calls` harness 与 `refreshContextUsage` 触发点。
- Produces: 无产品代码改动。

- [ ] **Step 1: 改并发去重用例**

把现有"并发触发只发一次统计"用例的响应改为逐次不同：第一次 `{ tokens: 10, contextWindow: 1000, percent: 1 }`，后续 `{ tokens: 20, contextWindow: 2000, percent: 1 }`；断言最终推送（最后一次 `state.patch` 或重连快照）的 `contextWindow` 等于**补发那次**的值，并把调用上界收紧到 `≤ 2`（该场景只允许一次初发 + 至多一次补发）。

- [ ] **Step 2: 改"回包缺失保留旧值"用例**

把"等假 pi 记录到请求"改成轮询**已广播的补丁**：先注入有效统计 → 再让下一次统计返回 `{}` → `expect.poll` 直到至少有一次新的 `state.patch` 且其中 `contextUsage.contextWindow` 仍是旧值（用 patch 计数避免读缓存自证）。

- [ ] **Step 3: 跑测试确认通过**

Run: `NODE_ENV=test npx vitest run tests/session-manager.test.ts -t "统计"`
Expected: PASS。

- [ ] **Step 4: 反向验证（证明判别力）**

临时把 `refreshContextUsage` 里"补发"分支注释掉（`statsDirty` 置真那行），只跑 Step 1 的用例：
Expected: FAIL（`contextWindow` 停在 1000）。随后还原改动，确认 `git diff` 为空。

- [ ] **Step 5: 提交**

```bash
git add tests/session-manager.test.ts
git commit -m "test: 用不同统计回包证明去重补发与保留旧值"
```

---

### Task 10: 上下文环 tooltip 的定位回归

**Files:**
- Test: `e2e/idea-dark.spec.ts`

**Interfaces:**
- Consumes: `data-testid="context-ring"`、`role="tooltip"`、Composer 底部行。
- Produces: 无产品代码改动。

- [ ] **Step 1: 写 e2e（桌面 + 窄屏）**

```ts
for (const viewport of [{ width: 1280, height: 820 }, { width: 390, height: 780 }]) {
  test(`上下文环 tooltip 在 ${viewport.width}px 下落在输入区上方且在视口内`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await login(page);
    // 窄屏的项目与会话在抽屉里，先打开才能添加项目、新建会话。
    const drawerOpener = page.getByRole("button", { name: "打开项目列表" });
    if (await drawerOpener.count() > 0) await drawerOpener.click();
    await ensureProject(page);
    await newSession(page);
    const ring = page.getByTestId("context-ring");
    await expect(ring).toBeVisible({ timeout: 10_000 });
    await ring.click();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    const box = (await tooltip.boundingBox())!;
    // 该行用 items-center 对齐，行内容顶部取行内控件 y 的最小值（发送按钮 32px 最高）。
    const rowControls = await Promise.all([
      page.getByRole("button", { name: "发送" }).boundingBox(),
      page.getByTestId("composer-model").boundingBox(),
      ring.boundingBox(),
    ]);
    const rowTop = Math.min(...rowControls.map((control) => control!.y));
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(rowTop);
  });
}
```

纵向断言以输入行的**真实顶部**为基准：`Composer.tsx` 里那行是 `div.relative.flex.items-center`，行内控件（发送按钮 32px、模型 chip、环形按钮 22px）都 `items-center` 对齐，所以行内容顶部 = 这三个控件 `boundingBox().y` 的最小值。环形按钮自身 22px、垂直居中，比行顶低 5px，用它做基准会漏过「tooltip 压住行首 5px」；用 composer 底边则结构性恒真。

- [ ] **Step 2: 跑 e2e**

Run: `NODE_ENV=test npx playwright test e2e/idea-dark.spec.ts -g "上下文环 tooltip"`
Expected: 2 passed。

- [ ] **Step 3: 提交**

```bash
git add e2e/idea-dark.spec.ts
git commit -m "test: 覆盖上下文环 tooltip 在两种视口下的定位"
```

---

## 收尾（不属于任何任务）

- 全量 `NODE_ENV=test npx vitest run`、`NODE_ENV=test npm run test:e2e`、`npm run build` 全绿。
- 更新 `docs/superpowers/specs/2026-12-01-m-pi-composer-polish-design.md` 中与落地不一致的措辞（若有：失败态位置、显式开合语义、滑杆 `touch-action`）。
- 派一次范围审查（`review-package 859c6a6 HEAD`），再走 `finishing-a-development-branch`。
