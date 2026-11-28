# m-pi V1 WebSocket 会话协议实现计划（03）

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有 HTTP/RPC 服务端上增加 `/ws`：单连接、Cookie + Origin 鉴权、订阅快照、实时事件、命令面板服务端命令、扩展弹窗回传与断线重连，为前端提供唯一的数据通道。

**Architecture:** Fastify + `@fastify/websocket` 只维护一个活动连接；`SessionManager` 通过订阅回调推送归约后的 `SessionSnapshot`；Hub 把订阅、pi 事件、会话状态、命令表和弹窗队列翻译成 spec 5.3 的帧；应用命令表与 pi 命令表在服务端合并，TUI 独有命令永远不进入 `prompt`。

**Tech Stack:** Node ≥ 22.19、TypeScript、Fastify 5、`@fastify/websocket`（Fastify 5 对应版本）、`ws`（测试客户端）、Vitest、`better-sqlite3`。

**Spec:** `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（第 4.5、4.7、4.8 的 WebSocket 部分、5.3、5.5、5.11–5.12）

## 本计划已定下的决定

1. **事件帧承载服务端归约后的视图**：`event` 帧的 `event` 为 `{ type: "view", snapshot }`，前端直接替换本地快照，不在浏览器重放 pi 协议；这与 spec 5.7“流式在服务端归约”一致。最后一步把 spec §5.3 的措辞同步。
2. **鉴权在 WS 路由的 `preValidation` 完成**：直接校验 `m_pi_session` Cookie 与 `Origin`（缺失或 host 不匹配即拒绝升级），不依赖全局“GET 非 /api 即公开”的分类。
3. **单连接接管**：Hub 只保留一个活动 socket；新连接先给旧连接发 `error { code: "taken-over" }` 再 `close(4001)`，旧页面按 spec 停止自动重连。
4. **`sessionsChanged` 只覆盖会话变化**：创建、首次落库、删除、项目会话批量删除时推送；项目列表变更由客户端在自己完成 HTTP 操作后重新拉取，不做服务端推送。成本可控，且 V1 只有一个观看者。
5. **应用命令表是唯一来源**：`/model`、`/thinking` 只把 `action` 交给前端打开选择器；`runCommand` 服务端只执行 `new`、`resume`、`name`、`compact`、`session`、`reload`、`export`、`copy`、`help`。
6. **TUI 独有命令不进入命令表**：`TUI_ONLY_COMMANDS` 由前端在手动输入时拦截；服务端 `runCommand` 收到也返回 `unsupported-command`，不发送 `prompt`。
7. **`/reload` 只在空闲时可用**：运行中或压缩中返回 `session-running`/`session-busy`，由前端置灰；执行方式是 `prompt { message: "/m-pi:reload" }`，成功后 `refreshCommands`。

## Global Constraints

- 所有页面与 API 默认要求登录；WebSocket 升级请求同样校验 Cookie 与 Origin。
- 登录 Cookie 名称 `m_pi_session`，HttpOnly、SameSite=Lax、有效期 7 天。
- V1 只接受一个活动 WebSocket 连接；新连接建立时服务端关闭旧连接，旧页面收到 `taken-over` 后不再自动重连。
- 订阅后第一帧是完整 `snapshot`，之后是带单调递增 `seq` 的 `event`；同一事件循环内生成快照并登记订阅者，保证不丢帧。
- 每个连接只订阅当前打开的会话；切换会话时退订旧的、订阅新的。
- `snapshot` / `event` / `sessionUpdate` / `commandsUpdate` / `commandResult` / `extensionUpdate` / `error` / `sessionsChanged` 的字段与 spec 5.3 一致。
- 命令表对象 `{ name, description?, source: "app" | "extension" | "prompt" | "skill", sourceTag?, argumentHint?, action?, disabledReason? }`；`action` 只用于应用命令。
- 命令表下发前去掉 `sourceInfo.path` 等绝对路径；内部命令 `m-pi:reload` 不暴露。
- TUI 独有且 RPC 不可用的命令（`/settings`、`/login`、`/logout`、`/share`、`/scoped-models`、`/llama`、`/mcp`、`/bug`）不展示、不发送给模型。
- `/reload` 通过 helper 扩展在 pi 进程内调用 `ctx.reload()`；运行中/压缩中禁用。
- 活动会话只由 RPC 子进程拥有，WebSocket 层不直接写 pi 会话文件。
- Node ≥ 22.19；文档、日志、界面文案中文，代码标识符英文。
- 不引入 React、SDK worker、浏览器终端/PTY；本计划不做前端渲染。

## Review Focus

1. **接管竞态**：两个连接依次建立时，旧连接必须收到 `taken-over` 后关闭，且旧连接之后的任何消息都不能再影响服务端；新连接仍能正常订阅。测试见 Task 3。
2. **订阅与事件竞态**：`subscribe` 返回的 `snapshot` 之后，所有 `event.seq` 必须严格递增且不与快照丢失同一帧；退订后不再收到事件。测试见 Task 4。
3. **畸形客户端消息**：非 JSON、未知 `type`、缺 `sessionId`、超长文本不能让进程崩溃或静默吞掉；必须返回 `error` 帧并保持连接可用。测试见 Task 5。
4. **命令边界**：`/settings` 等 TUI 独有命令通过 `runCommand` 或手动文本都不能到达模型；未知命令不产生 `prompt`；`/reload` 运行中必须被拒绝。测试见 Task 6。
5. **发送后断线**：`prompt` 发出后客户端断开，pi 会话继续运行；重连订阅得到最新快照，服务端不自动重发。测试见 Task 8。

---

### Task 1: WS 协议类型与应用命令表

**Files:**
- Create: `src/shared/ws.ts`
- Create: `src/server/ws/app-commands.ts`
- Modify: `src/shared/session.ts`（`CommandInfo` 增加 `action`/`aliases`，`source` 增加 `"app"`）
- Test: `tests/ws-protocol.test.ts`

**Interfaces:**
- Consumes: `SessionSnapshot`、`SessionState`、`ChatEntry`、`ExtensionRequest`、`CommandInfo`。
- Produces:

```ts
// src/shared/ws.ts
export type ClientMessage =
  | { type: "subscribe"; sessionId: string }
  | { type: "unsubscribe" }
  | { type: "prompt"; sessionId: string; text: string }
  | { type: "abort"; sessionId: string }
  | { type: "runCommand"; sessionId: string; requestId: string; name: string; args?: string }
  | { type: "refreshCommands"; sessionId: string }
  | { type: "closeSession"; sessionId: string }
  | { type: "setModel"; sessionId: string; provider: string; modelId: string }
  | { type: "setThinkingLevel"; sessionId: string; level: string }
  | { type: "extensionResponse"; sessionId: string; requestId: string; response: unknown }
  | { type: "reconnectSession"; sessionId: string };

export type WsErrorCode =
  | "taken-over" | "unauthorized" | "forbidden-origin" | "invalid-message"
  | "session-not-found" | "session-running" | "session-busy"
  | "command-not-found" | "unsupported-command" | "internal";

export type ServerMessage =
  | ({ type: "snapshot" } & SessionSnapshot)
  | { type: "event"; sessionId: string; seq: number; event: { type: "view"; snapshot: SessionSnapshot } }
  | { type: "sessionUpdate"; sessionId: string; status: SessionStatus; needsAction: boolean; title: string; lastActivityAt: string; lastCompletedAt: string | null; lastReadAt: string | null; error: string | null }
  | { type: "commandsUpdate"; sessionId: string; commands: CommandInfo[] }
  | { type: "commandResult"; sessionId: string; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "extensionUpdate"; sessionId: string; pendingExtensions: ExtensionRequest[] }
  | { type: "error"; sessionId?: string; code: WsErrorCode; message: string }
  | { type: "sessionsChanged" };

// src/server/ws/app-commands.ts
export const APP_COMMANDS: CommandInfo[];
export const TUI_ONLY_COMMANDS: readonly string[];
export function mergeCommands(piCommands: CommandInfo[]): CommandInfo[];
export function isTuiOnly(name: string): boolean;
```

- [ ] **Step 1: 写失败的测试**

`tests/ws-protocol.test.ts`：

```ts
import { expect, it } from "vitest";
import { APP_COMMANDS, isTuiOnly, mergeCommands, TUI_ONLY_COMMANDS } from "../src/server/ws/app-commands.js";

it("应用命令表包含 spec 列出的全部应用命令", () => {
  expect(APP_COMMANDS.map((c) => c.name)).toEqual([
    "/new", "/resume", "/name", "/model", "/thinking", "/compact",
    "/session", "/export", "/copy", "/reload", "/help",
  ]);
  expect(APP_COMMANDS.every((c) => c.source === "app")).toBe(true);
});

it("pi 命令与应用命令同名时：有别名显示别名，否则隐藏", () => {
  const merged = mergeCommands([
    { name: "/name", source: "extension" },
    { name: "/model", source: "extension", aliases: ["/m"] },
    { name: "/deploy", source: "prompt" },
  ]);
  expect(merged.map((c) => c.name)).toEqual([...APP_COMMANDS.map((c) => c.name), "/m", "/deploy"]);
});

it("TUI 独有命令被识别且不在命令表里", () => {
  expect(TUI_ONLY_COMMANDS).toContain("/settings");
  expect(isTuiOnly("/settings")).toBe(true);
  expect(isTuiOnly("/deploy")).toBe(false);
  expect(mergeCommands([]).some((c) => TUI_ONLY_COMMANDS.includes(c.name))).toBe(false);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-protocol.test.ts`
Expected: FAIL，找不到 `src/server/ws/app-commands.js`。

- [ ] **Step 3: 实现协议类型和命令表**

- `src/shared/session.ts`：`CommandInfo.source` 改为 `"app" | "extension" | "prompt" | "skill"`，增加 `action?: AppCommandAction`、`aliases?: string[]`；`AppCommandAction = "new" | "resume" | "name" | "model" | "thinking" | "compact" | "session" | "export" | "copy" | "reload" | "help"`。
- `APP_COMMANDS` 按上面顺序，名称带前导 `/`，描述中文，`argumentHint`：`/name` 为 `<标题>`、`/compact` 为 `[说明]`，其余可选。
- `TUI_ONLY_COMMANDS = ["/settings","/login","/logout","/share","/scoped-models","/llama","/mcp","/bug"]`。
- `mergeCommands`：应用命令在前；pi 命令 `name` 与任一应用命令同名时，若有 `aliases[0]` 则以该别名加入，否则丢弃；其余按原顺序追加；过滤 `isTuiOnly`。
- `src/shared/ws.ts` 按 Interfaces 写全部联合类型。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/ws-protocol.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/shared/ws.ts src/shared/session.ts src/server/ws/app-commands.ts tests/ws-protocol.test.ts
git commit -m "feat: define websocket protocol and app command table"
```

---

### Task 2: SessionManager 订阅与命令执行扩展

**Files:**
- Modify: `src/server/sessions/manager.ts`、`src/server/sessions/commands.ts`
- Test: `tests/session-manager-ws.test.ts`、`tests/session-commands.test.ts`

**Interfaces:**
- Consumes: `compact`/`getSessionStats`/`setModel`/`setThinkingLevel` from `src/server/sessions/commands.js`；`fetchCommandTable`。
- Produces:

```ts
export type ManagerEvent =
  | { type: "view"; sessionId: string; snapshot: SessionSnapshot }
  | { type: "sessions-changed" };

export interface SessionManager {
  // 现有方法保持不变，新增：
  subscribe(listener: (event: ManagerEvent) => void): () => void;
  getProjectPath(sessionId: string): string | null;
  canReload(sessionId: string): boolean;
  compact(sessionId: string): Promise<void>;
  reload(sessionId: string): Promise<CommandInfo[]>;
  getSessionStats(sessionId: string): Promise<Record<string, unknown>>;
  setModel(sessionId: string, provider: string, modelId: string): Promise<void>;
  setThinkingLevel(sessionId: string, level: string): Promise<void>;
}

// src/server/sessions/commands.ts
export interface CommandTable { commands: CommandInfo[]; hasReloadHelper: boolean }
export async function fetchCommandTable(client: RpcClient): Promise<CommandTable>;
export async function fetchCommands(client: RpcClient): Promise<CommandInfo[]>; // = table.commands
```

- [ ] **Step 1: 写失败的测试**

`tests/session-manager-ws.test.ts`，至少包含：

```ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

function context() {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-mgrws-"));
  const project = join(dir, "project");
  mkdirSync(project);
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [],
    steps: [
      { match: "get_commands", response: { commands: [{ name: "m-pi:reload", source: "extension" }] } },
      { match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] },
    ],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db, now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [join(import.meta.dirname, "fixtures/fake-pi.mjs"), scenario] },
  });
  return { dir, project, db, manager };
}

it("subscribe 收到 view 事件，且 seq 单调递增", async () => {
  const ctx = context();
  const events: any[] = [];
  const off = ctx.manager.subscribe((e) => events.push(e));
  const session = await ctx.manager.create({ projectPath: ctx.project });
  await ctx.manager.prompt(session.id, "hi");
  expect(events.filter((e) => e.type === "view").length).toBeGreaterThan(0);
  const seqs = events.filter((e) => e.type === "view" && e.sessionId === session.id).map((e) => e.snapshot.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  off();
  await ctx.manager.shutdown();
});

it("compact/session/reload 命令被转发，reload 运行中被拒绝", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: ctx.project });
  await ctx.manager.prompt(session.id, "hi");
  expect(ctx.manager.canReload(session.id)).toBe(true);
  await expect(ctx.manager.reload(session.id)).rejects.toThrow(/运行中/);
  await expect(ctx.manager.compact(session.id)).resolves.toBeUndefined();
  await expect(ctx.manager.getSessionStats(session.id)).resolves.toEqual({});
  await ctx.manager.abort(session.id);
  await expect(ctx.manager.reload(session.id)).resolves.toBeInstanceOf(Array);
  await ctx.manager.shutdown();
});
```

`tests/session-commands.test.ts` 追加：

```ts
it("fetchCommandTable 报告 reload helper 是否可用但命令表仍隐藏它", async () => {
  // fake RPC 返回 commands: [{name:"m-pi:reload", source:"extension"}, {name:"deploy", source:"prompt"}]
  // 断言 table.hasReloadHelper === true 且 table.commands 不含 m-pi:reload。
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-manager-ws.test.ts`
Expected: FAIL，`subscribe`/`compact` 不存在。

- [ ] **Step 3: 实现 manager 扩展**

- `notify(session)` 先 `seq += 1`，再依次调用 `options.onChange?.(id)` 与所有订阅者 `{ type: "view", sessionId, snapshot: snapshot(session) }`。
- 新增 `emitSessionsChanged()`：调用所有订阅者 `{ type: "sessions-changed" }`；在 `create` 成功后、首次 `prompt` 落库后、`closeSession({remove:true})` 后、`closeProjectSessions` 后、`rename` 成功后调用。
- `compact`/`getSessionStats`/`setModel`/`setThinkingLevel`：`ensureRunning` 后调用 `commands.ts` 对应函数；`setModel`/`setThinkingLevel` 成功后 `notify`。
- `getProjectPath`：内存会话直接返回 `projectPath`，否则从 `getSession(db, id)` 返回 `projectPath` 或 null；供 `/new` 使用。
- `refreshCommands` 改用 `fetchCommandTable`，把 `hasReloadHelper` 存到会话状态；`canReload(id)` 返回该标志；`fetchCommands` 保持“只返回命令表”的兼容行为。
- `create` 在 `readState` 成功后调用一次 `refreshCommands(id)`，让新会话立刻有命令表和 reload 能力标记。
- `reload` 先检查 `canReload`，false 时抛 `Error("helper 未加载，请关闭并重新打开会话")`。
- `reload`：`ensureRunning`；若 `snapshot(session).state.status === "running"` 抛 `Error("会话运行中，无法重载")`；`await proc.client.send("prompt", { message: "/m-pi:reload" })`；`await refreshCommands(id)`；返回命令表。
- 订阅者异常不得中断其他订阅者：逐个 `try/catch`，错误写 `console.error`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-manager-ws.test.ts tests/session-manager.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts src/server/sessions/commands.ts tests/session-manager-ws.test.ts tests/session-commands.test.ts
git commit -m "feat: add manager subscriptions and command execution"
```

---

### Task 3: WebSocket 路由、鉴权与单连接接管

**Files:**
- Create: `src/server/ws/hub.ts`
- Modify: `src/server/app.ts`、`package.json`
- Test: `tests/ws-handshake.test.ts`、`tests/helpers/ws.ts`

**Interfaces:**
- Consumes: `AppDeps`、`verifySessionToken`、`SESSION_COOKIE`、`SessionManager`。
- Produces:

```ts
export interface WsHub {
  connect(socket: WebSocket, request: FastifyRequest): void;
  close(): void;
}
export function createWsHub(deps: AppDeps): WsHub;
export function registerWsRoutes(app: FastifyInstance, deps: AppDeps): void;
// tests/helpers/ws.ts
export async function listenForWs(ctx: ReturnType<typeof makeTestContext>): Promise<{ url: string; close(): Promise<void> }>;
export function openWs(url: string, cookie: string, origin?: string): WebSocket;
export function nextMessage(socket: WebSocket): Promise<any>;
export function nextOfType(socket: WebSocket, type: string): Promise<any>;
```

- [ ] **Step 1: 安装依赖并写失败的测试**

```bash
npm i @fastify/websocket
npm i -D ws @types/ws
```

`tests/ws-handshake.test.ts`，至少包含：

```ts
import { expect, it } from "vitest";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, openWs } from "./helpers/ws.js";

it("无 Cookie 的升级请求被拒绝", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, "");
  await expect(nextMessage(socket)).rejects.toThrow();
  await server.close();
  await ctx.close();
});

it("Origin 与 Host 不一致被拒绝", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const cookie = await login(ctx.app);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie, "http://evil.example");
  await expect(nextMessage(socket)).rejects.toThrow();
  await server.close();
  await ctx.close();
});

it("第二个连接接管旧连接", async () => {
  const ctx = makeTestContext();
  const server = await listenForWs(ctx);
  const cookie = await login(ctx.app);
  const first = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(first); // 连接建立后 Hub 发送的首帧 sessionsChanged
  const second = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  const taken = await nextMessage(first);
  expect(taken).toMatchObject({ type: "error", code: "taken-over" });
  await server.close();
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-handshake.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 Hub 路由与鉴权**

- `app.register(websocket)` 在 `buildApp` 中、路由注册前；在 `buildApp` 末尾（session 路由之后）调用 `registerWsRoutes(app, deps)`。
- `app.get("/ws", { websocket: true, preValidation: verify }, handler)`；`verify` 读取 `request.cookies[SESSION_COOKIE]`，失败抛 `HttpError(401,"unauthorized","请先登录")`；`origin ?? referer` 缺失抛 403 `origin-required`，host 不匹配抛 403 `forbidden-origin`。
- `registerWsRoutes` 创建单例 Hub，并注册 `app.addHook("onClose", () => hub.close())`。
- `WsHub.connect`：若已有活动 socket，先 `send({type:"error", code:"taken-over", message:"已在另一处打开"})`，再 `close(4001, "taken-over")`；把新 socket 设为 active；连接建立后立即发送 `{ type: "sessionsChanged" }`（首帧用于测试与前端刷新）。
- 旧 socket 的 `message` 处理器在 `active !== socket` 时直接忽略；`close` 时只有 `active === socket` 才清空。
- `close()` 关闭活动 socket 并清空。

- [ ] **Step 4: 实现测试辅助**

`tests/helpers/ws.ts`：`listenForWs` 调 `ctx.app.listen({ host: "127.0.0.1", port: 0 })`，从 `ctx.app.server.address()` 取端口，返回 `url` 与 close（只关监听，不关 ctx）；`openWs` 用 `new WebSocket(url, { headers: { Cookie: cookie, Origin: origin ?? url.replace("ws","http") } })`；`nextMessage` 返回下一个 `message` 解析结果，socket error/close 时 reject；`nextOfType` 循环调用 `nextMessage` 直到匹配 `type`。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/ws-handshake.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add package.json package-lock.json src/server/app.ts src/server/ws/hub.ts tests/helpers/ws.ts tests/ws-handshake.test.ts
git commit -m "feat: add authenticated single-connection websocket endpoint"
```

---

### Task 4: 订阅、快照与事件推送

**Files:**
- Modify: `src/server/ws/hub.ts`
- Test: `tests/ws-subscribe.test.ts`

**Interfaces:**
- Consumes: `SessionManager.subscribe`、`SessionSnapshot`、`ServerMessage`。
- Produces: `subscribe`/`unsubscribe` 处理；`snapshot` 首帧；`event`/`sessionUpdate`/`extensionUpdate` 推送。

- [ ] **Step 1: 写失败的测试**

`tests/ws-subscribe.test.ts`，至少包含：

```ts
import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, openWs } from "./helpers/ws.js";

async function setup() {
  const ctx = makeTestContext();
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  return { ctx, server, socket, session };
}

it("subscribe 先收到完整快照，随后收到递增 seq 的 view 事件", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  const snapshot = await nextMessage(socket);
  expect(snapshot).toMatchObject({ type: "snapshot", sessionId: session.id });
  expect(snapshot.seq).toBeGreaterThanOrEqual(0);
  await ctx.manager.prompt(session.id, "hi");
  const event = await nextMessage(socket);
  expect(event.type).toBe("event");
  expect(event.sessionId).toBe(session.id);
  expect(event.event).toMatchObject({ type: "view" });
  expect(event.seq).toBeGreaterThan(snapshot.seq);
  await server.close();
  await ctx.close();
});

it("unsubscribe 后不再收到该会话的 event", async () => {
  const { ctx, server, socket, session } = await setup();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextMessage(socket);
  socket.send(JSON.stringify({ type: "unsubscribe" }));
  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await new Promise((r) => setTimeout(r, 20));
  await ctx.manager.prompt(session.id, "hi");
  await new Promise((r) => setTimeout(r, 50));
  expect(received.some((m) => m.type === "event" && m.sessionId === session.id)).toBe(false);
  await server.close();
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-subscribe.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现订阅状态机**

- Hub 每个连接保存 `subscribedId`、`unsubscribeManager`、`lastExtensionsKey`、`lastCommandsKey`。
- `subscribe`：先退订旧会话；`await manager.open(sessionId)`；`manager.subscribe(listener)`；同一同步续体里发送 `{type:"snapshot", ...snapshot, commands: mergeCommands(snapshot.commands)}`（`commands` 覆盖为合并后的表）。`open` 失败发送 `error { sessionId, code:"session-not-found" }`。
- listener：只有 `event.type === "view" && event.sessionId === subscribedId` 时发送 `event` 帧；同时发送 `sessionUpdate`；`pendingExtensions` 指纹变化时发送 `extensionUpdate`；合并后的命令表指纹变化时发送 `commandsUpdate`（`commands` 用 `mergeCommands(snapshot.commands)`）。
- `sessions-changed` 直接转发。
- `unsubscribe`：调用退订函数、清空 `subscribedId`。
- 连接关闭时退订并清空活动 socket。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/ws-subscribe.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts tests/ws-subscribe.test.ts
git commit -m "feat: stream session snapshots and view events over websocket"
```

---

### Task 5: prompt、abort、reconnect、close 与错误处理

**Files:**
- Modify: `src/server/ws/hub.ts`
- Test: `tests/ws-control.test.ts`

**Interfaces:**
- Consumes: `SessionManager.prompt/abort/open/closeSession`。
- Produces: `prompt`/`abort`/`reconnectSession`/`closeSession` 处理；`error` 帧。

- [ ] **Step 1: 写失败的测试**

`tests/ws-control.test.ts`，至少包含：

```ts
import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setupSubscribed() {
  const ctx = makeTestContext();
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const session = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket); // sessionsChanged
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await nextOfType(socket, "snapshot");
  return { ctx, server, socket, session };
}

it("prompt 经 WebSocket 发送并推送事件", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  socket.send(JSON.stringify({ type: "prompt", sessionId: session.id, text: "hi" }));
  const event = await nextOfType(socket, "event");
  expect(event).toMatchObject({ sessionId: session.id, event: { type: "view" } });
  expect(ctx.manager.getSnapshot(session.id)!.entries.some((e) => e.type === "user" && e.text === "hi")).toBe(true);
  await server.close();
  await ctx.close();
});

it("畸形消息返回 error 帧且连接仍可用", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  for (const raw of ["not json", JSON.stringify({ type: "nope" }), JSON.stringify({ type: "prompt" })]) {
    socket.send(raw);
    const error = await nextMessage(socket);
    expect(error).toMatchObject({ type: "error", code: "invalid-message" });
  }
  socket.send(JSON.stringify({ type: "subscribe", sessionId: session.id }));
  await expect(nextOfType(socket, "snapshot")).resolves.toMatchObject({ sessionId: session.id });
  await server.close();
  await ctx.close();
});

it("reconnectSession 重新打开已关闭会话并返回新快照", async () => {
  const { ctx, server, socket, session } = await setupSubscribed();
  await ctx.manager.prompt(session.id, "hi");
  await ctx.manager.abort(session.id);
  socket.send(JSON.stringify({ type: "reconnectSession", sessionId: session.id }));
  const snapshot = await nextOfType(socket, "snapshot");
  expect(snapshot).toMatchObject({ sessionId: session.id });
  expect(snapshot.state.status).not.toBe("running");
  await server.close();
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-control.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现控制消息**

- 所有入站帧先 `JSON.parse` 并校验 `type` 是字符串；失败回 `error { code:"invalid-message" }`，连接保持。
- `prompt`：必须同时有 `sessionId`/`text`（string）；`await manager.prompt`，异常回 `error { sessionId, code:"internal", message }`；不自动重发。
- `abort`：`await manager.abort`。
- `reconnectSession`：`const snapshot = await manager.open(id)`，回 `{type:"snapshot", ...snapshot}`（不改变订阅）。
- `closeSession`：`await manager.closeSession(id)`；若当前订阅该会话则退订；广播 `sessionsChanged`（manager 已发）。
- 未订阅的 `prompt`/`abort` 允许执行（前端可能在切换间隙发送），但错误要带 sessionId。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/ws-control.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts tests/ws-control.test.ts
git commit -m "feat: handle websocket prompt, abort, reconnect and close"
```

---

### Task 6: runCommand、命令表刷新与 TUI 命令拦截

**Files:**
- Modify: `src/server/ws/hub.ts`、`src/server/ws/app-commands.ts`、`src/server/sessions/commands.ts`
- Test: `tests/ws-commands.test.ts`、`tests/session-commands.test.ts`

**Interfaces:**
- Consumes: `mergeCommands`、`isTuiOnly`、`SessionManager` 新增方法；prompt 模板文件的 frontmatter。
- Produces: `runCommand`/`refreshCommands` 处理；`commandResult`、`commandsUpdate`；prompt 命令的 `argumentHint`。

- [ ] **Step 1: 写失败的测试**

`tests/ws-commands.test.ts`，至少包含：

```ts
it("/new 在会话所属项目下创建会话并返回摘要", async () => {
  // subscribe 会话后 runCommand new，断言 commandResult ok 且 data.session.projectPath 正确
});

it("/name 改名并更新快照标题", async () => {
  // runCommand name 带 args，断言 commandResult ok 且后续 sessionUpdate.title
});

it("/settings 被拒绝且不会发送 prompt", async () => {
  // runCommand settings，断言 commandResult ok=false、error 含"暂不支持"
});

it("/reload 运行中被拒绝，空闲后成功并刷新命令表", async () => {
  // 使用 makeTestContext({ scenario: { ... get_commands 返回 m-pi:reload,
  // prompt 事件含 agent_start } })；agent_start 后 runCommand reload → error；
  // abort 后 reload → commandsUpdate。
});

it("手动输入 TUI 独有命令被拦截", async () => {
  // 发送 {type:"prompt", text:"/settings"}，断言收到 error code unsupported-command
  // 且 manager.getSnapshot 中没有新增 user 条目。
});
```

`tests/session-commands.test.ts` 追加：

```ts
it("prompt 模板的 argument-hint 从 frontmatter 读取且不泄露路径", async () => {
  // 临时目录写 deploy.md：---\ndescription: 发布\nargument-hint: <环境>\n---
  // fake RPC 返回 { name:"/deploy", source:"prompt", sourceInfo:{path} }
  // 断言返回项 argumentHint === "<环境>"，序列化结果不含临时路径。
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-commands.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现命令执行**

- `runCommand` 校验 `requestId`/`name` 字符串；`isTuiOnly(name)` 或 `name` 不在应用命令表 → `commandResult { ok:false, error:"Web 端暂不支持" }`，绝不调用 `manager.prompt`。
- `prompt` 处理器在转发前取文本第一个 token（按空白切分）；若 `isTuiOnly(token)`，回 `error { sessionId, code:"unsupported-command", message:"Web 端暂不支持" }` 并直接返回，不调用 `manager.prompt`。未知 `/xxx` 仍按普通文本发送。
- `executeAppCommand(sessionId, name, args)`：
  - `/new`：`const projectPath = manager.getProjectPath(sessionId)`；为 null 则返回错误；`manager.create({ projectPath, title: args?.trim() || undefined })`，返回 `{ session }`。
  - `/resume`：返回 `{ sessions: manager.listSummaries() }`。
  - `/name`：`args` 必须非空，`manager.rename`。
  - `/compact`：`manager.compact`。
  - `/session`：`manager.getSessionStats`。
  - `/reload`：`manager.reload`，随后发送 `commandsUpdate`。
  - `/export`：返回 `{ url: "/api/sessions/<id>/export?format=html" }`。
  - `/copy`：从当前快照取最后一条 `assistant` 条目文本，返回 `{ text }`。
  - `/help`：返回 `{ commands: APP_COMMANDS }`。
  - `/model`、`/thinking`：返回 `{ action: "picker" }`（由前端打开选择器）。
- `refreshCommands`：`manager.refreshCommands` 后发送 `commandsUpdate`。
- `src/server/sessions/commands.ts`：`fetchCommands` 在 `source === "prompt"` 且 `sourceInfo.path` 是字符串时，读取该文件前 8KB，解析开头 `---` 块中的 `argument-hint:` 值写入 `CommandInfo.argumentHint`；读取或解析失败忽略；路径仍不进入返回值。
- 命令表合并：订阅 snapshot 的 `commands` 用 `mergeCommands(snapshot.commands)` 计算后再下发；`/reload` 的 `disabledReason` 在 `status === "running"` 时为 `"运行中无法重载"`，`manager.canReload(id) === false` 时为 `"helper 未加载，请关闭并重新打开会话"`；`/compact` 运行中为 `"运行中无法压缩"`。
- Hub 维护 `compacting: Set<string>`：执行 `/compact` 期间加入，`finally` 删除；`runCommand reload` 在集合中时返回 `commandResult { ok:false, error:"压缩中无法重载" }`，满足“压缩中禁用”。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/ws-commands.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts src/server/ws/app-commands.ts src/server/sessions/commands.ts tests/ws-commands.test.ts tests/session-commands.test.ts
git commit -m "feat: execute app commands over websocket"
```

---

### Task 7: 模型、思考级别、扩展响应与导出

**Files:**
- Modify: `src/server/ws/hub.ts`、`tests/fixtures/fake-pi.mjs`
- Test: `tests/ws-settings.test.ts`

**Interfaces:**
- Consumes: `SessionManager.setModel/setThinkingLevel/respondToExtension/exportHtml`；`extensionUpdate`；假 pi 的 `callsFile` 记录。
- Produces: `setModel`/`setThinkingLevel`/`extensionResponse`/`refreshCommands` 处理；`extensionUpdate` 推送。

- [ ] **Step 1: 写失败的测试**

`tests/ws-settings.test.ts`，至少包含：

```ts
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("setModel/setThinkingLevel 转发到 pi", async () => {
  // 场景带 callsFile: <temp>/calls.jsonl；连接并 subscribe 后发送
  // {type:"setModel", provider:"p", modelId:"m"} 与 {type:"setThinkingLevel", level:"high"}
  // 等待 50ms，读取 calls.jsonl，断言包含 set_model 与 set_thinking_level 两条记录。
});

it("extensionResponse 回传后弹窗从队列移除并推送 extensionUpdate", async () => {
  // 场景 steps 在 get_state（或 open 期间任意命令）时输出 extension_ui_request；
  // 订阅得到 extensionUpdate；回答后收到空队列的 extensionUpdate。
});

it("未知 requestId 的 extensionResponse 返回 error 帧", async () => {
  // 断言 error code 为 invalid-message 或 session-not-found，连接仍可用
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-settings.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现设置与弹窗**

- `setModel`/`setThinkingLevel`：校验字符串参数，调用 manager 对应方法；成功回 `commandResult { ok:true }`？spec 没有 result 要求；发送 `sessionUpdate` 由 manager 的 notify 驱动。
- `extensionResponse`：校验 `requestId` 与 `sessionId`，调用 `manager.respondToExtension`；失败回 `error { sessionId, code:"invalid-message" }`。
- `refreshCommands`：调用 manager 并发送 `commandsUpdate`。
- 订阅 listener 在 `pendingExtensions` 深比较变化时发送 `extensionUpdate`（按 requestId 顺序）。
- 修改 `tests/fixtures/fake-pi.mjs`：场景含 `callsFile` 时，每收到一条命令先追加一行 `{"method":..., "params":...}` 到该文件，再按原逻辑响应；不影响默认场景。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/ws-settings.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/ws/hub.ts tests/ws-settings.test.ts
git commit -m "feat: forward model, thinking and extension responses over websocket"
```

---

### Task 8: 端到端验收、spec 与 AGENTS 更新

**Files:**
- Test: `tests/ws-e2e.test.ts`
- Modify: `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（§5.3）
- Modify: `AGENTS.md`（当前状态）

**Interfaces:**
- Consumes: 全部前序任务。
- Produces: 覆盖 spec 4.7/5.3 的集成测试；spec 记录事件帧与单连接行为。

- [ ] **Step 1: 写端到端测试**

`tests/ws-e2e.test.ts`，至少包含：

```ts
import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";
import { listenForWs, nextMessage, nextOfType, openWs } from "./helpers/ws.js";

async function setupTwo() {
  const ctx = makeTestContext();
  const project = `${ctx.dir}/project`;
  mkdirSync(project);
  insertProject(ctx.db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const a = await ctx.manager.create({ projectPath: project });
  const b = await ctx.manager.create({ projectPath: project });
  const cookie = await login(ctx.app);
  const server = await listenForWs(ctx);
  const socket = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(socket);
  return { ctx, server, socket, a, b, cookie };
}

it("两个会话各自订阅互不串流，切换订阅后旧会话继续运行", async () => {
  const { ctx, server, socket, a, b } = await setupTwo();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  socket.send(JSON.stringify({ type: "subscribe", sessionId: b.id }));
  await nextOfType(socket, "snapshot");

  const received: any[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await ctx.manager.prompt(a.id, "a 的任务");
  await new Promise((r) => setTimeout(r, 100));
  expect(received.some((m) => m.type === "event" && m.sessionId === a.id)).toBe(false);

  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  await ctx.manager.prompt(a.id, "继续");
  const event = await nextOfType(socket, "event");
  expect(event.sessionId).toBe(a.id);
  await server.close();
  await ctx.close();
});

it("发送后断开，重连仍能看到会话与最新快照", async () => {
  const { ctx, server, socket, a, cookie } = await setupTwo();
  socket.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await nextOfType(socket, "snapshot");
  socket.send(JSON.stringify({ type: "prompt", sessionId: a.id, text: "断开前的消息" }));
  await nextOfType(socket, "event");
  socket.close();

  const again = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(again);
  again.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  const snapshot = await nextOfType(again, "snapshot");
  expect(snapshot.entries.some((e: any) => e.type === "user" && e.text === "断开前的消息")).toBe(true);
  await server.close();
  await ctx.close();
});

it("第二个连接接管后旧连接不再收到事件", async () => {
  const { ctx, server, a, cookie } = await setupTwo();
  const first = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(first);
  const second = openWs(`${server.url.replace("http", "ws")}/ws`, cookie);
  await nextMessage(second);
  const taken = await nextOfType(first, "error");
  expect(taken.code).toBe("taken-over");

  second.send(JSON.stringify({ type: "subscribe", sessionId: a.id }));
  await expect(nextOfType(second, "snapshot")).resolves.toMatchObject({ sessionId: a.id });
  await server.close();
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/ws-e2e.test.ts`
Expected: FAIL。

- [ ] **Step 3: 修复集成缺口**

按失败输出修复 Hub/Manager 的连接、订阅或关闭顺序；不得修改断言绕过。

- [ ] **Step 4: 运行全量测试与构建**

Run: `npm test && npm run build`
Expected: 全部 PASS，构建通过，输出无未解释警告。

- [ ] **Step 5: 更新文档**

- spec §5.3：把 `event` 描述改为“服务端归约后的视图事件（`{ type: "view", snapshot }`）”；补充 `snapshot` 含 `entries`；补充单连接接管与 `/ws` 鉴权说明。
- `AGENTS.md` 当前状态：增加“已有 WebSocket 会话协议；尚无前端”。

- [ ] **Step 6: 提交**

```bash
git add docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md AGENTS.md tests/ws-e2e.test.ts
git commit -m "test: cover websocket session protocol end to end"
```

---

## 完成后状态

- `/ws` 支持 Cookie + Origin 鉴权、单连接接管、订阅快照、实时视图事件、状态/命令/弹窗更新、prompt/abort/reconnect/close、应用命令与命令表刷新。
- 前端可以通过一个连接完成会话切换、发送、停止、改名、压缩、导出和扩展弹窗回答；断线重连不打断 pi 进程。
- 仍没有 React 前端、真实 pi 冒烟和 systemd；这些由计划 04–05 交付。
