# m-pi V1 pi RPC 会话层实现计划（02）

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已交付的服务端基础上接入 pi RPC 子进程，实现会话创建/恢复、对话历史重建、实时事件归约、后台运行与重启标记，使「会话」成为真正可运行、可恢复的一等对象。

**Architecture:** 每个活动会话由一个 `pi --mode rpc` 子进程独占；服务端自实现严格 JSONL 协议客户端，进程管理器负责生命周期和进程组清理；`shared/` 中的纯函数把 pi 的 entry 树和事件归约成快照；HTTP 层只暴露创建、重命名同步、导出和删除入口，WebSocket 在计划 03 消费同一份快照。

**Tech Stack:** Node ≥ 22.19、TypeScript、Fastify 5、`better-sqlite3`、Vitest；pi ≥ 1.6 通过进程边界调用（本机当前 pi 1.4.0，不能用于真实冒烟）。

**Spec:** `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（第 4.2、4.3、4.4、4.5 的 pi 侧部分、4.8、5.4–5.8、5.11–5.12）

## 本计划已定下的决定

1. **不直接使用 pi 包导出的 `RpcClient`**：本机 pi 为 1.4.0，低于 spec 要求的 1.6，无法核对 `RpcClient` 在服务端的行为；spec 5.4 允许自实现。因此本计划自实现约 200 行的客户端，严格持有分帧、关联和背压逻辑。最后一步把这条决定回写 spec 第 7 节。
2. **helper 扩展在本计划创建**：`extensions/m-pi-helper.js` 内容就是 spec 5.5 给出的最小 ESM 扩展。每个会话按 spec 传入 `-e <path>`；计划 05 只负责真实 pi 冒烟与 systemd，不重复创建文件。
3. **测试全部使用假 pi**：`tests/fixtures/fake-pi.mjs` 是 Node 脚本，按场景 JSON 输出响应和事件；测试通过可注入的 launcher（`{ path, args }`，默认 `{ path: config.piPath, args: [] }`）把 `node fake-pi.mjs <scenario>` 放在 pi 参数之前。真实 pi 冒烟仍属计划 05。
4. **不新增调试用 HTTP 端点**：流式快照由 `SessionManager.getSnapshot()` 暴露给计划 03 的 WebSocket；本计划的集成测试直接调用该接口，不向浏览器暴露额外路由。
5. **状态名用英文**：`running` / `completed-unread` / `completed-read`，对应 spec 4.3 的三种中文状态。
6. **pi 版本检查惰性执行**：首次启动会话时执行 `<piPath> --version` 一次并缓存；假 pi 场景返回 `1.6.0`。低于 1.6 时该会话进入错误态，不启动进程。
7. **空闲进程不回收**（spec 风险节允许 5 个会话同时存在），V1 不做。

## Global Constraints

- pi ≥ 1.6；活动会话只由一个 pi RPC 子进程拥有，同一会话文件不允许双写；SDK 不驱动活动会话。
- RPC 分帧：严格 JSONL，只用 `\n` 分帧，行尾可选 `\r` 去掉；**不要用 Node `readline`**（会在 U+2028 / U+2029 处错误切分）。
- 会话 cwd 固定为项目目录；不传 `--no-session`；每个会话用 `-e <helperExtensionPath>` 显式加载 helper。
- `prompt` 不设超时；`get_state`/`get_entries` 等命令超时 10 秒；超时后报错但不盲目重发。
- 关闭：关闭 stdin → 等待有序退出（最长 5 秒）→ 向整个进程组发 `SIGTERM` → 再超时发 `SIGKILL`；stderr 全量写 `logDir/<sessionId>.log`。
- 对话正文唯一事实是 pi 的 JSONL 会话文件；应用数据库只存元数据，不复制消息内容。
- 运行状态只以 `agent_start` / `agent_settled` 为准；`prompt` 的 `disposition: "handled"` 只显示系统行，不作为运行结束依据。
- 从未发送过消息的空会话不写入持久化元数据；服务重启后不自动重发 prompt，运行中的会话标记「上次运行被中断」。
- 未读 = `lastCompletedAt > lastReadAt`；页面不可见期间完成算未读（页面可见性由计划 04 负责）。
- 口令、Cookie、Origin、CSP、路径规范化等计划 01 的约束继续生效。
- Node ≥ 22.19；文档、日志、界面文案使用中文，代码标识符用英文。
- 不引入 WebSocket、React、SDK worker、浏览器终端/PTY；本计划不启动除 pi 与版本探测外的子进程。

## Review Focus

1. **JSONL 分帧边界**：帧内含 U+2028/U+2029、CRLF、chunk 恰好切在转义序列中间时，必须仍只按 `\n` 分出一帧；测试见 Task 2。
2. **进程组残留**：会话派生的 bash/扩展子进程必须随会话一起结束，不能变孤儿；测试见 Task 3。
3. **分支与事件竞态**：`get_entries` 含已放弃分支，实时事件与增量可能重叠；必须只渲染 `leafId` 当前分支并按 entry id 去重；测试见 Task 4 与 Task 6。
4. **`handled` 后跟随 `agent_start`**：单独 `handled` 不进入运行态，但若随后收到 `agent_start` 必须进入运行态；测试见 Task 6。
5. **重启与空会话**：从未发消息的会话重启后不出现；重启时仍标记 running 的会话必须变为「已完成（未读）」并显示「上次运行被中断」，且不重发 prompt；测试见 Task 5、Task 9。

---

### Task 1: 共享快照契约与纯归约函数

**Files:**
- Create: `src/shared/session.ts`
- Test: `tests/session-reducer.test.ts`

**Interfaces:**
- Consumes: 无；后续所有任务依赖这些类型。
- Produces:

```ts
export type SessionStatus = "running" | "completed-unread" | "completed-read";
export type ChatEntryType = "user" | "assistant" | "tool" | "system" | "compaction";
export interface ChatEntry {
  id: string; type: ChatEntryType; text: string; thinking?: string;
  toolCallId?: string; toolName?: string; details?: unknown; temporary?: boolean;
  contentIndex?: number;
}
export interface ExtensionRequest {
  requestId: string; kind: "confirm" | "select" | "input" | "editor";
  title?: string; message?: string; options?: string[];
}
export interface CommandInfo {
  name: string; description?: string; source: "extension" | "prompt" | "skill";
  sourceTag?: string; argumentHint?: string; disabledReason?: string;
}
export interface SessionState {
  status: SessionStatus; title: string; lastActivityAt: string;
  lastCompletedAt: string | null; lastReadAt: string | null;
  error: string | null; needsAction: boolean;
}
export interface SessionSnapshot {
  sessionId: string; seq: number; state: SessionState;
  entries: ChatEntry[]; draft: ChatEntry[];
  pendingExtensions: ExtensionRequest[]; commands: CommandInfo[];
}
export interface PiEntry {
  id: string; parentId: string | null; type: string; role?: string;
  message?: unknown; details?: unknown;
}
export function selectBranch(entries: PiEntry[], leafId: string | null): PiEntry[];
export function mergeEntries(current: ChatEntry[], incoming: ChatEntry[]): ChatEntry[];
export function statusFromEvents(sawAgentStart: boolean, sawAgentSettled: boolean, isUnread: boolean): SessionStatus;
```

- [ ] **Step 1: 写失败的测试**

`tests/session-reducer.test.ts`，至少包含：

```ts
import { describe, expect, it } from "vitest";
import { mergeEntries, selectBranch, statusFromEvents } from "../src/shared/session.js";

const entry = (id: string, parentId: string | null): any => ({ id, parentId, type: "message" });

describe("selectBranch", () => {
  it("只沿 leafId 回溯当前分支，忽略已放弃分支", () => {
    const tree = [entry("a", null), entry("b", "a"), entry("c", "b"), entry("d", "b")];
    expect(selectBranch(tree, "d").map((e) => e.id)).toEqual(["a", "b", "d"]);
  });

  it("leafId 为 null 时返回空数组", () => {
    expect(selectBranch([entry("a", null)], null)).toEqual([]);
  });
});

describe("mergeEntries", () => {
  it("按 id 去重，保留先到的内容", () => {
    const a: any = { id: "m1", type: "assistant", text: "A" };
    expect(mergeEntries([a], [{ ...a, text: "B" }])).toEqual([a]);
  });
});

describe("statusFromEvents", () => {
  it("handled 后仍可进入运行态；settled 后未读取决于传入值", () => {
    expect(statusFromEvents(true, false, false)).toBe("running");
    expect(statusFromEvents(true, true, true)).toBe("completed-unread");
    expect(statusFromEvents(true, true, false)).toBe("completed-read");
    expect(statusFromEvents(false, false, true)).toBe("completed-unread");
  });
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-reducer.test.ts`
Expected: FAIL，找不到 `src/shared/session.js`。

- [ ] **Step 3: 实现 `src/shared/session.ts`**

按 Interfaces 写全部类型；`selectBranch` 从 `leafId` 沿 `parentId` 回溯到根再反转，遇到环或缺失父节点时停止；`mergeEntries` 用 `Map<id, ChatEntry>`，先到优先；`statusFromEvents` 优先返回 `running`，否则按 `isUnread` 二选一。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-reducer.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/shared/session.ts tests/session-reducer.test.ts
git commit -m "feat: add shared session snapshot types and pure reducers"
```

---

### Task 2: JSONL 协议客户端与假 pi 夹具

**Files:**
- Create: `src/server/rpc/jsonl.ts`、`src/server/rpc/client.ts`
- Create: `tests/fixtures/fake-pi.mjs`
- Test: `tests/rpc-jsonl.test.ts`、`tests/rpc-client.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:

```ts
// src/server/rpc/jsonl.ts
export function createJsonlDecoder(onLine: (line: string) => void): (chunk: Buffer | string) => void;
export function encodeJsonl(value: unknown): string;

// src/server/rpc/client.ts
export type PiLine =
  | { kind: "response"; id: number; result?: unknown; error?: string }
  | { kind: "event"; name: string; data: Record<string, unknown> }
  | { kind: "extension"; request: Record<string, unknown> }
  | { kind: "parse-error"; raw: string };
export function classifyRpcLine(value: unknown): PiLine;
export interface RpcTransport { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream }
export interface RpcClientOptions {
  commandTimeoutMs?: number; // 默认 10000
  onEvent?: (line: PiLine) => void;
}
export class RpcClient {
  constructor(transport: RpcTransport, options?: RpcClientOptions);
  send<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}
```

- [ ] **Step 1: 写失败的测试**

`tests/rpc-jsonl.test.ts`，至少包含：

```ts
import { expect, it } from "vitest";
import { createJsonlDecoder } from "../src/server/rpc/jsonl.js";

it("只在 LF 处分帧，CRLF 去掉尾部 CR", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  decode(Buffer.from('{"a":1}\r\n{"b":2}\n'));
  expect(lines).toEqual(['{"a":1}', '{"b":2}']);
});

it("U+2028 / U+2029 不切帧，即便 chunk 落在字符中间", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  const payload = `${JSON.stringify({ text: "A B C" })}\n`;
  const bytes = Buffer.from(payload);
  decode(bytes.subarray(0, 12));
  decode(bytes.subarray(12));
  expect(lines).toEqual([JSON.stringify({ text: "A B C" })]);
});
```

`tests/rpc-client.test.ts`，至少包含：

```ts
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { classifyRpcLine, RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";

it("响应按 id 关联，不按到达顺序", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: string[] = [];
  stdin.on("data", (chunk) => sent.push(String(chunk)));
  const client = new RpcClient({ stdin, stdout });
  const first = client.send("get_state");
  const second = client.send("get_commands");
  const commands = JSON.parse(sent[0]!);
  const state = JSON.parse(sent[1]!);
  stdout.write(encodeJsonl({ id: state.id, result: { sessionFile: "/x.jsonl" } }));
  stdout.write(encodeJsonl({ id: commands.id, result: { commands: [] } }));
  expect(await first).toMatchObject({ sessionFile: "/x.jsonl" });
  expect(await second).toMatchObject({ commands: [] });
});

it("事件和 extension 请求不占用响应 id", () => {
  expect(classifyRpcLine({ type: "agent_start" })).toMatchObject({ kind: "event", name: "agent_start" });
  expect(classifyRpcLine({ type: "extension_ui_request", id: "r1" })).toMatchObject({ kind: "extension" });
  expect(classifyRpcLine({ id: 7, result: {} })).toMatchObject({ kind: "response", id: 7 });
});

it("命令超时后 reject 且不自动重发", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout }, { commandTimeoutMs: 20 });
  await expect(client.send("get_state")).rejects.toThrow(/超时/);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/rpc-jsonl.test.ts tests/rpc-client.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现分帧与协议客户端**

- `createJsonlDecoder` 自己维护缓冲区，按 `Buffer.indexOf(0x0a)` 切片，去掉末尾 `\r`；绝不 import `node:readline`。
- `classifyRpcLine` 规则：对象含 `id: number` 且无 `type` 或 `type === "response"` → `response`；`type === "extension_ui_request"` → `extension`；其它含字符串 `type` → `event`；其余 → `parse-error`（把原始行放 `raw`）。
- `RpcClient.send` 自增 id、写单行 JSON + `\n`（监听 `drain` 处理背压）、记录 pending；响应到达时 resolve/reject 并清理定时器；`commandTimeoutMs` 默认 10000；`close()` 拒绝所有 pending 并停止读取。

- [ ] **Step 4: 创建假 pi 夹具**

`tests/fixtures/fake-pi.mjs`：

- 第一个参数是场景 JSON 路径，其余参数（pi 的 `--mode rpc` 等）忽略；场景不存在时按空场景处理。
- 场景结构：`{ "version": "1.6.0", "state": { "sessionFile": "/tmp/fake.jsonl", "leafId": "e3" }, "entries": PiEntry[], "steps": Array<{ "match": "prompt", "response": {...}, "events": Array<{type:string, ...}> }>, "exitAfterEvents": false }`。
- 启动时若收到 `--version` 参数则打印 `version` 后退出；否则逐行读 JSON 命令，按 `method` 找第一个未消费且 `match` 相等的 step，先逐行输出其 `events`，再输出 `{ id, result }`；未匹配的方法返回空结果：`get_state` → `state`，`get_entries` → `{ entries, leafId }`，`get_commands` → `{ commands: [] }`，其它 → `{}`。
- `prompt` 的 `response` 默认 `{ disposition: "handled" }`；`entry_appended` 事件由场景显式给出；`exitAfterEvents: true` 时写完响应后在下一 tick 以退出码 1 退出，用于崩溃测试。
- 脚本只在测试中作为 `launcher.args` 使用，不进入运行时代码。

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/rpc-jsonl.test.ts tests/rpc-client.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/server/rpc/jsonl.ts src/server/rpc/client.ts tests/fixtures/fake-pi.mjs tests/rpc-jsonl.test.ts tests/rpc-client.test.ts
git commit -m "feat: add strict JSONL RPC client and fake pi fixture"
```

---

### Task 3: pi 进程生命周期与 helper 扩展

**Files:**
- Create: `src/server/rpc/process.ts`、`extensions/m-pi-helper.js`
- Test: `tests/rpc-process.test.ts`

**Interfaces:**
- Consumes: `RpcClient`、`RpcTransport`、`Config`（`piPath`、`logDir`）。
- Produces:

```ts
export interface PiLauncher { path: string; args: string[] }
export interface SpawnPiOptions {
  launcher: PiLauncher;                 // 默认 { path: config.piPath, args: [] }
  cwd: string;
  sessionArgs: string[];                // 由 Task 5 构造，含 --session-id / --session / -e
  logPath: string;
  onLine: (line: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}
export interface PiProcess {
  child: import("node:child_process").ChildProcessWithoutNullStreams;
  client: RpcClient;
  exited: boolean;
}
export function spawnPi(options: SpawnPiOptions): PiProcess;
export async function closePi(proc: PiProcess, abortCommand?: () => Promise<void>): Promise<void>;
export function helperExtensionPath(): string;
export async function assertPiVersion(launcher: PiLauncher): Promise<string>;
export class UnsupportedPiError extends Error { readonly found: string }
```

- [ ] **Step 1: 写失败的测试**

`tests/rpc-process.test.ts`，至少包含：

```ts
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closePi, helperExtensionPath, spawnPi } from "../src/server/rpc/process.js";

it("stderr 写入会话日志，进程组随 close 一起结束", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-proc-"));
  const script = join(dir, "grandchild.mjs");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    import { appendFileSync } from "node:fs";
    spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    process.stderr.write("boot stderr\\n");
    appendFileSync(${JSON.stringify(join(dir, "child.pid"))}, String(process.pid));
    process.stdin.on("end", () => setInterval(() => {}, 1000));
  `);
  const logPath = join(dir, "session.log");
  let exit: [number | null, NodeJS.Signals | null] | null = null;
  const proc = spawnPi({
    launcher: { path: process.execPath, args: [script] },
    cwd: dir, sessionArgs: [], logPath,
    onLine: () => {},
    onExit: (code, signal) => { exit = [code, signal]; },
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(readFileSync(logPath, "utf8")).toContain("boot stderr");
  const childPid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
  await closePi(proc);
  expect(exit).not.toBeNull();
  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  expect(alive).toBe(false);
});

it("helper 路径指向安装目录内的固定文件", () => {
  expect(helperExtensionPath()).toMatch(/extensions\/m-pi-helper\.js$/);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/rpc-process.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现进程封装**

- `spawnPi` 用 `spawn(path, [...launcher.args, ...sessionArgs], { cwd, stdio: ["pipe","pipe","pipe"], detached: true })`；stderr `createWriteStream(logPath, { flags: "a" })`，stdout 交给 `createJsonlDecoder` → `onLine`；`child.on("exit")` 调 `onExit` 并置 `exited = true`。
- `closePi`：可选先 `await abortCommand()`；`child.stdin.end()`；等 `exit` 最多 5000ms；超时 `process.kill(-child.pid, "SIGTERM")`，再 5000ms 后 `SIGKILL`；进程已退出时跳过信号；日志流结束。
- `helperExtensionPath` 用 `fileURLToPath(new URL("../../../extensions/m-pi-helper.js", import.meta.url))`（源码 `src/server/rpc/` 与产物 `dist/server/rpc/` 都指向仓库根的 `extensions/`），启动前由调用方校验 `existsSync` 且路径在应用目录内。
- `assertPiVersion` 用 `execFile(launcher.path, [...launcher.args, "--version"])`，解析首个版本号；`1.4.0` 抛 `UnsupportedPiError`（found 为实际版本），`1.6.0` 返回字符串。测试注入的 launcher 指向假 pi，因此不会使用本机 1.4.0。

- [ ] **Step 4: 创建 helper 扩展**

`extensions/m-pi-helper.js` 内容逐字采用 spec 5.5：

```js
export default function (pi) {
  pi.registerCommand("m-pi:reload", {
    description: "Reload pi resources (m-pi)",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
}
```

- [ ] **Step 5: 运行测试，确认通过**

Run: `npm test -- tests/rpc-process.test.ts`
Expected: PASS；无孤儿进程残留。

- [ ] **Step 6: 提交**

```bash
git add src/server/rpc/process.ts extensions/m-pi-helper.js tests/rpc-process.test.ts
git commit -m "feat: manage pi child processes and add reload helper"
```

---

### Task 4: 历史重建（get_state + get_entries）

**Files:**
- Create: `src/server/sessions/history.ts`
- Test: `tests/session-history.test.ts`

**Interfaces:**
- Consumes: `RpcClient.send`、`PiEntry`、`selectBranch` from `src/shared/session.js`。
- Produces:

```ts
export interface SessionFiles { sessionFile: string | null; leafId: string | null }
export interface HistoryResult { entries: PiEntry[]; cursor: string | null }
export async function readState(client: RpcClient): Promise<SessionFiles>;
export async function readHistory(client: RpcClient, since?: string | null): Promise<HistoryResult>;
export function entriesToChat(entries: PiEntry[]): ChatEntry[];
```

- [ ] **Step 1: 写失败的测试**

`tests/session-history.test.ts`，至少包含：

```ts
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";
import { entriesToChat, readHistory, readState } from "../src/server/sessions/history.js";

function clientResponding(handler: (method: string, params: any) => unknown) {
  const stdin = new PassThrough(); const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  stdin.on("data", (chunk) => {
    const req = JSON.parse(String(chunk));
    stdout.write(encodeJsonl({ id: req.id, result: handler(req.method, req.params) }));
  });
  return client;
}

it("沿 leafId 只重建当前分支，记录游标", async () => {
  const entries = [
    { id: "a", parentId: null, type: "message", role: "user", message: { content: "hi" } },
    { id: "b", parentId: "a", type: "message", role: "assistant", message: { content: "yo" } },
    { id: "c", parentId: "b", type: "message", role: "assistant", message: { content: "discarded" } },
  ];
  const client = clientResponding(() => ({ entries, leafId: "b" }));
  const result = await readHistory(client);
  expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  expect(result.cursor).toBe("b");
});

it("since 游标传给 get_entries", async () => {
  let seen: any;
  const client = clientResponding((_method, params) => { seen = params; return { entries: [], leafId: null }; });
  await readHistory(client, "last-id");
  expect(seen).toMatchObject({ since: "last-id" });
});

it("compaction 与 display custom 映射为系统行，未知 role 降级为纯文本", () => {
  const chat = entriesToChat([
    { id: "1", parentId: null, type: "compaction" },
    { id: "2", parentId: "1", type: "custom_message", message: { display: true, content: "note" } },
    { id: "3", parentId: "2", type: "message", role: "weird", message: { content: "raw" } },
  ]);
  expect(chat.map((e) => e.type)).toEqual(["compaction", "system", "assistant"]);
  expect(chat[1]!.text).toBe("note");
  expect(chat[2]!.text).toBe("raw");
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-history.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/sessions/history.ts`**

- `readState` 调 `get_state`，结果里的 `sessionFile` / `leafId` 保留 null。
- `readHistory` 调 `get_entries`（有 `since` 时带上），把返回数组交给 `selectBranch`，游标取 `leafId`；`get_entries` 返回已经是当前分支数组时（无 `parentId` 字段）直接按 id 顺序使用。
- `entriesToChat`：`message` 按 role 映射 user/assistant/toolResult→tool/bashExecution→tool/custom→system/未知→assistant 纯文本；`compaction` → `type:"compaction"`；`custom_message` 仅 `display: true` 时生成 system 行；系统提示不渲染。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-history.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/history.ts tests/session-history.test.ts
git commit -m "feat: reconstruct conversation from pi entry tree"
```

---

### Task 5: SessionManager 创建、恢复与持久化边界

**Files:**
- Create: `src/server/sessions/manager.ts`
- Test: `tests/session-manager.test.ts`

**Interfaces:**
- Consumes: `Config`、`Db`、repositories、`spawnPi`/`closePi`/`assertPiVersion`/`helperExtensionPath`、`readState`/`readHistory`、`SessionSnapshot` 类型。
- Produces:

```ts
export interface ManagerOptions {
  config: Config; db: Db; now: () => number;
  launcher?: PiLauncher;                 // 默认 { path: config.piPath, args: [] }
  onChange?: (sessionId: string) => void;
}
export interface SessionManager {
  create(input: { projectPath: string; title?: string }): Promise<SessionSummary>;
  open(sessionId: string): Promise<SessionSnapshot>;
  getSnapshot(sessionId: string): SessionSnapshot | null;
  prompt(sessionId: string, text: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  rename(sessionId: string, title: string): Promise<SessionSummary>;
  respondToExtension(sessionId: string, requestId: string, response: unknown): Promise<void>;
  refreshCommands(sessionId: string): Promise<CommandInfo[]>;
  exportHtml(sessionId: string): Promise<string>;       // 返回临时文件路径
  closeSession(sessionId: string): Promise<void>;
  listSummaries(): SessionSummary[];
  markInterruptedOnStartup(): void;
  shutdown(): Promise<void>;
}
export function createSessionManager(options: ManagerOptions): SessionManager;
```

- [ ] **Step 1: 写失败的测试**

`tests/session-manager.test.ts`，至少包含：

```ts
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject, listSessions } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

function context() {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-mgr-"));
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [], steps: [],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: "/srv/p", name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const config: any = { piPath: "pi", logDir: join(dir, "logs"), dbPath: join(dir, "m.db") };
  const manager = createSessionManager({
    config, db, now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: ["tests/fixtures/fake-pi.mjs", scenario] },
  });
  return { dir, db, manager };
}

it("空会话不落库，首次 prompt 被接受后才写元数据", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: "/srv/p" });
  expect(listSessions(ctx.db)).toEqual([]);
  await ctx.manager.prompt(session.id, "帮我改登录模块");
  expect(listSessions(ctx.db)).toHaveLength(1);
  expect(listSessions(ctx.db)[0]).toMatchObject({ title: "帮我改登录模块" });
  await ctx.manager.shutdown();
});

it("标题截断到 24 个字符", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: "/srv/p" });
  await ctx.manager.prompt(session.id, "一二三四五六七八九十".repeat(4));
  expect(Array.from(listSessions(ctx.db)[0]!.title)).toHaveLength(24);
  await ctx.manager.shutdown();
});

it("open 对未运行会话启动进程，重复 open 不新建进程", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: "/srv/p" });
  await ctx.manager.prompt(session.id, "hello");
  await ctx.manager.closeSession(session.id);
  const first = await ctx.manager.open(session.id);
  const second = await ctx.manager.open(session.id);
  expect(first.seq).toBeLessThanOrEqual(second.seq);
  expect(second.state.status).toBe("completed-read");
  await ctx.manager.shutdown();
});

it("create 使用 UUID，并按项目信任状态传 --approve/--no-approve", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: "/srv/p" });
  expect(session.id).toMatch(/^[0-9a-f-]{36}$/);
  await ctx.manager.shutdown();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-manager.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/server/sessions/manager.ts`**

- 内部 `Map<string, RpcSession>` 持有进程、RPC 客户端、`commandSeq`、事件归约状态、`commands` 缓存；一个会话只有一个实例。
- `create`：`randomUUID()` → 启动参数 `["--mode","rpc","--session-id",id,"-e",helperExtensionPath(), ...(title ? ["--name",title] : []), trustProject ? "--approve" : "--no-approve"]`（cwd 为项目目录）→ `assertPiVersion` → `readState` 取 `sessionFile`；只在内存中登记，不写库。
- `prompt`：发 `prompt { message: text }`；响应成功（含 `handled`）后，若库中无该 id 则 `insertSession`（标题为首个用户消息按 Unicode 码点截 24 字符，时间取 `now()`）；把用户消息和响应产生的 system 行写入归约视图；不自动重发。
- `open`：库中有行但未运行时按 `sessionFile` 启动 `["--mode","rpc","--session",file,"-e",helperExtensionPath()]`，再 `readHistory` 重建；已在运行直接返回快照。
- `getSnapshot` 返回深拷贝（`structuredClone`）或不可变新数组，避免调用方改动内部视图。
- `abort` 发 `abort` 后 `closePi`；`closeSession` 只关进程保留列表行；`shutdown` 关闭全部；`respondToExtension` 发 `extension_ui_response { id: requestId, response }` 并从队列移除对应项；`listSummaries` 从库读取。
- 状态与错误由 Task 6 的事件归约填充；本任务先让 `state.status` 为 `"completed-read"` 或按 `isUnread` 推导。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-manager.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/manager.ts tests/session-manager.test.ts
git commit -m "feat: add session manager with create, open and persistence rules"
```

---

### Task 6: 事件归约、流式草稿与扩展弹窗队列

**Files:**
- Create: `src/server/sessions/events.ts`
- Modify: `src/server/sessions/manager.ts`（接入事件与 16ms 批处理）
- Test: `tests/session-events.test.ts`

**Interfaces:**
- Consumes: `SessionSnapshot`、`ChatEntry`、`ExtensionRequest`、`mergeEntries`、`statusFromEvents`、`PiLine`。
- Produces:

```ts
export interface SessionViewState {
  entries: ChatEntry[]; draft: ChatEntry[]; pendingExtensions: ExtensionRequest[];
  commands: CommandInfo[]; sawAgentStart: boolean; sawAgentSettled: boolean;
  error: string | null; cursor: string | null;
}
export function createViewState(): SessionViewState;
export function reducePiLine(state: SessionViewState, line: PiLine): void;
export function flushDraft(state: SessionViewState): void;
```

- [ ] **Step 1: 写失败的测试**

`tests/session-events.test.ts`，至少包含：

```ts
import { expect, it } from "vitest";
import { createViewState, flushDraft, reducePiLine } from "../src/server/sessions/events.js";

it("handled 系统行不进入运行态，随后 agent_start 进入运行态", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "response", id: 1, result: { disposition: "handled" } });
  expect(state.sawAgentStart).toBe(false);
  expect(state.entries.some((e) => e.type === "system")).toBe(true);
  reducePiLine(state, { kind: "event", name: "agent_start", data: {} });
  expect(state.sawAgentStart).toBe(true);
});

it("按 contentIndex 合并 delta，end 事件用权威内容替换", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "message_start", data: { messageId: "m1" } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 0, delta: "你" } });
  reducePiLine(state, { kind: "event", name: "message_update", data: { messageId: "m1", contentIndex: 0, delta: "好" } });
  expect(state.draft[0]!.text).toBe("你好");
  reducePiLine(state, { kind: "event", name: "message_end", data: { message: { id: "m1", role: "assistant", content: "你好！" } } });
  flushDraft(state);
  expect(state.entries.find((e) => e.id === "m1")!.text).toBe("你好！");
  expect(state.draft).toEqual([]);
});

it("工具调用与结果按 toolCallId 配对", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "event", name: "tool_execution_start", data: { toolCallId: "t1", toolName: "bash" } });
  reducePiLine(state, { kind: "event", name: "tool_execution_end", data: { toolCallId: "t1", result: { output: "ok" } } });
  flushDraft(state);
  expect(state.entries.find((e) => e.toolCallId === "t1")).toMatchObject({ toolName: "bash" });
});

it("多个扩展弹窗按到达顺序排队，回答后移除对应项", () => {
  const state = createViewState();
  reducePiLine(state, { kind: "extension", request: { id: "r1", kind: "confirm", message: "A?" } });
  reducePiLine(state, { kind: "extension", request: { id: "r2", kind: "input", message: "B?" } });
  expect(state.pendingExtensions.map((r) => r.requestId)).toEqual(["r1", "r2"]);
  state.pendingExtensions = state.pendingExtensions.filter((r) => r.requestId !== "r1");
  expect(state.pendingExtensions.map((r) => r.requestId)).toEqual(["r2"]);
});

it("事件与增量重叠时按 id 去重", () => {
  const state = createViewState();
  const e: any = { id: "m1", type: "assistant", text: "A" };
  reducePiLine(state, { kind: "event", name: "entry_appended", data: { entry: e } });
  reducePiLine(state, { kind: "event", name: "entry_appended", data: { entry: e } });
  expect(state.entries.filter((x) => x.id === "m1")).toHaveLength(1);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-events.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现归约器**

- `reducePiLine` 处理：`agent_start`/`agent_settled` 改标志；`message_start`/`message_update`/`message_end`，`thinking_*`、`toolcall_*` 按 `contentIndex` 更新 draft，`*_end` 用权威内容替换并进入 entries；`tool_execution_start/update/end` 按 `toolCallId` 更新工具卡片；`entry_appended` 按 id 去重；`extension_ui_request` 追加到队尾；`extension_error`/`notify` 生成临时 system 行；`session_info_changed` 更新标题由 manager 处理；压缩生成 `compaction` 行；未知事件忽略。
- `flushDraft` 把当前 draft 整条替换为 entries 中不重复的新数组；`manager` 用 16ms `setInterval` 批量 flush，遇到 `*_end`/`message_end` 立即 flush，关闭会话时清定时器。
- `handled` 只在 response 的 `result.disposition === "handled"` 时追加系统行，且不改运行标志。

- [ ] **Step 4: 接入 SessionManager 并运行测试**

在 `manager.ts` 中：每个会话持有 `SessionViewState`；`onLine` 先 `reducePiLine`，再更新 `seq`、元数据与 `onChange`；仅 `prompt` 的命令响应送入 `reducePiLine`（其它命令响应不生成系统行）；`getSnapshot` 用 `statusFromEvents` 与 `isUnread` 计算 `state.status`。

Run: `npm test -- tests/session-events.test.ts tests/session-manager.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/events.ts src/server/sessions/manager.ts tests/session-events.test.ts
git commit -m "feat: reduce pi events into session snapshots"
```

---

### Task 7: 命令表与模型/思考级别查询

**Files:**
- Create: `src/server/sessions/commands.ts`
- Test: `tests/session-commands.test.ts`

**Interfaces:**
- Consumes: `RpcClient.send`；`CommandInfo` from `src/shared/session.js`。
- Produces:

```ts
export async function fetchCommands(client: RpcClient): Promise<CommandInfo[]>;
export async function fetchModels(client: RpcClient): Promise<Array<{ provider: string; modelId: string }>>;
export async function fetchThinkingLevels(client: RpcClient): Promise<string[]>;
export async function setModel(client: RpcClient, provider: string, modelId: string): Promise<void>;
export async function setThinkingLevel(client: RpcClient, level: string): Promise<void>;
export async function compact(client: RpcClient): Promise<void>;
export async function getSessionStats(client: RpcClient): Promise<Record<string, unknown>>;
```

- [ ] **Step 1: 写失败的测试**

`tests/session-commands.test.ts`，至少包含：

```ts
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { RpcClient } from "../src/server/rpc/client.js";
import { encodeJsonl } from "../src/server/rpc/jsonl.js";
import { fetchCommands } from "../src/server/sessions/commands.js";

it("去掉 sourceInfo.path 等绝对路径，只保留来源类型", async () => {
  const stdin = new PassThrough(); const stdout = new PassThrough();
  const client = new RpcClient({ stdin, stdout });
  stdin.on("data", (chunk) => {
    const req = JSON.parse(String(chunk));
    stdout.write(encodeJsonl({ id: req.id, result: { commands: [
      { name: "deploy", description: "发布", source: "prompt", sourceInfo: { path: "/home/me/.pi/prompts/deploy.md" } },
    ] } }));
  });
  const commands = await fetchCommands(client);
  expect(commands[0]).toMatchObject({ name: "deploy", source: "prompt", description: "发布" });
  expect(JSON.stringify(commands)).not.toContain("/home/me");
  expect(commands.some((c) => c.name === "m-pi:reload")).toBe(false);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-commands.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现命令查询**

`fetchCommands` 调 `get_commands`，把每个条目映射为 `CommandInfo`，丢弃 `sourceInfo.path` 等绝对路径，保留 `source`（`extension`/`prompt`/`skill`）并转义描述；过滤内部命令 `m-pi:reload`（只通过应用命令 `/reload` 暴露）；失败/超时时返回 `[]` 且不抛。其余函数分别调 `get_available_models`、`get_available_thinking_levels`、`set_model`、`set_thinking_level`、`compact`、`get_session_stats`，只做参数传递和结果映射。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-commands.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/sessions/commands.ts tests/session-commands.test.ts
git commit -m "feat: fetch and sanitize pi command metadata"
```

---

### Task 8: HTTP 创建、标题同步与导出

**Files:**
- Modify: `src/server/app.ts`、`src/server/routes/sessions.ts`、`src/server/routes/projects.ts`、`tests/helpers/app.ts`
- Test: `tests/session-routes.test.ts`、`tests/session-title-export.test.ts`

**Interfaces:**
- Consumes: `SessionManager`（Task 5–7）、`AppDeps`、`HttpError`、`validateDisplayName`。
- Produces: `AppDeps` 增加 `manager: SessionManager`；路由 `POST /api/sessions`、`GET /api/sessions/:id/export?format=html`；`PATCH /api/sessions/:id` 与 `DELETE /api/sessions/:id`、`DELETE /api/projects/*` 改为调用 manager。

- [ ] **Step 1: 修改测试辅助并写失败的测试**

`tests/helpers/app.ts`：`AppDeps` 增加 `manager`；`makeTestContext(options?: { scenario?: unknown })` 默认场景为 `{ version: "1.6.0", state: { sessionFile: <dir>/s.jsonl, leafId: null }, entries: [], steps: [] }`，传入 `scenario` 时覆盖；helper 创建 `createSessionManager({ config, db, now, launcher: { path: process.execPath, args: [fakePiScript, scenarioPath] } })`，返回值增加 `manager: SessionManager`，`close()` 中先 `await manager.shutdown()`。假场景写在 `dir/scenario.json`；`fakePiScript` 用 `fileURLToPath(new URL("fixtures/fake-pi.mjs", import.meta.url))` 解析为绝对路径。

`tests/session-title-export.test.ts`：

```ts
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { login, makeTestContext } from "./helpers/app.js";

const HOST = "localhost:8787";
const ORIGIN = `http://${HOST}`;
const seed = (ctx: ReturnType<typeof makeTestContext>): void => {
  insertProject(ctx.db, { path: "/srv/p", name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
};

it("创建会话不落库，prompt 后才出现；导出返回 HTML", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);
  const projectPath = "/srv/p";
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions",
    headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath },
  });
  expect(created.statusCode).toBe(201);
  const id = created.json().session.id;
  const listBefore = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(listBefore.json().sessions).toEqual([]);

  // 通过 manager 接受一条 prompt（WebSocket 在计划 03 接入）。
  const { manager } = ctx;
  await manager.prompt(id, "写测试");
  const listAfter = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(listAfter.json().sessions).toHaveLength(1);

  const exported = await ctx.app.inject({
    method: "GET", url: `/api/sessions/${id}/export?format=html`, headers: { cookie },
  });
  expect(exported.statusCode).toBe(200);
  expect(exported.headers["content-type"]).toContain("text/html");
  await ctx.close();
});

it("运行中改名会回写 pi 并清除 titleSyncPending；未运行时保留待同步", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions", headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath: "/srv/p" },
  });
  const id = created.json().session.id;
  await ctx.manager.prompt(id, "原题目");
  await ctx.app.inject({
    method: "PATCH", url: `/api/sessions/${id}`, headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { title: "新题目" },
  });
  const after = await ctx.app.inject({ method: "GET", url: "/api/sessions", headers: { cookie } });
  expect(after.json().sessions[0]).toMatchObject({ title: "新题目", titleSyncPending: false });
  await ctx.close();
});

it("移除运行中会话/项目前结束进程组", async () => {
  const ctx = makeTestContext();
  seed(ctx);
  const cookie = await login(ctx.app);
  const created = await ctx.app.inject({
    method: "POST", url: "/api/sessions", headers: { cookie, origin: ORIGIN, host: HOST },
    payload: { projectPath: "/srv/p" },
  });
  const id = created.json().session.id;
  await Promise.all([
    ctx.app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: { cookie, origin: ORIGIN, host: HOST } }),
    ctx.app.inject({ method: "DELETE", url: "/api/projects/%2Fsrv%2Fp", headers: { cookie, origin: ORIGIN, host: HOST } }),
  ]);
  expect(ctx.manager.getSnapshot(id)).toBeNull();
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-routes.test.ts tests/session-title-export.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 HTTP 层**

- `POST /api/sessions`：`projectPath` 必须是已存在项目的 canonical 路径，否则 `getProject` 返回 null → 404；`title` 可选且用 `validateDisplayName`；返回 201 `{ session: SessionSummary }`，此时仍未落库。
- `GET /api/sessions/:id/export?format=html`：`format` 非法 → 400 `invalid-body`；调 `manager.exportHtml(id)` 得到临时文件，读取内容返回 `text/html`，响应头 `Content-Disposition: attachment; filename="<id>.html"`，发送后删除临时文件；会话不存在 → 404。
- `PATCH /api/sessions/:id`：改为 `await manager.rename(id, title)`；运行中发 `set_session_name` 成功后 `titleSyncPending = false`；未运行时保留 `true`。
- `DELETE /api/sessions/:id`、`DELETE /api/projects/*`：删除元数据前 `await manager.closeSession(id)`（或对该项目所有会话），再删除；无论进程是否存在都返回原状态码。
- `AppDeps.manager` 改为必填；所有现有路由与测试辅助同步传入。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/session-routes.test.ts tests/session-title-export.test.ts tests/app-auth.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/app.ts src/server/routes/sessions.ts src/server/routes/projects.ts tests/helpers/app.ts tests/session-title-export.test.ts
git commit -m "feat: add session creation, rename sync and export routes"
```

---

### Task 9: 服务重启、中断标记与进程退出

**Files:**
- Modify: `src/server/start.ts`、`src/server/index.ts`
- Test: `tests/startup-interrupted.test.ts`

**Interfaces:**
- Consumes: `createSessionManager`、`startServer`、`markInterruptedOnStartup`。
- Produces: `startServer` 在 `buildApp` 前创建 manager 并调用 `markInterruptedOnStartup()`；`RunningServer.close()` 先 `manager.shutdown()` 再关 app/db。

- [ ] **Step 1: 写失败的测试**

`tests/startup-interrupted.test.ts`：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { insertSession } from "../src/server/repositories/sessions.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

it("重启时运行中的会话变为已完成未读，并记录中断", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-int-"));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: "/srv/p", name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  insertSession(db, {
    id: "s1", sessionFile: join(dir, "s.jsonl"), projectPath: "/srv/p", title: "t",
    createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", running: true,
  });
  const manager = createSessionManager({ config: { piPath: "pi", logDir: join(dir, "logs") } as any, db, now: () => Date.now() });
  manager.markInterruptedOnStartup();
  const list = manager.listSummaries();
  expect(list[0]).toMatchObject({ running: false, lastError: "上次运行被中断" });
  expect(list[0]!.lastCompletedAt).not.toBeNull();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/startup-interrupted.test.ts`
Expected: FAIL（`listSummaries` 尚不存在）。

- [ ] **Step 3: 实现重启处理**

- `SessionManager` 实现 Task 5 接口中已声明的 `listSummaries(): SessionSummary[]`（从库读取，供管理器内部与测试使用）。
- `markInterruptedOnStartup`：对所有 `running = 1` 的行执行 `updateSession({ running: false, lastCompletedAt: nowIso, lastError: "上次运行被中断" })`；不重发 prompt，不写会话文件。
- `start.ts`：创建 manager → `markInterruptedOnStartup()` → `buildApp({..., manager})`；`close()` 先 `manager.shutdown()`；失败路径也关闭 manager。
- `index.ts`：SIGINT/SIGTERM 继续走 `server.close()`，由 start.ts 负责进程组清理。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test -- tests/startup-interrupted.test.ts tests/startup.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/start.ts src/server/index.ts src/server/sessions/manager.ts tests/startup-interrupted.test.ts
git commit -m "feat: mark interrupted sessions on startup and shut down cleanly"
```

---

### Task 10: 假 pi 端到端验收与 spec 决策回写

**Files:**
- Test: `tests/session-e2e.test.ts`
- Modify: `docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`（第 7 节）

**Interfaces:**
- Consumes: 全部前序任务。
- Produces: 一份覆盖 spec 4.8 生命周期的集成测试；spec 第 7 节记录本计划的决定。

- [ ] **Step 1: 写端到端测试**

`tests/session-e2e.test.ts`，至少包含：

```ts
import { expect, it } from "vitest";
import { insertProject } from "../src/server/repositories/projects.js";
import { makeTestContext } from "./helpers/app.js";

const runningScenario = {
  version: "1.6.0", state: { sessionFile: "/tmp/e2e.jsonl", leafId: null }, entries: [],
  steps: [{
    match: "prompt", response: { disposition: "accepted" },
    events: [
      { type: "agent_start" },
      { type: "message_start", messageId: "m1" },
      { type: "message_update", messageId: "m1", contentIndex: 0, delta: "running" },
    ],
  }],
};

function seedProjects(ctx: ReturnType<typeof makeTestContext>): void {
  for (const path of ["/srv/a", "/srv/b"]) {
    insertProject(ctx.db, { path, name: path, trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  }
}

it("两个项目各两个会话可同时存在，切换不中断", async () => {
  const ctx = makeTestContext({ scenario: runningScenario });
  seedProjects(ctx);
  const ids: string[] = [];
  for (const path of ["/srv/a", "/srv/a", "/srv/b", "/srv/b"]) {
    const session = await ctx.manager.create({ projectPath: path });
    ids.push(session.id);
  }
  await Promise.all(ids.map((id) => ctx.manager.prompt(id, "任务")));

  const snapshots = ids.map((id) => ctx.manager.getSnapshot(id)!);
  expect(new Set(snapshots.map((s) => s.sessionId)).size).toBe(4);
  expect(snapshots.filter((s) => s.state.status === "running")).toHaveLength(4);
  expect(snapshots[0]!.draft[0]!.text).toBe("running");
  expect(snapshots[1]!.draft[0]!.text).toBe("running");
  await ctx.close();
});

it("浏览器断线不影响会话：重新 open 得到最新快照", async () => {
  const ctx = makeTestContext({ scenario: runningScenario });
  seedProjects(ctx);
  const session = await ctx.manager.create({ projectPath: "/srv/a" });
  await ctx.manager.prompt(session.id, "继续");
  const reopened = await ctx.manager.open(session.id);
  expect(reopened.draft[0]!.text).toBe("running");
  expect(reopened.state.status).toBe("running");
  await ctx.close();
});

it("进程崩溃后会话变为未读并记录错误，reopen 可恢复", async () => {
  const ctx = makeTestContext({
    scenario: {
      ...runningScenario,
      exitAfterEvents: true,
      steps: [{ match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] }],
    },
  });
  seedProjects(ctx);
  const session = await ctx.manager.create({ projectPath: "/srv/a" });
  await ctx.manager.prompt(session.id, "会崩");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const snapshot = ctx.manager.getSnapshot(session.id)!;
  expect(snapshot.state.status).toBe("completed-unread");
  expect(snapshot.state.error).not.toBeNull();
  await expect(ctx.manager.open(session.id)).resolves.toMatchObject({ sessionId: session.id });
  await ctx.close();
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npm test -- tests/session-e2e.test.ts`
Expected: FAIL。

- [ ] **Step 3: 补齐缺失的连接逻辑**

按失败输出修复 Task 5–9 的集成缺口；不得通过修改测试断言来绕过。

- [ ] **Step 4: 运行测试，确认通过**

Run: `npm test`
Expected: 全量 PASS，输出无警告。

- [ ] **Step 5: 回写 spec 第 7 节**

把本计划「已定下的决定」逐条写入 spec 第 7 节：自实现 RPC 客户端及原因、helper 归属、版本检查策略、空闲进程不回收、状态英文名；保持 goals 不变。

- [ ] **Step 6: 提交**

```bash
git add docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md tests/session-e2e.test.ts
git commit -m "test: cover session lifecycle end to end and record decisions"
```

---

## 完成后状态

- `npm test` 覆盖：严格 JSONL 分帧、命令关联与超时、进程组清理、历史分支回溯、事件归约与去重、handled 状态、弹窗队列、创建/恢复/标题/导出/重启标记、假 pi 端到端。
- 服务能通过 HTTP 创建会话、发 prompt（经 manager）、看到归约快照；切换/关闭浏览器不影响进程；重启后标记中断且对话仍可从 pi 文件恢复。
- 仍没有 WebSocket、前端、helper 的真实 pi 冒烟与 systemd；这些由计划 03–05 交付。
