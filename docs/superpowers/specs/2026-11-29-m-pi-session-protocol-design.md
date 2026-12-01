# m-pi 会话协议改造设计（V2）

- 日期：2026-11-29
- 状态：已实现（2026-11-29）
- 范围：会话实时同步协议、服务端归约与出站队列、客户端会话视图与渲染调度
- 前置阅读：[goals](2026-11-22-m-pi-goals.md)、[V1 spec](2026-11-22-m-pi-v1-spec.md)、[provider-settings design](2026-11-29-m-pi-provider-settings-design.md)
- 关联能力版图：goals 7.2（V2）中的会话体验项；本文只做协议与渲染机制，不新增内核能力

---

## 1. 摘要

V1 的会话同步是「每次变化推一整份 `SessionSnapshot`」。在真实使用中，这条路径把一次细粒度的流式 token 放大成了 O(整段历史) 的服务端序列化和 O(整段历史) 的客户端解析：

- 服务端每个 pi 事件都对全部 entries 做两次 `JSON.stringify`（`viewFingerprint`），再 `structuredClone` 整份快照，再序列化整帧发送；
- 浏览器每秒收到约 56 帧、每帧约 658KB（≈ 36MB/s），每帧都 `JSON.parse` 并整体替换状态、重渲染可见条目；
- 出站没有背压、没有合并、没有跳帧。客户端消费不过来时，`ws` 服务端把整份快照不断写进发送队列；切换会话的 snapshot 排在队列后面。实测：把下行限到 25Mbps、大会话流式 3 秒后切会话，等待 **24.2 秒**，期间积压 627 帧、67MB。链路更慢或流更久就是用户看到的 50 秒。

本文把协议改成 **「Snapshot 一次 + Patch 流」**：

- Snapshot 只在建立订阅、重连、重同步时发送一次；
- 之后每个会话只发带 `revision` 的增量补丁：消息条目按 id upsert/就地追加、状态/命令/扩展按字段替换；
- 正在生成的 assistant 消息**就是 entries 里一条 `pending: true` 的普通条目**，不再有独立的 draft 数组，从根上消除「工具卡跑到正文前面」的排序问题；
- 服务端用 `revision` 取代全历史 stringify，热路径不再做 O(历史) 工作；
- 出站队列设高/低水位，超水位只保留每个会话的最新状态并暂停发送；
- 客户端按会话保存视图，最多 5 个「热会话」持续接收补丁，切换会话先画缓存、再校正。

目标是把「边流式边切会话」从 24 秒降到 1 秒以内，把服务端每 token 的成本从约 9ms 降到与历史长度无关，并让流式正文的发送量从 36MB/s 降到 KB/s 量级。

---

## 2. 背景与实测

### 2.1 实测（本机 loopback，临时服务 + 真 Chromium，2026-11-29）

| 项目 | 数值 |
|---|---|
| 5.17MB 会话（356 条 ChatEntry） | pi 冷启动→`get_state` 0.32s；`get_entries` 0.29s；全部 0.61s |
| 首帧 snapshot | 658–673KB |
| 服务端→客户端收全 snapshot（冷） | 778ms |
| 浏览器点击会话→画面出现（冷） | 851ms |
| 已打开会话再切回（热） | 96ms（浏览器）/ 60ms（WS） |
| 流式时服务端出帧 | 56 帧/s，约 36MB/s，平均每帧 658KB |
| 同期限速浏览器消费 | 约 11.5 帧/s（2 秒 23 帧、6.6MB） |
| 25Mbps 下行 + 流式 3 秒后切会话 | **24.2 秒**；等待期间收下 627 帧 / 67MB |
| 生产服务累计 CPU | 3.3 小时里 66 分钟（约 31% 平均） |
| 常驻 pi 进程 | 9 个，约 1.2GB RSS |
| 服务 cgroup 内存峰值 | 3.6GB |

结论：

1. **pi 不是瓶颈。** 5MB 会话冷开只要 0.6 秒。
2. **首帧 snapshot 不是瓶颈。** 0.85 秒端到端，离 50 秒很远。
3. **瓶颈是「全量快照 × 高频流式」+ 无背压。** 服务端产 56 帧/s、客户端吃 11 帧/s 时，差出来的帧全部进发送队列；切会话的 snapshot 只能排在后面。
4. 大会话的原始 5.17MB 主要来自工具结果里的 base64 图片（每条约 210KB）；转成 ChatEntry 后为 614KB。图片目前被 `entriesToChat` 丢弃，不属于本文范围，但协议不能排除它。

### 2.2 为什么 V1 没考虑

- V1 spec 选择「首帧完整 snapshot + 带 seq 的 event」，且 event 里带完整视图。好处是每帧自包含、重连和状态收敛极简单；代价是每帧 O(整个对话)。这是 V1 用简单性换正确性的合理取舍。
- 同一份 spec 把流式批处理定在「约 60fps 一批」，但批处理降低的是发送频率，不降低每帧字节数；60fps 的全量快照仍然是 36MB/s。
- 验收是功能性的（14 条），没有非功能预算：帧大小、p95 切换、每会话内存、大会话流式负载。虚拟滚动解决的是「渲染条数」，没有解决「传输字节」。
- 5MB 大会话是真实使用（工具结果带截图）后才出现的；在那之前没有负载场景能暴露它。

这是本文要补的：协议级改造 + 可度量的性能预算 + 负载验收。

---

## 3. 目标、非目标、反目标

### 3.1 目标

1. 会话切换：本机 p95 < 200ms；25Mbps 限速下、大会话流式中切换 p95 < 1s（现状 24.2s）。
2. 服务端每 token 成本与历史长度无关；5MB 会话 100 delta/s 流式时，单核 CPU 占用 < 20%（现状约 90%+）。
3. 出站积压有界：每连接待发队列不超过高水位（默认 1MiB）；不再出现几十 MB 的排队。
4. 客户端按会话缓存 + 最多 5 个热会话持续更新；切回热会话先画缓存，无白屏。
5. 流式正文以增量形式发送；文本 op 帧 p95 < 2KB。
6. 会话正文正确性不退化：用户消息在回复之前、工具卡命令在完成后仍可见、重连后收敛、中止时半截正文不丢。
7. 协议内建版本号与重同步路径，失败可恢复且不丢文字。

### 3.2 非目标

- 不改 pi 内核、模型接入、工具系统、扩展、会话文件格式。
- 不做多用户、多客户端同时订阅同一会话（V1 仍是单连接）。
- 不做运行中排队、steer、follow-up（V2 其它项）。
- 不做历史分页/懒加载（本文给出触发条件，留给后续）。
- 不做 CBOR/二进制编码、permessage-deflate（先测再决定；默认关闭）。
- 不改认证、Origin 校验、单连接接管语义。
- 不在本文实现图片输入/展示；协议不排除它。

### 3.3 反目标

以下即使「看起来能用」也算失败：

- 为了降低帧数而丢文字、丢条目、让客户端与服务端静默分叉。
- 切换会话仍然出现秒级白屏或长等待。
- 出站队列无界增长，或把积压转移到浏览器内存。
- 服务端在热路径重新引入 O(历史) 的 stringify/clone。
- 用轮询或重连来掩盖协议问题。

---

## 4. 约束（不可退让）

来自 goals 第 5 节与本仓库不变量：

1. **pi 是内核。** 本文只改 Web 层协议与归约/渲染，不重写会话逻辑。
2. **会话是一等对象。** 后台会话继续运行；切换、关闭浏览器不中断。
3. **对话正文的唯一事实是 pi 的 JSONL。** 应用只缓存视图，不复制为持久数据；客户端缓存只在内存。
4. **活动会话只由 RPC 子进程拥有。** 同一会话文件不双写。
5. **单连接。** 仍只接受一个活动 WebSocket；新连接接管旧连接。
6. **快照/补丁只是同一权威视图的两种传输形式。** 服务端 `SessionView` 仍是唯一权威；客户端视图可由 snapshot + patch 完全重建。
7. **协议失败必须可恢复。** 任何 gap、版本不符、缓存失效都能收敛到 snapshot，不静默缺失。

---

## 5. 方案选择

### 5.1 三种候选

**A. 分层快照（最小改动）**：首帧 snapshot 不变；后续每帧只发正在生成的条目和 state，历史 entries 在结构变化时整份重发。

- 优点：改动小，重连逻辑不变。
- 缺点：每个 `message_end`、每次工具开始/结束仍重发整份历史；长会话一个回合内多次 600KB。没有解决根因。

**B. 补丁事件（采用）**：首帧 snapshot；之后只发带 `revision` 的补丁帧，op 粒度到「一条 entry」「一段追加文本」「一个 state 字段」。

- 优点：帧大小 O(变化量)；服务端不再 stringify 全历史；客户端只改变化的那一条；重连仍用 snapshot。
- 缺点：客户端要维护 per-session 视图、处理顺序/幂等/gap；协议测试面变大。

**C. 事件溯源**：把 pi 原始事件直接转给前端，前端跑同一套 reducer。

- 优点：服务端最省。
- 缺点：把 pi 的事件契约泄漏到浏览器；回放、重连、版本兼容都更复杂；服务端仍需为未订阅会话维护状态。不采用。

### 5.2 已确认的细化决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 流式正文 | **一直增量**（`entry.append` + offset），不按大小切 | 帧最小；只保留一套逻辑；WebSocket 有序可靠，重连由 snapshot 恢复；offset 不符时 `entry.sync` 整条重发 |
| 流式条目位置 | **放在 entries 里，`pending: true`，不再有独立 draft 数组** | 与历史重建顺序一致：assistant 正文在工具卡之前；虚拟列表 key 稳定；消除交错 |
| 背压 | **高/低水位 + 合并 + 失效通知** | 把积压限制在 1MiB，而不是 67MB；这是 50 秒的直接解 |
| 切会话 | **热会话持续更新，最多 5 个** | 补丁很小，后台更新便宜；切回无白屏、无旧半秒；重连后按需重同步 |
| 兼容 | 前后端同版本，协议带 `protocolVersion` | 单用户自托管，不做旧客户端兼容 |

---

## 6. 术语与状态模型

- **SessionView**：服务端每个会话的唯一权威状态：`entries`、`state`、`commands`、`pendingExtensions`、`revision`。
- **Pending entry**：正在生成的 assistant 消息，是 `entries` 里 `pending: true` 的一条；`message_end` 时原地转正（`pending: false`）。
- **revision**：每个会话的**状态版本**，单调递增。权威视图每变化一次就递增；与「发送次数」无关。客户端按它判断视图是否连续。它取代 `viewFingerprint`。
- **Snapshot**：某个 revision 的完整物化。仅在 subscribe（无法用补丁续接时）、reconnect、resync 时发送。
- **Patch**：一组在单帧内**原子应用**的 op，携带 `baseRevision → revision`。一帧只对应一个会话，且一帧只承载一个 revision（不拆分）。
- **Op**：最小变更单元；见 7.2。
- **Hot set（热会话）**：客户端要求持续接收补丁的会话集合，最多 5 个，包含可见会话；按最近查看时间 LRU 淘汰，运行中的会话优先保留。
- **Invalidate（失效通知）**：服务端明确告诉客户端「这个会话的补丁链断了/视图没了」，客户端必须重同步，避免静默分叉。
- **Resync**：客户端重新获取某个会话的完整 snapshot（不改可见性）。
- **Watermark（水位）**：出站队列的高/低阈值。高于高水位暂停发送，低于低水位恢复。
- **Coalescing（合并）**：同一会话在排队期间把多个 op 合成一个等价 op。

状态分层：

| 层 | 内容 | 变更频率 | 传输方式 |
|---|---|---|---|
| entries | 已完成消息、工具卡、系统行、压缩分隔，以及 `pending: true` 的正在生成消息 | 每条消息/每次工具生命周期/每个 token | `entry.begin` / `entry.append` / `entry.finalize` / `entry.upsert` / `entry.remove` |
| state | status/title/error/needsAction/时间戳 | 低频 | `state.patch` |
| capabilities | 合并后的命令表 | 低频 | `commands.replace` |
| interaction | 扩展弹窗队列 | 低频 | `extensions.replace` |

---

## 7. 协议设计

### 7.1 版本与握手

- `PROTOCOL_VERSION = 2`，放在 `src/shared/ws.ts`。
- 客户端连接后第一帧发 `hello`。
- 服务端校验：版本不符回 `error { code: "protocol-mismatch" }` 并保持连接只发错误；前端提示「版本不一致，请刷新页面」。
- 版本一致后服务端回 `hello`，再按需发送 `sessionsChanged`。
- 单连接、接管语义不变。

### 7.2 服务端→客户端消息

```ts
export type ProtocolVersion = 2;

export type PatchOp =
  | { op: "entry.begin"; entry: ChatEntry }                    // 新增 pending entry（text/thinking 为空）
  | { op: "entry.append"; id: string; field: "text" | "thinking"; offset: number; text: string }
  | { op: "entry.replace"; entry: ChatEntry }                  // 整条替换（同步恢复/合并溢出）
  | { op: "entry.finalize"; entry: ChatEntry }                 // pending → 正式条目，保持原位置
  | { op: "entry.upsert"; entry: ChatEntry }                   // 非流式条目：用户/工具/系统/压缩
  | { op: "entry.remove"; id: string }
  | { op: "state.patch"; state: Partial<SessionState> }
  | { op: "commands.replace"; commands: CommandInfo[] }
  | { op: "extensions.replace"; pendingExtensions: ExtensionRequest[] };

export type ServerMessage =
  | { type: "hello"; protocolVersion: ProtocolVersion }
  | { type: "snapshot"; protocolVersion: ProtocolVersion } & SessionSnapshot
  | { type: "patch"; protocolVersion: ProtocolVersion; sessionId: string;
      baseRevision: number; revision: number; ops: PatchOp[] }
  | { type: "subscribed"; sessionId: string; revision: number } // 客户端已知 revision 与服务端一致，无需发正文
  | { type: "session.invalidate"; sessionId: string;
      reason: "queue-overflow" | "view-rebuilt" | "no-view" | "process-closed" }
  | { type: "sessionUpdate"; ... }   // 保留：侧栏状态/未读/通知
  | { type: "commandResult"; ... }   // 保留
  | { type: "error"; ... }           // 保留，新增 protocol-mismatch
  | { type: "sessionsChanged" };     // 保留
```

`SessionSnapshot` 调整为：

```ts
interface SessionSnapshot {
  sessionId: string;
  revision: number;
  state: SessionState;
  entries: ChatEntry[];          // 包含 pending: true 的正在生成消息
  commands: CommandInfo[];       // 服务端合并后的表（应用 + pi）
  pendingExtensions: ExtensionRequest[];
}
```

`ChatEntry` 增加两个可选字段：

```ts
interface ChatEntry {
  ...;
  pending?: boolean;      // 正在生成，UI 可显示光标/动画
  interrupted?: boolean;  // 中止或进程退出时保留的半截消息
}
```

说明：

- 删除旧 `event` 帧、`draft` 数组与 `seq`；`revision` 取代 `seq`。
- 删除 `commandsUpdate` / `extensionUpdate` 独立帧；由 patch 的 `commands.replace` / `extensions.replace` 承载。
- `sessionUpdate` 仍对**所有**会话发送（未订阅也要更新侧栏），但做 100ms 级合并。
- 文本偏移以 UTF-16 code unit 计（两端都是 JS；若未来引入非 JS 实现，需明确换算）。

### 7.3 客户端→服务端消息

```ts
export type ClientMessage =
  | { type: "hello"; protocolVersion: ProtocolVersion }
  | { type: "subscribe"; sessionId: string; knownRevision?: number }
  | { type: "unsubscribe" }
  | { type: "watch"; sessions: Array<{ sessionId: string; revision?: number }> }
  | { type: "resync"; sessionId: string }
  | { type: "entry.sync"; sessionId: string; id: string }
  | { type: "prompt"; sessionId: string; text: string; clientMessageId?: string }
  | { type: "abort"; sessionId: string }
  | { type: "runCommand"; ... }          // 不变
  | { type: "refreshCommands"; ... }     // 不变
  | { type: "closeSession"; ... }        // 不变
  | { type: "setModel"; ... }            // 不变
  | { type: "setThinkingLevel"; ... }    // 不变
  | { type: "extensionResponse"; ... }   // 不变
  | { type: "reconnectSession"; ... };   // 不变
```

语义：

- `subscribe`：设置可见会话。可见会话自动进入热集合。若 `knownRevision` 等于服务端当前 revision 且该会话在热集合中，回 `subscribed`（不传正文）；否则回 `snapshot`。
- `watch`：**替换**后台热集合（不含可见会话也可，服务端按并集处理）。每个会话带客户端已知 revision：相等则继续补丁；不等、缺失或服务端没有该会话的视图，则回 `session.invalidate`（`no-view` / `view-rebuilt`），由客户端在需要时 `resync`。**`watch` 不会为了热会话去 spawn pi 或重读 5MB 历史。**
- `unsubscribe`：清可见会话；热集合保留，patch 继续。
- `resync`：为指定会话重新发 snapshot，不改变可见性；用于热会话失效后的恢复。普通 `resync` 表明客户端的本地视图不可信，背压时须保留待发快照与补丁栅栏，即使后续 `watch` 携带相同 revision。
- `entry.sync`：客户端发现 `entry.append` 的 offset 不匹配时请求该条 pending entry 的完整内容；服务端回一帧只含 `entry.replace` 的 patch。
- `prompt` 新增可选 `clientMessageId`，用于用户消息的稳定 id 与重试去重（V1 不自动重发，但 id 本身有用）。

### 7.4 revision、顺序与幂等

- **revision 是每个会话的状态版本**：服务端权威视图每变化一次（一次归约批次或一次 `updateState`）就递增；它不依赖是否有订阅者、也不按发送次数计。
- 服务端为每个连接记录 `lastSentRevision[sessionId]`；组帧时 `baseRevision = lastSentRevision`，`revision = 会话当前 revision`。如果中间合并了多个版本，op 是这些版本的净变化，客户端从 base 一步跳到 revision。
- **一帧只承载一个 revision，绝不把一个 revision 拆成多帧。** 如果单条 entry 让帧超过软上限，允许该帧单独超大发送（见 8.3/12），不拆 revision。
- 客户端只应用 `local.revision === frame.baseRevision` 的帧；否则把该会话标记 stale、丢弃该帧、发 `resync`（可见会话也可直接 `subscribe`）。
- WebSocket 有序可靠，正常不会有 gap；该检查用于防御 bug、服务端重启、协议升级、队列溢出。
- 幂等规则：
  - `entry.upsert` / `entry.finalize` / `entry.replace` 按 `entry.id` 替换/插入；重复应用结果不变。
  - `entry.remove` 幂等。
  - `state.patch`、`commands.replace`、`extensions.replace` 幂等。
  - `entry.append` **不幂等**；靠 offset 校验 + `entry.sync` 恢复。
  - `entry.begin` 若 id 已存在则视为 replace（防御重复）。
- patch 内的 op 按数组顺序原子应用；一帧只能对应一个会话。

### 7.5 流式条目语义

- 新 assistant 消息：服务端在 `message_start` 时把一条 `pending: true` 的 entry **插入 entries 末尾**，发 `entry.begin`。它此刻就在正确的位置：之后的工具条目都排在它后面，与历史重建顺序一致。
- 文本/思考增量：`entry.append { id, field, offset, text }`；服务端保证 offset 等于该字段当前长度。
- 客户端应用：
  - 若 `entry[field].length === offset`：追加，更新长度。
  - 否则：不追加，记录该 entry 需要 `entry.sync`，发 `entry.sync`；恢复前继续显示旧内容。
- 消息结束：服务端用 `entry.finalize` 发送权威全文，客户端**原地替换**（id 不变、数组位置不变），`pending` 清除。虚拟列表不会重挂。
- 服务端在以下情况用 `entry.replace { entry }`：`entry.sync` 响应、合并溢出、恢复路径。
- thinking 与 text 各自独立 offset；`field` 区分。
- 工具调用的参数不流式渲染；在 `toolcall_end` 一次性 `entry.upsert`。
- 中止/进程退出时若有 pending entry：用 `entry.finalize` 保留半截正文并置 `interrupted: true`，不静默丢弃；进程异常退出另加 system 条目说明。

### 7.6 Snapshot / Patch / Invalidate 触发条件

发送 snapshot 的时机：

1. `open` 会话时（首次订阅）。
2. 客户端 `subscribe` 且 `knownRevision` 与服务端不一致（或未知）。
3. `resync`。
4. 重连后（客户端不带/带旧 revision，服务端判断不一致）。
5. 出站队列溢出、服务端决定放弃补丁改发快照。
6. 服务端重建视图（进程被 LRU 关闭后重开、历史重读）后 revision 递增。

发送 `session.invalidate` 的时机：

1. `watch` 的会话服务端没有视图（服务端重启后未重开、已关闭）。
2. 出站队列超过 `SESSION_QUEUE_CAP`，服务端放弃补丁。
3. 进程被 LRU 关闭、视图被丢弃。
4. 服务端重建视图导致 revision 跳变，且该会话不是当前可见订阅。

收到 `invalidate` 的客户端：

- 可见会话：标记 stale，立即 `resync`（或 `subscribe`），继续显示旧内容直到 snapshot 到达。
- 热会话：标记 stale，暂停应用该会话的补丁；等下次切过去时 `subscribe`，或空闲时 `resync`（由客户端择机，避免拥塞时再拉大快照）。
- 服务端在失效后**停止向该会话发补丁**，直到收到 `resync`/`subscribe` 并发出新 snapshot。

其余时间只发 patch。

### 7.7 用户消息

现状问题：`manager.prompt` 在 `await proc.client.send("prompt")` **之后**才把用户消息插入 entries，若 pi 的 assistant 事件先到，用户消息会插到回复后面（「交错」的直接原因）；同时 `events.ts` 对 `role: "user"` 的 `message_start/end` 直接 return。

新协议：

1. 收到 `prompt` 后，**在发送给 pi 之前**生成稳定 id（`user-<clientMessageId>` 或 `user-<uuid>`），`entry.upsert` 并立即发 patch。
2. 再向 pi 发送 prompt；失败时保留用户消息，追加一条 system 错误 entry（不静默删除）。
3. pi 的 user `message_start/end` 不再生成 entry（避免重复）；重开会话时以历史里的真实 entry 为准（视图重建，无重复）。
4. `clientMessageId` 由客户端生成并在重试时复用；服务端按 id upsert，天然去重。

### 7.8 工具条目

现状问题：`tool_execution_end` 用 `data.result` 整体覆盖 `details`，把 `tool_execution_start`/`toolcall_end` 里的 `arguments` 冲掉；pi 的 bash 结果本身不含 command，所以工具一结束后命令消失。

新归约：

- `tool_execution_start` / `toolcall_end`：把 `args`/`arguments` 写入 `entry.details.arguments`。
- `tool_execution_end`：**合并**而非覆盖：
  - `details = { ...旧details, result: { content, details }, durationMs, isError }`；
  - 从 `result.content` 的文本块提取输出到可用于展示的字段（保留原结构）。
- `ToolCard` 的取值顺序保持兼容：先读 `arguments` 再读 `result`；命令、输出、退出码、耗时都能在完成后显示。
- 这个修复随协议改造一起做，并加真实 pi 事件形状的回归测试。

### 7.9 状态与命令的所有权（审查后补充）

**state 归 `SessionView` 所有。** 今天 `snapshot()` 从 DB 行 + view 标志临时拼出 state；V2 把 `state` 变成 view 的一段，所有变更都走同一个 `updateState(session, patch)`：

- `agent_start` / `agent_settled` / `handleExit` / 标题同步 / 错误变化：`updateState` 同时写 DB 与 view，并发 `state.patch`。
- `POST /api/sessions/:id/read` 改为调用 `manager.markRead(sessionId)`，由它写 DB、更新 `state.lastReadAt` 并发 patch；路由不再直接写库。
- `respondToExtension` / 扩展弹窗队列变化：更新 view 的 `pendingExtensions` 并发 `extensions.replace`。
- `sessionUpdate` 帧也由同一份 `state` 派生，避免侧栏与正文两份状态。

**命令表由服务端合并。** `commands` 不是 pi 的原始事实：hub 现在用 `mergeCommands(piCommands, { status, canReload })` 把应用命令、pi 命令和禁用状态合并。V2 保持服务端合并，但把合并结果存进会话的 `commands` 字段，并且只在输入变化时重算：

- 输入：pi 命令表、会话 status、`canReload`。
- 变化时重算并 `commands.replace`；客户端不做合并。
- `canReload` 只作为服务端内部字段参与重算，不新增到线上的 `SessionState`。

### 7.10 失效通知与重同步（审查后补充）

`session.invalidate` 是显式的「补丁链断了」信号，服务于三个目标：

1. **不静默分叉**：队列溢出清空 pending 时，客户端必须知道；不能拿旧 revision 继续应用新补丁。
2. **不强迫 spawn**：`watch` 遇到服务端没有视图的会话时只回 `invalidate`，不为了后台热会话去启动 pi、重读历史。
3. **可择机恢复**：热会话失效后，客户端可以在切过去时再 `subscribe`，避免拥塞时拉大快照。

服务端为每个会话维护 `needsSnapshot` 标志：失效后到重发 snapshot 前，不发送补丁。

---

## 8. 背压与合并（本设计的核心）

### 8.1 常量（初始值，可调）

| 名称 | 默认 | 含义 |
|---|---|---|
| `HIGH_WATERMARK` | 1 MiB | 出站 `bufferedAmount` 高于此值暂停发送 |
| `LOW_WATERMARK` | 256 KiB | 低于此值恢复发送 |
| `MAX_FRAME_BYTES` | 256 KiB | 单帧软上限；单条超大 entry 可单独超过 |
| `MAX_ENTRY_BYTES` | 2 MiB | 单条 entry 硬上限；超过则截断展示文本并标记 `truncated` |
| `SESSION_QUEUE_CAP` | 4 MiB | 单会话待发数据上限；超过则失效并等待重同步 |
| `MAX_HOT` | 5 | 客户端热会话上限（服务端也校验，防滥用） |

### 8.2 出站模型

每个连接维护：

- `bufferedBytes`：以 `ws.bufferedAmount` 为准，辅以自己累计的待发帧字节。
- `pending: Map<sessionId, PendingOps>`：尚未组帧的 op。
- `lastSentRevision: Map<sessionId, number>`：该连接对该会话最后发出的 revision。
- `order: sessionId[]`：待发会话的优先级顺序（可见在前，热会话按 LRU）。

`PendingOps` 内部按 op 类型合并：

| op | 合并策略 |
|---|---|
| `state.patch` | 字段级合并，取最新 |
| `entry.append` | 同一 `(id, field)` 的文本拼接；记录起始 offset，发送时 offset 仍取服务端的权威起点 |
| `entry.replace` | 覆盖同 id 的待发 append |
| `entry.begin` / `entry.finalize` / `entry.remove` | 与同 id 的其他 entry op 按最终状态折叠 |
| `entry.upsert` | 按 id 取最新；被 remove 的 id 只保留 remove |
| `commands.replace` / `extensions.replace` | 取最新 |

### 8.3 发送循环

1. 归约或定时器把 op 放进 `pending`，标记会话 dirty。
2. 每 16ms（沿用现有 flusher）或 `ws.send` 回调（drain）触发 flush。
3. flush 时：
   - 若 `bufferedBytes >= HIGH_WATERMARK`：不组帧、不发送，仅继续合并 `pending`；返回。
   - 否则按 `order` 依次为每个会话组一帧：
     - `baseRevision = lastSentRevision.get(sessionId)`（首次发送用快照的 revision）；
     - `revision = 当前 session.revision`；
     - 若 `pending` 超过 `SESSION_QUEUE_CAP`：清空该会话 pending，设置 `needsSnapshot`，发 `session.invalidate`（`queue-overflow`）；本轮不发该会话的 patch。
     - 组帧时优先保证一个 revision 完整；单条 entry 超过 `MAX_FRAME_BYTES` 时允许该帧单独超大发送（不拆 revision），但必须等 `bufferedBytes < LOW_WATERMARK` 再发。
     - 单条 entry 超过 `MAX_ENTRY_BYTES`：截断展示文本并置 `truncated: true`，完整内容留在服务端与 pi 会话文件，后续用按需取全文的 op（本期不做）。
     - 发送后更新 `lastSentRevision`，累计 `bufferedBytes`（近似）。
   - 发送顺序：控制帧（error/commandResult）→ 可见会话 → 热会话（LRU）→ 会话摘要。
4. 发送恢复：`ws.send` 回调或 16ms 轮询发现 `bufferedBytes < LOW_WATERMARK` 时继续 flush。

### 8.4 退订与会话切换

- `subscribe` 到新会话时：
  - 旧可见会话若在热集合内，保留其 pending（继续后台更新）；不在则丢弃 pending。
  - 清空旧会话的**待发**字节不可行（已写入 socket 的不能撤回），但 `HIGH_WATERMARK` 保证最多约 1MiB 在途；新 snapshot 排在其后，等待上界约为 1MiB 的排空时间。
  - 新会话若 revision 一致，回 `subscribed`（无正文）；否则 snapshot。
- 退订/关闭会话：丢弃该会话未发送的 pending；已发送的忽略。
- 这是把 24 秒变成亚秒的关键：不是让客户端更快，而是**不允许服务端把 67MB 写进队列**。

### 8.5 会话摘要合并

`sessionUpdate` 仍对所有会话发送，但每个会话最多 10Hz 合并一次；只包含状态/未读/标题/错误等小字段。它不受正文水位影响（单条约 200 字节），但同样走发送循环，避免在拥塞时制造小帧风暴。

### 8.6 优先级与饥饿

- 可见会话永远优先；热会话按 LRU。
- 连续流式时，可见会话每轮最多一帧；热会话每两轮最多一帧，避免多个流式会话互相挤占。
- 若热会话长时间排不上队，其 pending 会被合并（不会增长）；超过 `SESSION_QUEUE_CAP` 则发 `invalidate`，等下次 `subscribe`/`resync` 重同步。不会丢正文，只会晚一点同步。

---

## 9. 客户端设计

### 9.1 Store 结构

把今天的单个 `snapshot: SessionSnapshot | null` 改成：

```ts
interface SessionView {
  sessionId: string;
  revision: number;
  state: SessionState;
  entries: ChatEntry[];               // 含 pending: true 的正在生成消息
  entriesById: Map<string, ChatEntry>;
  commands: CommandInfo[];
  pendingExtensions: ExtensionRequest[];
  status: "synced" | "stale" | "loading";
  lastUsedAt: number;
}

interface SessionStore {
  views: Map<string, SessionView>;
  visibleId: string | null;
  hot: string[];            // LRU，最多 5
  protocol: "connecting" | "ready" | "mismatch";
  ...
}
```

- 组件只订阅可见视图；热会话更新不触发其渲染。
- `entries` 数组用于虚拟列表；`entriesById` 用于 O(1) upsert。
- 补丁应用在 WebSocket 回调里同步改 store；React 通知按 rAF 合并（见 9.4）。

### 9.2 applyPatch

```ts
function applyPatch(view: SessionView, frame: PatchFrame): ApplyResult {
  if (view.revision !== frame.baseRevision) return { kind: "resync" };
  for (const op of frame.ops) {
    switch (op.op) {
      case "entry.begin":    /* 插入末尾，pending: true */ break;
      case "entry.append":   /* 校验 offset，追加到该 entry */ break;
      case "entry.replace":  /* 整条替换，保持位置 */ break;
      case "entry.finalize": /* 整条替换，清 pending，保持位置 */ break;
      case "entry.upsert":   /* 已有 id 原位替换；新 id 追加末尾 */ break;
      case "entry.remove":   /* 删除 */ break;
      case "state.patch":    /* 字段合并 */ break;
      case "commands.replace": /* 替换 */ break;
      case "extensions.replace": /* 替换 */ break;
    }
  }
  view.revision = frame.revision;
  return { kind: "ok" };
}
```

- 顺序：`entry.upsert` 保持「已有 id 原位替换，新 id 追加」；`entry.finalize` 原地替换；这样 assistant 消息转正时不会跳到列表顶部，也不会越过它后面的工具卡。
- `entry.append` offset 不符：不应用该 op，标记该 entry 需要 `entry.sync`，发 `entry.sync`；这一帧的其它 op 正常应用（它们与该 entry 的文本独立），revision 仍推进。若实现者担心部分应用，也可整帧丢弃并 `resync`；二选一，写测试固定行为。本文建议前者。
- 任何 `resync`：把视图标记 stale，发 `resync`（热会话）或 `subscribe`（可见会话）；stale 视图仍可显示，到达 snapshot 后替换。

### 9.3 热会话与切换

- 打开/查看一个会话：`touchHot(sessionId)`；
  - 已在热集合：移到最近；
  - 不在且 `hot.length < 5`：加入；
  - 不在且已满：淘汰「最久未查看且非 running」的；若全部 running，淘汰最久未查看的（可见会话除外）。
- 热集合变化后发 `watch`（带每个会话的 revision）。被淘汰的会话从 `views` 删除，释放内存（最多 5 × 约 600KB）。
- 切换流程：
  1. `visibleId = id`，`touchHot`；
  2. 若 `views.has(id)` 且 `status !== "loading"`：立即渲染缓存（`status: "stale"` 时显示一个轻量「正在同步」标记，不阻塞正文）；
  3. 发 `subscribe { sessionId, knownRevision }`；
  4. 收到 `subscribed`：无需改动；收到 `snapshot`：替换视图；收到 `session.invalidate`：按 7.6 处理；
  5. 其它热会话的补丁继续应用，不触发渲染。
- 重连：
  1. 连接打开后发 `hello`；
  2. 发 `subscribe` 给可见会话（不带 revision，或带旧 revision，服务端会判断）；
  3. 发 `watch` 给其余热会话（带各自 revision）；服务端对不一致/无视图的会话回 `session.invalidate`，不主动 spawn；
  4. 期间缓存视图可显示，标记 stale；切过去时再 `subscribe` 拿 snapshot。

### 9.4 渲染调度

- **Memo 化**：`ChatEntryView` 用 `React.memo`，entry 对象只在被 begin/append/finalize/upsert 时替换；未变化的条目 props 引用不变，不重渲染。
- **rAF 合并**：WebSocket 回调同步写入 store；用 `useSyncExternalStore` + 每帧最多通知一次，避免一帧内多次 React 更新。
- **pending entry 内联**：正在生成的消息就是 entries 里的一条，虚拟列表按 id 渲染；转正时原地替换，不重挂。
- **Markdown**：已完成条目只解析一次并 memo；pending entry 每帧解析一次。若单条 pending 超过约 16KB 且帧率下降，可把追加渲染降到 30Hz（不改变协议）。
- **热会话不渲染**：只更新 Map。
- **自动滚动**：沿用现有贴底逻辑，pending entry 变化仍是滚动依赖，但不因热会话更新触发。

### 9.5 图片与未来内容

协议不排除 `ChatEntry` 增加 `images`（用户消息/工具结果的图片块）。本期不实现；如果后续做，图片以引用/分块方式传，不能把 base64 放进每次补丁的热路径。

---

## 10. 服务端改造

### 10.1 归约层（`src/server/sessions/events.ts`）

- `SessionViewState` 增加 `revision` 与变更标记；`reducePiLine` 在修改状态时产出 op（或写 `pendingOps`），不再依赖 `viewFingerprint`。
- 产出的 op 直接复用 7.2 的类型；服务端与客户端共享 `src/shared/` 里的 op 类型。
- 文本增量产出 `entry.append`；`message_start` 产出 `entry.begin`；`message_end` 产出 `entry.finalize`。不再维护独立 draft 数组。
- 工具生命周期按 7.8 合并 details。
- 用户消息按 7.7 在 prompt 时产出 `entry.upsert`，忽略 pi 的 user message 事件。
- 中止/退出按 7.5 产出 `entry.finalize` + `interrupted: true`。
- 删除 `viewFingerprint` 与 `flushDraft` 的整段 entries upsert 逻辑，保留 16ms 批处理窗口。

### 10.2 会话管理（`src/server/sessions/manager.ts`）

- `snapshot(session)` 只在需要快照时调用；**移除每次 notify 的 `structuredClone`**。序列化由 hub 同步执行（Node 单线程，stringify 期间不会有并发修改）。
- `notify(session)` 改为 `markDirty(session)`：把本次归约产出的 op 交给 hub 的连接队列；只有需要快照时才构造完整视图。
- `revision` 是状态版本：每次 view 变化（归约批次 / `updateState` / 扩展队列 / 命令表重算）递增；`open` 重建视图后也必须递增（保证跨进程重开单调）。
- `state` 与 `commands` 按 7.9 归 view 所有；`updateState` 统一写 DB、view、patch。
- `prompt`：先 upsert 用户消息并 markDirty，再发送给 pi（7.7）。
- `open`：读历史、重建视图（pending 为 false）、`revision += 1`、构造 snapshot；命令表刷新走 `commands.replace` op。
- `markRead` 由路由改调 manager（7.9）。
- 进程 LRU（见 10.4）关闭会话时保留元数据，丢弃视图；重开时重建并发 `invalidate`/snapshot。

### 10.3 Hub（`src/server/ws/hub.ts`）

- 连接状态增加：`visibleId`、`hot: Set<string>`、`pending`、`lastSentRevision`、`bufferedBytes`、`needsSnapshot`。
- `handleManagerEvent` 不再直接发整份 event；它把 manager 产出的 op 放进连接队列，按 8.3 flush。
- `subscribe` / `watch` / `unsubscribe` / `resync` 按 7.3 处理；`watch` 替换热集合，对 revision 不一致或没有视图的会话发 `session.invalidate`。
- 命令表按 7.9 在 hub 侧重算（应用 + pi + status/canReload），结果存入会话 `commands` 并 `commands.replace`。
- `sessionUpdate` 仍对所有会话发送，合并到 10Hz。
- 保持单连接接管、Origin/认证、错误码语义；新增 `protocol-mismatch`。
- 出站不等待 `ws.send` 回调也可以，但必须用 `bufferedAmount` 做水位判断；`ws.send` 的回调用于尽快恢复。

### 10.4 进程生命周期（配套，可拆）

现状：打开过的会话 pi 进程永不回收；实测 9 个约 1.2GB。

建议同批实现（不改协议）：

- 每个会话记录 `lastUsedAt`；`subscribe`、`prompt`、控制命令时更新。
- 每 60s 扫描。进程数超过上限（默认 8）或会话空闲超过阈值（默认 30 分钟）时，按空闲时长检查候选进程。关闭前通过 helper 复核 Pi 和后台工作状态。仍有任务或无法确认状态的进程保留，详见[后台工作流设计](2026-11-30-m-pi-background-workflow-recovery-design.md)。
- 关闭后保留元数据；重开时 `open` 重新读历史、`revision += 1`，客户端通过 `invalidate` + revision 不一致自动 resync。
- 绝不关闭 running / closing 的会话；不改变单写者约束。
- 该切片可以独立上线；若本期不做，在能力版图里保留并标出内存上限。

---

## 11. 性能预算

| 指标 | 预算 | 测量方法 |
|---|---|---|
| 文本 op 帧 p95 | < 2KB | 集成测试统计帧大小 |
| 单帧软上限 | 256KB | 组帧时统计；单条超大 entry 例外 |
| 单条 entry 硬上限 | 2MB（超出截断） | 组帧时断言 |
| 出站待发队列 | < 1MiB | 慢消费者测试采样 `bufferedAmount`/pending 字节（单条超大 entry 在途除外） |
| 本机切换 p95 | < 200ms | Playwright 点击→首帧 |
| 25Mbps 流式中切换 p95 | < 1s | CDP 限速 + 大会话 |
| 5MB 会话冷开 | < 1s | 服务端计时 |
| 服务端每 token | 与历史无关，< 0.2ms | 10k delta 基准，5MB 视图 |
| 快照构造（5MB） | < 100ms | 单元基准 |
| 热会话内存 | ≤ 5 × 约 600KB | 客户端统计 |
| 打开进程内存 | ≤ 8 × 约 200MB | `ps` 采样 |
| 纯文本流发送量 | < 100KB/s | 帧统计（现状 36MB/s） |

---

## 12. 失败模式与恢复

| 场景 | 表现 | 恢复 |
|---|---|---|
| 客户端消费慢 | 出站到高水位，暂停发送 | 合并 pending；退订丢弃；最多约 1MiB 在途 |
| 单会话 pending 超 4MiB | 无法继续合并 | 清空该会话 pending，设置 needsSnapshot，发 `invalidate(queue-overflow)`；客户端重同步 |
| 热会话无服务端视图 | `watch` 无法续接 | 服务端回 `invalidate(no-view)`，不 spawn；客户端切过去时 `subscribe` |
| entry offset 不符 | 客户端拒绝该 append | `entry.sync` → `entry.replace`；期间显示旧内容 |
| revision 不连续 | 客户端拒绝该帧 | 标记 stale，`resync`/`subscribe` → snapshot |
| 重连 | 旧 revision 可能过期 | 可见会话取 snapshot；热会话回 invalidate，按需重同步 |
| 服务端重启 | 视图与 revision 重建 | 重连 → snapshot/invalidate；客户端缓存可先显示 |
| 进程被 LRU 关闭后重开 | revision 递增、历史重读 | 客户端 revision 不一致 → invalidate/snapshot |
| 协议版本不符 | 客户端不能解析 | 服务端回 `protocol-mismatch`，前端提示刷新 |
| 单条 entry 超过 256KB | 帧过大 | 单独成帧（等低水位）；超过 2MB 截断展示并标记，完整内容留服务端 |
| 单条 entry 超过 2MB | 展示不全 | 截断 + `truncated`；按需取全文本期不做，写入能力版图 |
| snapshot 超过 2MB | 首帧过大 | 本期接受；后续做历史分页（触发条件见 14） |
| 发送队列回调丢失 | 可能停发 | 16ms 轮询兜底恢复 |
| 中止/进程退出时正在生成 | 半截正文 | `entry.finalize` + `interrupted: true`，不丢文字 |

---

## 13. 测试与验收

### 13.1 单元

- 归约：真实 pi 形状的 text/thinking delta、`text_end`、tool start/update/end、message_end、user message、compaction、notify；断言产出 op。
- revision/顺序：applyPatch 的幂等、gap→resync、baseRevision 校验、单 revision 不拆分。
- 流式条目：`entry.begin`/`append` 的 offset 正确/错误、`entry.sync`、`entry.finalize` 原地替换；工具卡顺序（正文在工具卡之前）。
- 合并：1000 个 delta 合成一个 append；entry 按 id 取最新；state 字段合并；commands/extensions 替换；超 cap → invalidate。
- 背压：模拟 `bufferedAmount`，断言不超低水位发送、超水位不组帧、drain 后恢复；超出队列表。
- 失效：queue-overflow / no-view / view-rebuilt 的 invalidate 与 needsSnapshot 行为。
- 状态与命令所有权：`markRead` 经 manager 产生 state.patch；命令表在 status/canReload 变化时重算。
- 热集合：LRU、上限 5、优先保留 running、可见会话不淘汰。
- 回归：工具卡完成后命令仍可见（#6）；用户消息在回复之前（#8）；中止保留半截正文。

### 13.2 集成（假 pi + 真 WebSocket）

- 356 条历史 + 100 delta/s 流式；一个限速消费者（如 1MB/s 或周期 pause）同时切会话，断言：
  - 切换 ≤ 1s；
  - 服务端待发字节 ≤ 1MiB（单条超大 entry 在途除外）；
  - 无文字丢失（最终 entry 与完整消息一致）。
- 重连：断开、重连、断言 snapshot/resync 后视图一致；热会话收到 invalidate 而非被强制 spawn。
- 命令表/扩展弹窗更新走 replace op；status 变化触发命令表重算。
- 多会话：一个可见 + 4 个热会话同时流式，断言可见会话优先、热会话合并、内存有界。
- 队列溢出：人为让消费者停读，断言 invalidate 后重同步收敛，不静默分叉。

### 13.3 端到端（Playwright）

- 大会话流式中切会话（CDP 限速 25Mbps）：p95 < 1s（CI 用 2s 宽松阈值）。
- 热会话后台更新：切回时正文是最新的，无旧半秒。
- 切回热会话无白屏：首帧 < 100ms。
- 工具卡完成后展开仍显示 bash 命令。
- 用户消息始终在对应回复之前；工具卡在 assistant 正文之后。
- 重连后侧栏未读、标题、正文一致。
- 中止后半截正文保留。

### 13.4 基准与回归

- 5MB 视图 10k delta 的归约 + 组帧耗时；断言无 O(历史) 操作（可在测试中统计 `JSON.stringify(entries)` 调用次数为 0）。
- 快照构造 5MB < 100ms。
- 对比基线：25Mbps 切换 24.2s → ≤ 1s；36MB/s → < 100KB/s。

---

## 14. 迁移与实施切片

前后端同版本发布；`protocolVersion` 握手；不做旧客户端兼容。建议切片（每片可独立测试/上线）：

1. **协议核心**：共享类型、revision、snapshot/patch、pending entry、客户端 applyPatch、服务端 op 产出；先用现有 UI 验证正确性。
2. **背压与合并**：出站队列、水位、优先级、失效通知；接入慢消费者测试；这是 50 秒的直接修复。
3. **状态/命令所有权与正确性修复**：7.7 / 7.8 / 7.9，随归约一起。
4. **客户端热会话与渲染**：LRU、热集合、缓存首绘、memo/rAF、虚拟列表 key 稳定。
5. **进程 LRU 与指标**：10.4；可拆。
6. **（后续）历史分页**：当 ChatEntry 序列化 > 2MB 时，快照只发最近 N 条 + `oldestCursor`，滚动时按需加载；本期不做，留触发条件。

回滚策略：协议版本不一致时前端提示刷新；服务端保留 `snapshot` 能力，任何异常状态都能通过重新订阅恢复。

---

## 15. 留给实现者

- 具体水位/上限数值（1MiB、256KiB、4MiB、256KiB 等）按 13.4 的基准调；文档给的是初始值。
- 进程 LRU 的 `MAX_OPEN_PROC` / `IDLE_CLOSE_MS` 取值与是否本期上线。
- 单条超大 entry 的按需取全文 API 形状（本期只做截断 + 标记）。
- 历史分页的具体协议（本文只给触发条件）。
- 是否开启 permessage-deflate（先测；默认关闭）。
- 指标端点与日志字段的具体形状。
- UI 上 stale/cached 的提示样式（不阻塞正文）。

---

## 16. 审查后补充的决策（供核对）

以下 7 条是设计审查提出的边界问题，均已在本版定下；实现者按这些结论规划：

1. **state 所有权**：`state` 归 `SessionView`，所有变更走 `updateState`；`POST /read` 改调 `manager.markRead`，不再直接写库。见 7.9。
2. **命令表所有权**：服务端合并（应用 + pi + status/canReload），存会话 `commands`，输入变化时重算并 `commands.replace`；客户端不合并。见 7.9。
3. **revision 语义**：每会话的**状态版本**，与发送次数无关；一帧一个 revision，绝不拆分；连接上的 `lastSentRevision` 只用于 `baseRevision`。见 7.4。
4. **失效通知**：新增 `session.invalidate` 与 `resync`；`watch` 对无视图会话只回 invalidate，不 spawn；队列溢出也 invalidate，避免静默分叉。见 7.6 / 7.10。
5. **流式条目顺序**：正在生成的消息就是 entries 里 `pending: true` 的条目，工具卡排在它后面；删除独立 draft 数组。见 5.2 / 7.5 / 9.4。
6. **超大 entry**：软上限 256KB，单条可单独超大发送；硬上限 2MB，超出截断 + `truncated`；按需取全文本期不做。见 8.3 / 12。
7. **中止/退出**：pending entry 用 `entry.finalize` + `interrupted: true` 保留半截正文，不静默丢弃。见 7.5。

---

## 附录 A：实测记录（2026-11-29）

- 环境：本机 loopback，临时服务 + 真 Chromium headless；大会话为 5.17MB 副本（356 条 entry）。
- 首帧：658–673KB；冷开 0.78s（WS）/ 0.85s（浏览器点击→画面）；热开 60–96ms。
- 流式：56 帧/s、36.2MiB/s、平均 658KB/帧。
- 不限速浏览器流式中切换：0.84s（同期浏览器仅消费 11.5 帧/s，已在积压）。
- 25Mbps 限速、流式 3s 后切换：24.2s；期间 627 帧 / 67.1MB。
- 生产服务：3.3h 内 66min CPU；9 个 pi 进程约 1.2GB；cgroup 峰值 3.6GB。
- pi 冷开 5.17MB 会话：`get_state` 0.32s + `get_entries` 0.29s ≈ 0.61s。

### 实现后复测（2026-11-29，Task 14）

- 5MB 视图（2000 条 × 2.5KB）上 10k 次 `text_delta` 归约：平均 < 0.2ms，且没有对整段 entries 做 `JSON.stringify`（`tests/performance/reduce.test.ts`）。
- 25Mbps 下行 + 流式中切会话：e2e 断言 < 2s（CI 宽松阈值；目标 < 1s，实测点击到画面为亚秒级，`e2e/protocol-throttle.spec.ts`）。
- 流式正文改为增量 op，单帧从 658KB 降到 KB 级；出站队列高水位 1MiB。

## 附录 B：代码地图

- 协议类型：`src/shared/ws.ts`、`src/shared/session.ts`
- 归约：`src/server/sessions/events.ts`（`viewFingerprint`、`flushDraft`、tool 生命周期）
- 会话管理：`src/server/sessions/manager.ts`（`snapshot`、`notify`、`open`、`prompt`、flusher）
- WebSocket：`src/server/ws/hub.ts`（`handleManagerEvent`、`handleSubscribe`、发送）
- 命令合并：`src/server/ws/app-commands.ts`
- 已读路由：`src/server/routes/sessions.ts`
- 客户端 store：`client/src/store/session.ts`
- 客户端渲染：`client/src/components/ChatView.tsx`、`ChatEntryView.tsx`、`ToolCard.tsx`、`VirtualEntries.tsx`
- 输入区：`client/src/components/Composer.tsx`（模型状态读取一次的问题另立设计）

## 附录 C：帧示例

订阅建立：

```json
{"type":"hello","protocolVersion":2}
{"type":"subscribe","sessionId":"abc","knownRevision":41}
```

服务端返回快照（首帧）：

```json
{"type":"snapshot","protocolVersion":2,"sessionId":"abc","revision":42,
 "state":{...},"entries":[...],"commands":[...],"pendingExtensions":[]}
```

流式开始与追加：

```json
{"type":"patch","protocolVersion":2,"sessionId":"abc","baseRevision":42,"revision":43,
 "ops":[
   {"op":"entry.begin","entry":{"id":"assistant-1","type":"assistant","text":"","pending":true}},
   {"op":"entry.append","id":"assistant-1","field":"text","offset":0,"text":"你好"}
 ]}
```

工具调用（排在 pending assistant 之后）：

```json
{"type":"patch","protocolVersion":2,"sessionId":"abc","baseRevision":43,"revision":44,
 "ops":[
   {"op":"entry.upsert","entry":{"id":"tool-call_1","type":"tool","toolName":"bash",
     "text":"bash","details":{"arguments":{"command":"npm test"},
     "result":{"content":[{"type":"text","text":"ok"}],"details":{}},
     "durationMs":1200,"isError":false}}}
 ]}
```

消息转正（原地替换，清 pending）：

```json
{"type":"patch","protocolVersion":2,"sessionId":"abc","baseRevision":44,"revision":45,
 "ops":[
   {"op":"entry.finalize","entry":{"id":"assistant-1","type":"assistant","text":"你好，..."}}
 ]}
```

失效通知：

```json
{"type":"session.invalidate","sessionId":"abc","reason":"queue-overflow"}
```
