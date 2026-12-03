# 输入区收尾、图片消息与运行中排队 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 m-pi 的输入区支持图片消息、运行中排队发送、只显示模型名的 chip，并把子代理 chips 从分隔线上挪开。

**Architecture:** 队列挂在服务端会话运行时上、以 `ChatEntry.queued` 投影进视图，本轮收尾后走现有 `prompt` 路径发出；图片在浏览器压成 WebP 后随 `prompt` 上行进入 pi 会话文件，前端通过新 HTTP 路由按 `imageRef` 按需取字节，WS 快照只带元数据。

**Tech Stack:** TypeScript、React 19、Zustand、Fastify、ws、Vitest、Playwright、pi RPC（外部内核，不改）。

**Spec:** `docs/superpowers/specs/2026-12-03-m-pi-composer-images-queue-design.md`

## Global Constraints

- 所有 npm / vitest / tsc / playwright 命令都必须加 `env -u NODE_ENV` 前缀。本机 shell 带着 `NODE_ENV=production`：它会让 `npm ci` 少装 devDependencies，也会让 jsdom 测试跑 React 生产构建而全量失败。
- 不重写 pi 内核：不改 agent 循环、模型接入、工具、扩展、会话格式。
- 不新增 `ServerMessage` 类型。队列回执走现有 `commandResult`；排队状态走现有 `entry.upsert` 补丁。
- WS 下行不传图片字节；只有 `prompt` 上行带 base64。
- `PROTOCOL_VERSION` 从 2 改成 3，前后端同一提交里一起改。
- 常量（逐字使用）：每条消息最多 **4** 张图；单张解码后 **≤1500000** 字节；压缩长边 **1536**；质量序列 **0.82 / 0.7 / 0.55**；仍超标时长边降到 **1024**；一轮最多排 **5** 条；输入区缩略图 **64px**；气泡图最宽 **180px**；chips 行上内边距 **11px**、下内边距 **10px**；模型 chip `max-w-40`。
- 图片元数据只有 `mimeType` 与 `bytes`（不存宽高）；气泡用 CSS 固定最大宽高避免布局跳动。
- 提交信息沿用仓库风格：`feat(server): …`、`feat(client): …`、`test: …`、`docs: …`，中文描述。

## Review Focus

- 空文字 + 图片的消息：能发出、能进历史、气泡不显示占位文字、标题是「图片消息」。
- 停止后排队条目：pi 子进程关闭并重开后，排队气泡仍在、顺序不变，随后自动发出。
- 撤回：输入框已有草稿时追加而非覆盖；跨设备撤回只回文字并提示图片已丢弃。
- 图片接口越权与越界：只能读本会话会话文件里的 `imageRef`，未知条目/越界下标返回 404，不能 500。
- 队列上限与重复：第 6 条、以及同一 `entryId` 重复入队要报错，不能静默替换或丢弃。

---

### Task 1: 共享类型、图片校验与协议 v3

**Files:**
- Modify: `src/shared/session.ts`
- Create: `src/shared/images.ts`
- Modify: `src/shared/ws.ts`
- Modify: `tests/client/session-store.test.ts`（把手工构造的 `protocolVersion: 2` 改成 3）
- Test: `tests/images-shared.test.ts`

**Interfaces:**
- Produces（后续任务依赖）：
  - `type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif"`
  - `interface ImageInput { mimeType: ImageMimeType; data: string }`（base64，无 `data:` 前缀）
  - `interface ChatEntryImage { mimeType: ImageMimeType; bytes: number }`
  - `ChatEntry.queued?: boolean`、`ChatEntry.images?: ChatEntryImage[]`、`ChatEntry.imageRef?: string`
  - `type PromptSendMode = "auto" | "queue" | "direct"`（定义在 `src/shared/ws.ts`，`src/server` 与 `client` 都从这里 import）
  - `src/shared/images.ts`：`MAX_IMAGES_PER_MESSAGE = 4`、`MAX_IMAGE_BYTES = 1500000`、`IMAGE_MIME_TYPES`、`imageBase64Bytes(data: string): number`、`validateImageInputs(value: unknown): { ok: true; images: ImageInput[] } | { ok: false; reason: string }`
  - WS 消息：`prompt` 增加 `images?: ImageInput[]` 与 `send?: PromptSendMode`；新增 `{ type: "queue.withdraw"; sessionId; entryId; requestId }`、`{ type: "queue.promote"; sessionId; entryId; requestId }`

- [ ] **Step 1: 写失败的测试**

创建 `tests/images-shared.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, imageBase64Bytes, validateImageInputs } from "../src/shared/images.js";

const ok = { mimeType: "image/png", data: "AAAA" };

describe("imageBase64Bytes", () => {
  it("按 base64 长度换算解码字节", () => {
    expect(imageBase64Bytes("")).toBe(0);
    expect(imageBase64Bytes("AAAA")).toBe(3);
    expect(imageBase64Bytes("AA==")).toBe(1);
  });
});

describe("validateImageInputs", () => {
  it("缺省或空数组视为没有图片", () => {
    expect(validateImageInputs(undefined)).toEqual({ ok: true, images: [] });
    expect(validateImageInputs([])).toEqual({ ok: true, images: [] });
  });

  it("接受白名单 mime 与合法 base64", () => {
    expect(validateImageInputs([ok])).toEqual({ ok: true, images: [ok] });
  });

  it("超过 4 张拒绝", () => {
    expect(validateImageInputs([ok, ok, ok, ok, ok])).toEqual({
      ok: false, reason: "一条消息最多 4 张图片",
    });
  });

  it("非白名单 mime 拒绝", () => {
    expect(validateImageInputs([{ mimeType: "image/tiff", data: "AAAA" }]).ok).toBe(false);
  });

  it("非 base64 拒绝", () => {
    expect(validateImageInputs([{ mimeType: "image/png", data: "not base64!!" }]).ok).toBe(false);
  });

  it("单张超过 1.5MB 拒绝", () => {
    const data = "A".repeat(2_000_004); // 解码后 1_500_003 字节
    expect(MAX_IMAGE_BYTES).toBe(1_500_000);
    expect(validateImageInputs([{ mimeType: "image/png", data }]).ok).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/images-shared.test.ts`
Expected: FAIL — `Failed to resolve import "../src/shared/images.js"`

- [ ] **Step 3: 实现类型与校验**

`src/shared/session.ts`：在 `ChatEntry` 上加 `queued?`、`images?`、`imageRef?` 三个可选字段（注释写清：`imageRef` 是 pi 会话文件里的条目 id；`queued` 表示已排队未发送）。新增 `ImageMimeType`、`ChatEntryImage`。

`src/shared/images.ts`：

```ts
import type { ImageInput, ImageMimeType } from "./session.js";

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 1_500_000;
export const IMAGE_MIME_TYPES: readonly ImageMimeType[] = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
];

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** base64 解码后的字节数：每 4 个字符 3 字节，减去填充。 */
export function imageBase64Bytes(data: string): number {
  if (data === "") return 0;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

export type ImageValidation =
  | { ok: true; images: ImageInput[] }
  | { ok: false; reason: string };
```

`validateImageInputs`：`undefined`/空数组返回 `{ ok: true, images: [] }`；非数组返回 `ok: false, reason: "图片格式不合法"`；超过 4 张返回 `"一条消息最多 4 张图片"`；逐项校验 `mimeType` 在白名单、`data` 非空且匹配 `BASE64`、`imageBase64Bytes(data) <= MAX_IMAGE_BYTES`（超限文案 `"单张图片不能超过 1.5MB"`）；全部通过返回归一化后的数组。

- [ ] **Step 4: 改协议**

`src/shared/ws.ts`：`PROTOCOL_VERSION = 3`；新增 `export type PromptSendMode = "auto" | "queue" | "direct";`；`ClientMessage` 里 `prompt` 改成 `{ type: "prompt"; sessionId: string; text: string; clientMessageId?: string; images?: ImageInput[]; send?: PromptSendMode }`，并加 `queue.withdraw` / `queue.promote` 两条（字段见 Interfaces）。

`tests/client/session-store.test.ts`：把手工构造消息里的 `protocolVersion: 2` 全部改成 `3`（`grep -n "protocolVersion: 2" tests/client/session-store.test.ts`）。

- [ ] **Step 5: 跑测试与类型检查**

Run: `env -u NODE_ENV npx vitest run tests/images-shared.test.ts tests/client/session-store.test.ts`
Expected: PASS

Run: `env -u NODE_ENV npm run build:server`
Expected: 编译通过（此时 `src/server` 尚未使用新字段，允许未使用）

- [ ] **Step 6: 提交**

```bash
git add src/shared/session.ts src/shared/images.ts src/shared/ws.ts tests/images-shared.test.ts tests/client/session-store.test.ts
git commit -m "feat(shared): 增加图片输入校验与队列协议字段"
```

---

### Task 2: 历史解析抽出图片元数据

**Files:**
- Modify: `src/server/sessions/content.ts`
- Modify: `src/server/sessions/history.ts`
- Test: `tests/session-history.test.ts`（追加用例）

**Interfaces:**
- Consumes: `ChatEntryImage`、`imageBase64Bytes`（Task 1）
- Produces: `readImageBlocks(content: unknown): ChatEntryImage[]`（`content.ts` 导出）；历史条目上的 `images` 与 `imageRef`（`imageRef === entry.id`）

- [ ] **Step 1: 写失败的测试**

在 `tests/session-history.test.ts` 末尾追加（沿用该文件已有的构造 pi 条目的写法与 `messageToChat` / `entryToChat` 的现有导出方式；若当前只通过 `rebuildHistory` 断言，就用 `rebuildHistory` 的入口）：

```ts
it("用户消息里的图片块抽成元数据，文字只保留文本块", () => {
  const entries = rebuildHistory([
    {
      id: "u1",
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看下这个报错" },
          { type: "image", mimeType: "image/png", data: "AAAA" },
        ],
      },
    },
  ]).entries;
  expect(entries[0]).toMatchObject({
    id: "u1",
    type: "user",
    text: "看下这个报错",
    images: [{ mimeType: "image/png", bytes: 3 }],
    imageRef: "u1",
  });
  expect(entries[0]?.imageRef).toBe("u1");
});

it("只有图片的用户消息 text 为空字符串", () => {
  const entries = rebuildHistory([
    {
      id: "u2",
      type: "message",
      message: { role: "user", content: [{ type: "image", mimeType: "image/jpeg", data: "AAAA" }] },
    },
  ]).entries;
  expect(entries[0]?.text).toBe("");
  expect(entries[0]?.images).toEqual([{ mimeType: "image/jpeg", bytes: 3 }]);
});

it("custom_message 的图片块同样抽出，但 edit 类工具结果不受影响", () => {
  const entries = rebuildHistory([
    {
      id: "c1",
      type: "custom_message",
      customType: "m-pi:note",
      display: true,
      content: [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/webp", data: "AAAA" }],
    },
  ]).entries;
  expect(entries[0]?.images).toEqual([{ mimeType: "image/webp", bytes: 3 }]);
});
```

（第三条只要求 `custom_message` 路径不被破坏；若 `display !== true` 的语义让条目被过滤，就改成 `display: true` 并断言 `images`。以该文件既有用例为准调整。）

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-history.test.ts`
Expected: FAIL — `images` 为 `undefined`

- [ ] **Step 3: 实现**

`content.ts` 新增导出：

```ts
import { imageBase64Bytes, IMAGE_MIME_TYPES } from "../../shared/images.js";
import type { ChatEntryImage, ImageMimeType } from "../../shared/session.js";

/** 从 content 块里抽出图片元数据；不认识或不合法的块直接跳过。 */
export function readImageBlocks(content: unknown): ChatEntryImage[] {
  if (!Array.isArray(content)) return [];
  const images: ChatEntryImage[] = [];
  for (const part of content) {
    const block = record(part);
    if (block === null || block.type !== "image") continue;
    const mimeType = block.mimeType;
    const data = block.data;
    if (typeof mimeType !== "string" || typeof data !== "string") continue;
    if (!IMAGE_MIME_TYPES.includes(mimeType as ImageMimeType)) continue;
    images.push({ mimeType: mimeType as ImageMimeType, bytes: imageBase64Bytes(data) });
  }
  return images;
}
```

`history.ts`：`chatEntry(...)` 为 `user` / `custom_message` 条目补 `images` 与 `imageRef`（`imageRef = entry.id`），来源是 `message.content ?? entry.content`。改动集中在 `messageToChat` 与 `customMessageToChat` 调用 `chatEntry` 的位置：若 `type === "user"` 且 `readImageBlocks(content)` 非空，就写入 `chat.images` 与 `chat.imageRef`。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-history.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/content.ts src/server/sessions/history.ts tests/session-history.test.ts
git commit -m "feat(server): 历史解析抽出用户消息图片元数据"
```

---

### Task 3: 队列数据结构

**Files:**
- Create: `src/server/sessions/queue.ts`
- Test: `tests/session-queue.test.ts`

**Interfaces:**
- Consumes: `ImageInput`（Task 1）
- Produces:
  - `interface QueuedPrompt { entryId: string; text: string; images?: ImageInput[] }`
  - `const MAX_QUEUED_PROMPTS = 5`
  - `class PromptQueue { enqueue(item): { ok: true } | { ok: false; reason: "full" | "duplicate" }; list(): QueuedPrompt[]; get(entryId): QueuedPrompt | undefined; remove(entryId): QueuedPrompt | undefined; take(entryId?): QueuedPrompt | undefined; get size(): number; requeueFront(item): void }`

- [ ] **Step 1: 写失败的测试**

```ts
import { describe, expect, it } from "vitest";
import { PromptQueue } from "../src/server/sessions/queue.js";

const item = (entryId: string) => ({ entryId, text: entryId });

describe("PromptQueue", () => {
  it("按入队顺序取出", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    queue.enqueue(item("b"));
    expect(queue.take()?.entryId).toBe("a");
    expect(queue.take()?.entryId).toBe("b");
    expect(queue.take()).toBeUndefined();
  });

  it("按 entryId 定向取出，其余保持顺序", () => {
    const queue = new PromptQueue();
    for (const id of ["a", "b", "c"]) queue.enqueue(item(id));
    expect(queue.take("b")?.entryId).toBe("b");
    expect(queue.list().map((entry) => entry.entryId)).toEqual(["a", "c"]);
  });

  it("第 6 条被拒绝", () => {
    const queue = new PromptQueue();
    for (const id of ["1", "2", "3", "4", "5"]) expect(queue.enqueue(item(id)).ok).toBe(true);
    expect(queue.enqueue(item("6"))).toEqual({ ok: false, reason: "full" });
    expect(queue.size).toBe(5);
  });

  it("重复 entryId 被拒绝", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    expect(queue.enqueue(item("a"))).toEqual({ ok: false, reason: "duplicate" });
  });

  it("remove 与 requeueFront 不改动其他条目", () => {
    const queue = new PromptQueue();
    queue.enqueue(item("a"));
    queue.enqueue(item("b"));
    expect(queue.remove("b")?.entryId).toBe("b");
    queue.requeueFront(item("z"));
    expect(queue.list().map((entry) => entry.entryId)).toEqual(["z", "a"]);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-queue.test.ts`
Expected: FAIL — 模块不存在

- [ ] **Step 3: 实现**

`src/server/sessions/queue.ts`：内部 `items: QueuedPrompt[]`；`enqueue` 先查重再查上限；`take(entryId?)` 定向时 `splice` 取出，否则 `shift()`；`requeueFront` 走 `unshift`（上限不重复校验，因为它是回滚）；`list()` 返回副本。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-queue.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/queue.ts tests/session-queue.test.ts
git commit -m "feat(server): 增加会话排队数据结构"
```

---

### Task 4: prompt 支持图片与 imageRef 写回

**Files:**
- Modify: `src/server/sessions/manager.ts`
- Modify: `src/server/sessions/events.ts`
- Modify: `tests/fixtures/fake-pi.mjs`
- Test: `tests/session-images-prompt.test.ts`

**Interfaces:**
- Consumes: `ImageInput`、`PromptSendMode`、`imageBase64Bytes`
- Produces:
  - `manager.prompt(sessionId: string, text: string, clientMessageId?: string, options?: { images?: ImageInput[]; send?: PromptSendMode }): Promise<void>`
  - 视图条目：`images: ChatEntryImage[]`（乐观条目也带）、pi 确认后写回 `imageRef`
  - 首条消息是图片时的标题为 `"图片消息"`

- [ ] **Step 1: 写失败的测试**

新建 `tests/session-images-prompt.test.ts`，复用 `tests/session-manager.test.ts` 里的 `context(...)` 写法（同一套 `mkdtempSync` + `createSessionManager` + fake pi 场景文件），断言：

```ts
it("带图片的 prompt 进入视图，元数据只有 mime 与字节数", async () => {
  const { manager, sessionId } = await context();
  await manager.prompt(sessionId, "看下这个报错", "c1", {
    images: [{ mimeType: "image/png", data: "AAAA" }],
  });
  const entry = manager.getSnapshot(sessionId)?.entries.find((item) => item.type === "user");
  expect(entry).toMatchObject({
    text: "看下这个报错",
    images: [{ mimeType: "image/png", bytes: 3 }],
  });
  expect(entry?.queued).toBeUndefined();
});

it("只有图片的消息也能发出，标题是图片消息", async () => {
  const { manager, sessionId } = await context();
  await manager.prompt(sessionId, "", "c2", { images: [{ mimeType: "image/webp", data: "AAAA" }] });
  const snapshot = manager.getSnapshot(sessionId);
  expect(snapshot?.entries.at(-1)?.images).toEqual([{ mimeType: "image/webp", bytes: 3 }]);
  expect(snapshot?.state.title).toBe("图片消息");
});
```

`context()` 需让 fake pi 把带图片的 user 消息写进历史，这里通过第二次 `open`/`getSnapshot` 后的 `history` 断言也可：实现时以 fake pi 场景里 `entries` 是否包含图片块为准。

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-images-prompt.test.ts`
Expected: FAIL — `manager.prompt` 忽略第 4 个参数，`images` 为 `undefined`

- [ ] **Step 3: 实现 manager 与 events**

`manager.ts`：
- `prompt(sessionId, text, clientMessageId?, options?)`：乐观条目加 `images: options?.images?.map(({ mimeType, data }) => ({ mimeType, bytes: imageBase64Bytes(data) }))`（空数组时不要写字段）。
- 发给 pi：`await proc.client.send("prompt", { message: text, ...(images === undefined ? {} : { images: images.map(({ mimeType, data }) => ({ type: "image", data, mimeType })) }) })`。
- 标题：`const title = truncateTitle(session.title === DEFAULT_SESSION_TITLE ? (text.trim() === "" ? "图片消息" : text) : session.title);`。
- `beginTurnCandidate(view, userEntry)` 继续接收整个条目，`events.ts` 里候选记录 `imageCount = entry.images?.length ?? 0`。
- `SessionManager` 接口更新 `prompt` 签名（向后兼容，第 4 参数可选）。

`events.ts`：
- `turnCandidate` 增加 `imageCount: number`。
- `confirmUserMessage(state, message, entryId?)`：文字非空时按现有规则比对；文字为空且 `candidate.imageCount > 0` 时，来件 `readImageBlocks(content).length > 0` 即算匹配（`incoming === ""` 的特例不再提前返回）。匹配成功且 `entryId` 存在时把候选条目（`state.entries` 里 id 为 `user-…` 的最新一条）写入 `imageRef`，并产出 `{ op: "entry.upsert" }` 补丁。
- `message_end` 的 user 分支把 `record(data.entry)?.id` 传给 `confirmUserMessage`。

`tests/fixtures/fake-pi.mjs`：
- 把「是否运行 agent」的判断从 `command.message !== ""` 放宽为 `command.message !== "" || (Array.isArray(command.images) && command.images.length > 0)`。
- 写历史时把 `command.images` 转成 content 块：`content: [{ type: "text", text: command.message }, ...(command.images ?? []).map((image) => ({ type: "image", mimeType: image.mimeType, data: image.data }))]`（`text` 为空串时保留块顺序即可）。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-images-prompt.test.ts tests/session-manager.test.ts tests/user-message-order.test.ts`
Expected: PASS（后两个是回归）

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/sessions/events.ts tests/fixtures/fake-pi.mjs tests/session-images-prompt.test.ts
git commit -m "feat(server): prompt 支持图片与 imageRef 写回"
```

---

### Task 5: 服务端排队

**Files:**
- Modify: `src/server/sessions/manager.ts`
- Test: `tests/session-queue-manager.test.ts`

**Interfaces:**
- Consumes: `PromptQueue`、`QueuedPrompt`（Task 3）、`manager.prompt(..., { images, send })`（Task 4）
- Produces:
  - `manager.withdrawQueued(sessionId: string, entryId: string): Promise<{ text: string; imageCount: number }>`
  - `manager.promoteQueued(sessionId: string, entryId: string): Promise<void>`
  - 视图条目 `queued: true` → 发出后变 `queued: false`（或字段消失，二选一，测试里以 `queued !== true` 断言）

- [ ] **Step 1: 写失败的测试**

新建 `tests/session-queue-manager.test.ts`，场景让第一轮停在 `agent_settled` 之前（fake pi 的 `delayedEvents` 或 `responseDelayMs`），断言四件事：

```ts
it("运行中发送进入排队，收尾后自动发出", async () => {
  const { manager, sessionId, scenario } = await context({ runningScenario: true });
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "再补一个单测", "c2", { send: "auto" });
  const queued = manager.getSnapshot(sessionId)?.entries.at(-1);
  expect(queued).toMatchObject({ id: "user-c2", queued: true, text: "再补一个单测" });
  await scenario.settle(); // 让假 pi 发出 agent_settled
  await scenario.waitForPrompt(2);
  const entry = manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c2");
  expect(entry?.queued).not.toBe(true);
});

it("撤回把文字交回并从视图移除", async () => {
  const { manager, sessionId } = await context({ runningScenario: true });
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "写错了", "c2", { send: "queue" });
  await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({ text: "写错了", imageCount: 0 });
  expect(manager.getSnapshot(sessionId)?.entries.some((item) => item.id === "user-c2")).toBe(false);
});

it("立即发会先停当前轮，再发这一条", async () => {
  const { manager, sessionId, scenario } = await context({ runningScenario: true });
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "插队", "c2", { send: "queue" });
  await manager.promoteQueued(sessionId, "user-c2");
  await scenario.waitForPrompt(2);
  expect(scenario.promptTexts()[1]).toBe("插队");
});

it("停止后进程被重开，排队条目仍在并随后发出", async () => {
  const { manager, sessionId, scenario } = await context({ runningScenario: true });
  await manager.prompt(sessionId, "先跑测试", "c1");
  await manager.prompt(sessionId, "收尾后做这个", "c2", { send: "queue" });
  await manager.abort(sessionId);
  // 重开后视图来自历史，但排队条目必须被重新发布
  await manager.open(sessionId);
  expect(manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c2")?.queued).toBe(true);
  await manager.prompt(sessionId, "继续", "c3"); // 触发重开后的进程活动
  await scenario.waitForPrompt(2);
  expect(scenario.promptTexts()).toContain("收尾后做这个");
});
```

（`context()` 里的 `scenario` 控制面由本任务的实现者按 fake pi 现有能力搭：`waitForPrompt(n)` 读 fake pi 进程写入的 prompt 记录文件，`settle()` 触发 `agent_settled`。若现有 fake pi 无此能力，就在 fake pi 的场景步骤里用 `delayedEvents` + 定时写文件实现，不要改动已有场景语义。）

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-queue-manager.test.ts`
Expected: FAIL — `withdrawQueued`/`promoteQueued` 不存在

- [ ] **Step 3: 实现队列集成**

`manager.ts`：
1. `RpcSession` 增加 `queue: PromptQueue`、`promoteId?: string`、`draining?: boolean`（`fromRow` 与新建会话处初始化 `new PromptQueue()`）。
2. `prompt(...)`：先算 `const running = session.view.currentTurnId !== null;`。`running && options?.send !== "direct"` → 走 `enqueuePrompt(session, text, clientMessageId, images)` 并 `return`；`running && send === "direct"` → 入队后 `session.promoteId = entryId`，再 `await closeAfterOpening(session, { reason: "user_stop" })` 并 `return`；空闲路径保持现有实现（补上 Task 4 的 images 处理）。
3. `enqueuePrompt`：`entryId = clientMessageId === undefined ? \`user-${randomUUID()}\` : \`user-${clientMessageId}\``；`queue.enqueue({ entryId, text, images })` 失败时 `throw new Error("本轮已排 5 条，等一条发完再加")` / `"这条消息已在队列里"`；成功则 upsert 带 `queued: true` 与 `images` 元数据的条目并 `emitOps(session, true)`。空文字且无图片直接 `throw new Error("消息为空")`。
4. `scheduleQueueDrain(session)`：`if (session.draining || session.replayingStartup) return; session.draining = true; setTimeout(() => { session.draining = false; void drainQueue(session); }, 0)`。`drainQueue`：队列空或会话关闭就直接返回；`withPromptLock(id, …)` 内 `const item = session.promoteId !== undefined ? session.queue.take(session.promoteId) : session.queue.take()`；`session.promoteId = undefined`；先清掉条目上的 `queued`（`entry.upsert`），再调用内部发送（与 `prompt` 空闲分支同一段代码，抽成 `sendPromptNow(session, item.text, entryId, item.images)`）；失败时 `queue.requeueFront(item)`、把条目重新标回 `queued: true`、`session.view.error = errorMessage(error)`、`emitOps(session, true)`，不再继续出队。
5. 触发点：`handleLine` 应用完补丁后（`session.view.currentTurnId === null` 时）、`handleExit` 里 `settleTurnAfterClose` 之后、`closeProcess` 的收尾完成处，各调用一次 `scheduleQueueDrain(session)`。
6. 视图重建：`open()` 里 `commitRebuild(session)` 之前，把 `session.queue.list()` 逐条 upsert 回 `session.view.entries`（带 `queued: true`、`images`），保证重建后的快照与补丁里排队气泡仍在。
7. 空闲回收：`sweepOnce` 的候选过滤加 `session.queue.size > 0` 跳过。
8. `withdrawQueued`：`const item = session.queue.remove(entryId)`，条目不存在则 `throw new Error("排队消息不存在")`；从视图删条目（`{ op: "entry.remove", id: entryId }`）并 `emitOps(session, true)`；返回 `{ text: item.text, imageCount: item.images?.length ?? 0 }`。
9. `promoteQueued`：`session.queue.get(entryId)` 不存在则抛错；`session.promoteId = entryId`；若正在运行就 `await closeAfterOpening(session, { reason: "user_stop" })`，否则 `scheduleQueueDrain(session)`。
10. `SessionManager` 接口补上两个方法。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-queue-manager.test.ts tests/session-manager.test.ts tests/performance`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts tests/session-queue-manager.test.ts
git commit -m "feat(server): 会话运行中排队与立即发"
```

---

### Task 6: 图片读取接口

**Files:**
- Create: `src/server/sessions/image-store.ts`
- Create: `src/server/routes/session-images.ts`
- Modify: `src/server/app.ts`
- Test: `tests/session-image-route.test.ts`

**Interfaces:**
- Consumes: 会话行里的 `sessionFile`、pi JSONL 里的条目形状（Task 2）
- Produces:
  - `interface StoredImage { mimeType: string; data: Buffer }`
  - `function readSessionImage(sessionFile: string, imageRef: string, index: number): StoredImage | null`
  - `function registerSessionImageRoutes(app: FastifyInstance, deps: Pick<AppDeps, "db">): void`

- [ ] **Step 1: 写失败的测试**

```ts
it("按 imageRef 与下标返回图片字节", async () => {
  // 写一个含图片条目 id=u1 的 s.jsonl，插一条 session 行指向它
  const response = await app.inject({
    method: "GET", url: "/api/sessions/s1/images/u1/0", headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toBe("image/png");
  expect(response.headers["cache-control"]).toContain("immutable");
  expect(response.rawPayload.equals(Buffer.from("AAAA", "base64"))).toBe(true);
});

it("未知条目、越界下标、别的会话的 imageRef 都是 404", async () => { … });

it("会话文件变化后读到新字节", async () => { … });
```

（用 `tests/helpers/app.ts` 的 `makeTestContext` 与 `login` 拿 cookie；`app.inject` 直接打路由。）

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/session-image-route.test.ts`
Expected: FAIL — 路由不存在（404）

- [ ] **Step 3: 实现**

`image-store.ts`：`readSessionImage` 读整个文件（`readFileSync`），按 `mtimeMs + size` 缓存解析结果：`Map<string, { mtimeMs: number; size: number; entries: Map<string, StoredImage[]> }>`，最多 8 个文件，超了按插入顺序淘汰最早的一个。解析：逐行 `JSON.parse`（坏行跳过），取 `entry.id === imageRef`，把 `content` 里的 `{type:"image", mimeType, data}` 解码成 `Buffer.from(data, "base64")`，返回第 `index` 个；找不到返回 `null`。

`session-images.ts`：`app.get("/api/sessions/:id/images/:imageRef/:index", …)`；从 `getSession(deps.db, id)` 取 `sessionFile`（缺失或为 `null` → 404）；`index` 用 `Number.parseInt` 校验非负整数，否则 404；命中则 `reply.header("content-type", image.mimeType).header("cache-control", "private, max-age=31536000, immutable").send(image.data)`；未命中抛 `new HttpError(404, "not-found", "图片不存在")`。

`app.ts`：`registerSessionImageRoutes(app, { db: deps.db })`，放在 `registerSessionRoutes` 之后。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/session-image-route.test.ts tests/sessions-routes.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/image-store.ts src/server/routes/session-images.ts src/server/app.ts tests/session-image-route.test.ts
git commit -m "feat(server): 按需提供会话图片字节"
```

---

### Task 7: WebSocket 接线与回执

**Files:**
- Modify: `src/server/ws/hub.ts`
- Test: `tests/ws-queue.test.ts`

**Interfaces:**
- Consumes: `validateImageInputs`、`PromptSendMode`、`manager.prompt(..., { images, send })`、`manager.withdrawQueued`、`manager.promoteQueued`
- Produces: `prompt` 带 `images`/`send`；`queue.withdraw` 回执 `commandResult.data = { text, imageCount }`；`queue.promote` 回执 `ok: true`

- [ ] **Step 1: 写失败的测试**

沿用 `tests/ws-control.test.ts` 的连接辅助（`makeTestContext` + `openWs` + `nextOfType`）：

```ts
it("prompt 带图片时校验失败会回 error，不发进 manager", async () => { … 5 张图 → error code invalid-message … });
it("运行中 prompt 默认排队，快照里出现 queued 条目", async () => { … 断言 patch 里 entry.upsert 的 entry.queued === true … });
it("queue.withdraw 回执带文字与图片数", async () => {
  const result = await commandResultOf(socket, "queue.withdraw", { sessionId, entryId: "user-c2", requestId: "r1" });
  expect(result).toMatchObject({ ok: true, data: { text: "写错了", imageCount: 0 } });
});
it("queue.promote 回执 ok", async () => { … });
it("缺 requestId 的 queue.withdraw 是 invalid-message", async () => { … });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/ws-queue.test.ts`
Expected: FAIL — 新消息类型走到 `default` 分支或被判 invalid

- [ ] **Step 3: 实现**

`hub.ts`：
- `case "prompt"`：`const validated = validateImageInputs(message.images); if (!validated.ok) { sendInvalid(state, validated.reason); return; }`；`send` 字段只接受 `undefined | "auto" | "queue" | "direct"`，其余 `sendInvalid`；`text` 仍要求 string（允许 `""`，但 `""` 且无图片时用 `sendInvalid(state, "消息为空")`）；`handlePrompt(state, sessionId, text, clientMessageId, validated.images, send)`。
- `handlePrompt`：保留 TUI-only 拦截；`await manager.prompt(sessionId, text, clientMessageId, { ...(images.length > 0 ? { images } : {}), ...(send === undefined ? {} : { send }) })`；catch 里 `send(state, { type: "error", sessionId, code: "internal", message })`（沿用现有写法）。
- `case "queue.withdraw"` / `case "queue.promote"`：要求 `sessionId`、`entryId`、`requestId` 都是 string，否则 `sendInvalid`；成功与失败都用 `{ type: "commandResult", sessionId, requestId, ok, data?, error? }` 回复。
- `sendInvalid` 若当前只接受无参调用，扩展成可传 `message`（默认文案保持不变的现有行为）。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/ws-queue.test.ts tests/ws-control.test.ts tests/ws-protocol.test.ts tests/protocol-ws.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts tests/ws-queue.test.ts
git commit -m "feat(server): WebSocket 支持图片与排队消息"
```

---

### Task 8: 客户端图片压缩与输入区附件

**Files:**
- Create: `client/src/lib/image-attach.ts`
- Modify: `client/src/components/Composer.tsx`
- Modify: `client/src/components/ChatView.tsx`（`onSend` 签名）
- Modify: `client/src/store/session.ts`（`sendMessage(text, images?)`）
- Test: `tests/client/image-attach.test.ts`、`tests/client/composer.test.tsx`（追加）

**Interfaces:**
- Consumes: `MAX_IMAGES_PER_MESSAGE`、`MAX_IMAGE_BYTES`、`IMAGE_MIME_TYPES`、`ImageInput`
- Produces:
  - `interface Attachment { id: string; blob: Blob; mimeType: ImageMimeType; bytes: number; previewUrl: string }`
  - `const IMAGE_MAX_EDGE = 1536`、`const IMAGE_QUALITY_LADDER = [0.82, 0.7, 0.55] as const`、`const IMAGE_FALLBACK_EDGE = 1024`
  - `fitDimensions(width: number, height: number, maxEdge: number): { width: number; height: number }`
  - `compressImage(file: File, deps?: CompressDeps): Promise<Attachment>`（`CompressDeps` 注入 `createBitmap`/`toBlob`，测试用）
  - `blobToBase64(blob: Blob): Promise<string>`
  - `attachmentToInput(attachment: Attachment): Promise<ImageInput>`
  - `Composer` 的 `onSend(text: string, images?: ImageInput[]): boolean | void`

- [ ] **Step 1: 写失败的测试**

`tests/client/image-attach.test.ts`：

```ts
it("按长边等比缩放", () => {
  expect(fitDimensions(3840, 2160, 1536)).toEqual({ width: 1536, height: 864 });
  expect(fitDimensions(800, 600, 1536)).toEqual({ width: 800, height: 600 });
});

it("质量逐级降到能装下为止", async () => {
  const deps = fakeCanvas({ sizes: [2_000_000, 1_600_000, 1_200_000] });
  const attachment = await compressImage(pngFile(), deps);
  expect(deps.qualities).toEqual([0.82, 0.7, 0.55]);
  expect(attachment.bytes).toBe(1_200_000);
});

it("三档都超标时长边降到 1024 再来一轮", async () => {
  const deps = fakeCanvas({ sizes: [2_000_000, 2_000_000, 2_000_000, 900_000] });
  const attachment = await compressImage(pngFile(), deps);
  expect(deps.edges).toEqual([1536, 1024]);
  expect(attachment.bytes).toBe(900_000);
});

it("GIF 不转码，超限直接报错", async () => {
  await expect(compressImage(gifFile(2_000_000), fakeCanvas({}))).rejects.toThrow("单张图片不能超过 1.5MB");
});

it("超过 4 张时 Composer 不再接受", async () => { … });
```

`tests/client/composer.test.tsx` 追加：粘贴图片后出现 64px 缩略图与删除按钮；点回形针时 `input[type=file]` 被触发；模型 chip 只显示 `label`（`data-testid="composer-model"` 文本为 `claude-sonnet-4.5`，不含 `provider/` 与「思考」）。

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/client/image-attach.test.ts tests/client/composer.test.tsx`
Expected: FAIL

- [ ] **Step 3: 实现**

`image-attach.ts`：`fitDimensions` 等比缩放到长边不超过 `maxEdge`；`compressImage` 顺序为：非图片 mime 抛 `"只能发送图片"`；GIF 且 `file.size > MAX_IMAGE_BYTES` 抛 `"单张图片不能超过 1.5MB"`，否则直接返回原 Blob（`mimeType: "image/gif"`）；其余走 `createImageBitmap` → 按 `fitDimensions` 画到 canvas → `toBlob("image/webp", quality)`，按质量序列与 1536→1024 两轮尝试，全部失败抛 `"图片压缩失败，请换一张"`。

`Composer.tsx`：
- 新增 `attachments` 状态与 `previewUrl` 清理（`useEffect` 卸载与切换会话时 `revokeObjectURL`）。
- `onPaste`：遍历 `event.clipboardData.files`，图片项走 `addFiles`；`onDrop` 同理并 `preventDefault`；回形针按钮触发隐藏 `<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple>`。
- `addFiles`：超过 4 张截断并 `setNotice("一条消息最多 4 张图片")`；压缩失败 `setNotice(错误信息)`；模型 `input` 不含 `image` 时回形针 `disabled` 且 `title="当前模型不支持图片"`。
- 缩略图行：`<ul>` 在 textarea 之上，`64px` 方图 + 右上 `×`（`aria-label="移除图片"`），`data-testid="composer-attachments"`。
- 发送：`const canSend = text.trim() !== "" || attachments.length > 0;`；发送时 `Promise.all(attachments.map(attachmentToInput))` 后调 `onSend(text, images)`；`sent === false` 时保留附件。
- 模型 chip：`const modelText = modelState?.current == null ? "" : (modelState.current.label ?? modelState.current.modelId);`（删掉 `思考 X` 段），class 改成 `max-w-40`。

`ChatView.tsx` / `store/session.ts`：`onSend` / `sendMessage` 增加可选 `images`，`sendMessage` 把它放进 `prompt` 消息（`images` 非空才带）。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/client/image-attach.test.ts tests/client/composer.test.tsx tests/client/chat-render.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/image-attach.ts client/src/components/Composer.tsx client/src/components/ChatView.tsx client/src/store/session.ts tests/client/image-attach.test.ts tests/client/composer.test.tsx
git commit -m "feat(client): 输入区支持粘贴与选择图片"
```

---

### Task 9: 运行中排队、排队气泡与图片气泡

**Files:**
- Create: `client/src/lib/session-images.ts`
- Create: `client/src/components/ImageLightbox.tsx`
- Modify: `client/src/store/session.ts`
- Modify: `client/src/components/Composer.tsx`
- Modify: `client/src/components/ChatView.tsx`
- Modify: `client/src/components/ChatEntryView.tsx`
- Test: `tests/client/queued-messages.test.tsx`、`tests/client/session-store.test.ts`（追加）

**Interfaces:**
- Consumes: `ChatEntry.queued` / `images` / `imageRef`、`queue.withdraw` / `queue.promote`、`commandResult`
- Produces:
  - store：`sendMessage(text: string, images?: ImageInput[], send?: PromptSendMode): boolean`、`withdrawQueued(entryId: string): void`、`promoteQueued(entryId: string): void`
  - `client/src/lib/session-images.ts`：`rememberLocalImages(entryId: string, blobs: Blob[]): void`、`localImageUrls(entryId: string): string[] | undefined`、`imageSrcs(sessionId: string, entry: ChatEntry): string[]`（本地优先，否则 `/api/sessions/<id>/images/<imageRef>/<i>`）、`forgetLocalImages(entryId: string): void`
  - `ImageLightbox`：`{ src: string; alt: string; onClose(): void }`

- [ ] **Step 1: 写失败的测试**

`tests/client/queued-messages.test.tsx`：

```tsx
it("排队气泡是虚线、带徽标、有立即发与撤回", async () => {
  render(<ChatRowView row={queuedRow} expanded={{}} onToggle={() => {}} onPromote={promote} onWithdraw={withdraw} />);
  expect(screen.getByText("排队中")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "立即发" }));
  expect(promote).toHaveBeenCalledWith("user-c2");
  await userEvent.click(screen.getByRole("button", { name: "撤回排队消息" }));
  expect(withdraw).toHaveBeenCalledWith("user-c2");
});

it("运行中输入框可编辑，右下角是排队与停止两个按钮", async () => {
  render(<Composer {...props} status="running" />);
  expect(screen.getByLabelText("输入消息")).not.toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "排队发送" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
});

it("运行中按 Enter 走排队发送", async () => { … onSend 收到 ("hi", undefined, "queue") … });

it("用户气泡渲染图片，本地对象 URL 优先", async () => { … img 的 src 是 blob: 前缀 … });

it("子代理行与输入区之间有留白", async () => { … 断言包裹层 class 含 pt-[11px] 与 pb-[10px] … });
```

`tests/client/session-store.test.ts` 追加：`withdrawQueued` 发送 `queue.withdraw` 且带 `requestId`；收到 `commandResult` 后把文字写入草稿并聚焦（可用 `document.activeElement` 断言）。

- [ ] **Step 2: 跑测试确认失败**

Run: `env -u NODE_ENV npx vitest run tests/client/queued-messages.test.tsx`
Expected: FAIL

- [ ] **Step 3: 实现**

- store：`sendMessage` 第三个参数 `send`，运行中也允许发送（删掉 `view.state.status === "running"` 的提前返回）；`withdrawQueued` / `promoteQueued` 生成 `requestId`（复用现有 `newClientMessageId` 或 `randomUUID`），记录 pending 回执，收到 `commandResult` 时：`queue.withdraw` 成功 → `updateText` 合并草稿（空则填入，非空则 `\n` 追加）并聚焦输入框；失败 → `setNotice`。
- Composer：`send()` 不再因 `running` 早退，但 `/` 命令仍走现有 `routeInput` 分支：能执行的立即执行（模型/思考级别选择器、改名），被 `disabledReason` 拦住的直接提示，**不进队列**。只有普通文字与图片在运行中排队。运行中发送按钮文案/`aria-label` 为「排队发送」，`title` 说明「Enter 排队，本轮结束后发出」；停止按钮保持现有红色方块；`readOnly` 只在 `stopping` 时生效。
- ChatEntryView：`queued === true` 时用虚线边框（`border-dashed`）、`排队中` 徽标、右侧「立即发」与「撤回排队消息」两个按钮；`images` 非空时在文字上方渲染 `<img>`（`max-w-[180px]`，点击打开 `ImageLightbox`）；`text` 为空时不渲染文字容器。
- ChatView：给 `SubagentActivity` 外包一层 `pt-[11px] pb-[10px]` 容器；把 `onPromote` / `onWithdraw` 透传到行渲染与 `VirtualEntries`。
- `session-images.ts`：本地 Blob 缓存 `Map<entryId, string[]>`（对象 URL），`imageSrcs` 优先本地，其次 HTTP（`imageRef` 缺失时返回 `[]`）。
- ChatView 发送后调用 `rememberLocalImages(`user-${clientMessageId}`, blobs)`（store 在发送时把附件 Blob 传给回调，或在 Composer 里直接调用）。

- [ ] **Step 4: 跑测试确认通过**

Run: `env -u NODE_ENV npx vitest run tests/client/queued-messages.test.tsx tests/client/session-store.test.ts tests/client/chat-render.test.tsx tests/client/subagent-activity.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add client/src/lib/session-images.ts client/src/components/ImageLightbox.tsx client/src/components/Composer.tsx client/src/components/ChatView.tsx client/src/components/ChatEntryView.tsx client/src/store/session.ts tests/client/queued-messages.test.tsx tests/client/session-store.test.ts
git commit -m "feat(client): 运行中排队、排队气泡与图片气泡"
```

---

### Task 10: 端到端覆盖与文档

**Files:**
- Create: `e2e/queue.spec.ts`
- Create: `e2e/images.spec.ts`
- Modify: `docs/superpowers/specs/2026-12-03-m-pi-composer-images-queue-design.md`（状态行改成「已实现（YYYY-MM-DD）」）
- Modify: `AGENTS.md`（「当前状态」加一段，写明四项改动的要点与已知限制）

**Interfaces:**
- Consumes: 前面所有任务的用户可见行为
- Produces: 无新代码接口

- [ ] **Step 1: 写失败/待验证的 e2e**

`e2e/queue.spec.ts`：用假的 pi（`npm run test:e2e` 自带）覆盖
- 运行中发一条 → 出现「排队中」气泡 → 本轮结束自动变成普通气泡；
- 点「立即发」→ 当前轮被停、这条先发出；
- 点撤回 → 文字回到输入框且气泡消失；
- 排队后点停止 → 下一条自动发出。

`e2e/images.spec.ts`：
- `page.setInputFiles` 发一张小 PNG → 气泡出现缩略图；
- `page.reload()` 后同一会话缩略图仍在（走 HTTP 接口，`response.ok` 断言 `img` 的 `naturalWidth > 0`）；
- 图片-only 消息（不输文字直接发）→ 气泡只有图，标题为「图片消息」。

- [ ] **Step 2: 跑 e2e**

Run: `env -u NODE_ENV npx playwright test e2e/queue.spec.ts e2e/images.spec.ts`
Expected: PASS（若假 pi 需要新的场景步骤，改 `tests/fixtures/fake-pi.mjs` 或 e2e 的 workspace 辅助，不改已有场景语义）

- [ ] **Step 3: 跑全量**

Run: `env -u NODE_ENV npm test`
Expected: 全部通过

Run: `env -u NODE_ENV npm run build`
Expected: 编译通过

Run: `env -u NODE_ENV npx playwright test`
Expected: 全部通过（含旧用例）

- [ ] **Step 4: 更新文档**

- spec 状态行改成「已实现（日期）」，并在末尾补一节「实现记录」写明与设计的偏差（例如图片元数据不含宽高、队列回执字段）。
- `AGENTS.md`「当前状态」加一段：图片消息（压缩、`imageRef` HTTP 读取、上限）、运行中排队（服务端队列、立即发=停止再发送、停止后队列照常出队）、模型 chip 只显示模型名、chips 留白；已知限制（服务重启丢队列、图片只在本标签页撤回可恢复）。

- [ ] **Step 5: 提交**

```bash
git add e2e/queue.spec.ts e2e/images.spec.ts docs/superpowers/specs/2026-12-03-m-pi-composer-images-queue-design.md AGENTS.md
git commit -m "test(e2e): 覆盖图片消息与运行中排队"
```
