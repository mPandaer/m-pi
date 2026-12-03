# 输入区收尾、图片消息与运行中排队设计

状态：已实现（2026-12-03）。日期 2026-12-03。由头脑风暴得出：用户在 B 站原型里选定 chips 摆法 B、图片摆法 F1（缩小版）、运行中发送 G2。

## 一句话

输入区做四项收尾：模型 chip 只留模型名；子代理 chips 与横线之间留白；支持粘贴/拖入/选择图片并随消息发送，历史里可回看缩略图；会话运行中仍可输入，默认排队（本轮收尾后发出），排队气泡上提供「立即发」（停掉当前轮立刻发这条）。

## 目标

- 底部模型 chip 不再挤占横向空间，只显示模型名（`label` 优先，否则 `modelId`），当前模型不可用时仍标琥珀色。思考级别只在选择器里看。
- 子代理 chips 保留输入区上沿那条分隔线，但上下各留约 10px，不再贴线。
- 一条消息可带最多 4 张图片，三条入口（粘贴、拖入、回形针），输入区内 64px 方缩略图，气泡内图最宽 180px，点开看大图。
- 图片随消息进入 pi 会话，刷新、换设备、重开会话都能看到缩略图；不做第二份存储。
- 会话运行中输入框可编辑；Enter 与发送按钮默认排队；排队气泡虚线上带「排队中」、可撤回（文字回到输入框）、可「立即发」。
- 排队状态属于会话，不属于浏览器标签页：关标签页、换设备回来，排队的那条还在。

## 非目标

- 不改 pi 内核：不用 pi 的 `steer` / `follow_up` / `clear_queue` 内建队列，不改 agent 循环、工具或扩展。
- 不做附件类文件（PDF、文档）上传；这一版只做图片。
- 不做图片编辑（裁剪、涂画）、不做 OCR、不做图片压缩质量选择项。
- 不改现有停止语义之外的东西：`abort` 仍是唯一打断手段。
- 不把图片 base64 塞进 WebSocket 快照或补丁。

## 反目标

- 排队消息被当成新一轮的起点而打乱轮次归属（工具卡挂错轮次）——这比丢一条消息更糟。
- 让输入框在运行时仍然只读，或让「排队」变成隐式行为（用户看不出消息排在哪、能不能撤）。
- 为图片新建一套 m-pi 自己的存储和清理策略。历史与图片的唯一来源是 pi 会话文件。

## 约束

- 视觉沿用 `client/src/styles.css` 的 IDEA Dark 变量与现有字号层级；桌面与手机都要可用。
- 会话是一等对象：切换会话、关浏览器不中断；队列状态随快照/补丁同步给所有客户端。
- V2 的 Snapshot + Patch 模型不变：排队、撤回、立即发都通过现有 `entry.upsert` / `entry.finalize` 表达，不新增服务端消息类型。
- 前后端协议同时升级：`PROTOCOL_VERSION` 从 2 提到 3，握手不一致时按现有逻辑拒绝。
- 图片只在浏览器里压缩一次；压缩后的图既是发给模型的图，也是历史里回看的图。
- 手机上传入口：`<input type="file" accept="image/*">` 必须可用（iOS/Android 会用系统图片选择器）。

## 视觉与交互决定

用户已在原型中选定；下面写的是要落地的样子。

### 1. 模型 chip

- 现在：`provider/modelId · 思考 high`，`max-w-52` 截断，超出后把 provider 截成半截。
- 改成：只显示 `label ?? modelId`，宽到 `max-w-40`；`title` 仍写「模型与思考级别」。不可用时保留琥珀色与提示。
- 代价：思考级别平时不可见。用户已确认接受——选择器顶部有当前模型和思考级别，改名不影响切换。

### 2. 子代理 chips 与分隔线

- 现在：chips 行直接贴在输入区容器上沿那条 `border-t` 分隔线上。
- 改成（方案 B）：线保留；chips 行上方 11px、下方 10px 留白，chips 与输入框之间因此也自然分开。chips 本身（数量胶囊、名字、`+N`、展开）不变。
- 代价：输入区整体高约 20px。可接受。

### 3. 图片（方案 F1 缩小版）

- 输入区：文字上方一行缩略图，64×64、圆角 8px、右上角 `×` 删除；超过 3 张时换行。
- 气泡：图在文字上方，单张最宽 180px（多张一行排开、各 88px）；点击打开大图浮层。
- 入口：粘贴（`paste` 事件里的图片项）、拖入输入区（`dragover`/`drop`）、回形针选文件。
- 压缩：长边压到 1536、WebP 质量 0.82；结果超过 1.2MB 就依次降质量（0.7、0.55），仍超则长边降到 1024。动图 GIF 不转码（转码会定格）：≤2MB 原样发送，否则拒绝并提示。
- 上限：一条消息最多 4 张；单张压缩后 ≤1.5MB。当前模型 `input` 不含 `image` 时回形针置灰并说明原因。
- 历史：缩略图从 pi 会话文件里读回，按需通过 HTTP 取，不进 WS 快照。

### 4. 运行中发送（方案 G2）

- 运行中：输入框可编辑；右下角只有两个按钮——排队（`↑`，含蓄的蓝色）与停止（`■`，现有红色）。Enter 等同排队。
- 排队消息在对话里是虚线气泡：`排队中` 徽标 + 右侧「立即发」按钮；气泡右上角 `×` 撤回，文字回到输入框草稿。
- 「立即发」= 停掉当前轮，收尾后立刻发这一条（用户已确认：直接发送就是停止再发送）。其余排队消息保持原顺序，排在其后。
- 一轮内最多排队 5 条，超出时输入区提示「本轮已排 5 条，等一条发完再加」。
- 空闲时：输入框右下角恢复现有发送按钮，行为不变。

## 方案与取舍

### 排队放在哪里（采用服务端）

| 备选 | 说明 | 结论 |
| --- | --- | --- |
| pi 内建 `followUp` | 运行中直接把 prompt 交给 pi，让它在本轮结束后投递 | 否。投递时机在 pi 内部，用户消息事件会在与它无关的轮次里冒出来，`confirmUserMessage` 的文字匹配会把气泡挂到错误的轮次；撤回要 `clear_queue`，`abort` 又会继续投递队列，语义纠缠 |
| 浏览器本地队列 | 客户端等 `status` 变空闲再发 | 否。关标签页就丢，与「会话是一等对象」冲突；多标签页会重复发送 |
| **服务端队列 + 收尾时发普通 prompt**（采用） | 队列与排队条目都在会话视图里，随快照/补丁同步；本轮收尾（`agent_settled` → `closeTurn`）后取队首，走现有 `prompt` 路径，复用同一条 `user-<clientMessageId>` 条目 | 采用。轮次归属、乐观气泡、断线重连全部复用现有机制；撤回只是删条目；「立即发」= `abort` + 标记该条优先 |

### 图片存放（采用「只存 pi 会话文件」）

| 备选 | 说明 | 结论 |
| --- | --- | --- |
| 只在本次输入有效 | 气泡用本地对象 URL，刷新后只剩文字 | 否。用户明确要历史可回看 |
| **压缩后随消息进 pi 会话，历史里按需 HTTP 取**（采用） | 唯一来源是 JSONL；服务端按需解析并缓存 | 采用。零新增存储、零清理 |
| 原图另存 m-pi 目录 | 画质最好，但要新目录、清理、权限、读取接口 | 否，scope 不合算 |

### 图片怎么到前端

- 不进 WS 快照：`ChatEntry.images` 只带元数据（mime、字节数、宽高），渲染时 `<img src="/api/sessions/<sessionId>/entries/<entryId>/images/<index>">`。快照体积与 V2 背压不受影响，浏览器自带缓存。
- 刚发出的图：客户端手里就有压缩后的 Blob，先用 `URL.createObjectURL` 显示（按 `entry.id` 缓存），快照重建后自动换成 HTTP 地址。

### 被否掉的视觉方案

- chips：A 保持现状（贴线，用户嫌丑）、C 并进输入框卡片（改动大、输入框变形）、D 收成一枚胶囊（多一次点击）。
- 图片：F2 小图 + 文件名（图太小）、F3 缩略图挂在输入框外（视觉上像两条东西）。
- 运行中发送：G1 三个按钮（右下角太挤）、G3 排队键带小箭头（「直接发送」藏两层）。

## 协议变更（WS v3）

客户端 → 服务端：

```ts
// prompt 扩展
{ type: "prompt", sessionId, text, clientMessageId,
  images?: Array<{ mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif", data: string /* base64，无 data: 前缀 */ }>,
  send?: "auto" | "queue" | "direct" }   // 缺省 auto

// 撤回一条排队消息；requestId 用来把回执对上（复用现有 commandResult）
{ type: "queue.withdraw", sessionId, entryId, requestId }

// 立即发某条排队消息 = abort 当前轮 + 收尾后优先发它；回执同样走 commandResult
{ type: "queue.promote", sessionId, entryId, requestId }
```

`send` 语义：

- `auto`（缺省）：会话空闲 → 立即发；运行中 → 排队。
- `queue`：运行中排队；空闲时等价于立即发（避免客户端在竞态下把消息卡死）。
- `direct`：运行中先 `abort`，收尾后立即发；空闲时立即发。

只有普通提示（文字或图片）进入队列。`/` 命令仍走现有路由：运行中可执行的立即执行（打开模型、思考级别选择器、改名），运行中禁用的按 `disabledReason` 提示，既不排队也不延后执行。

服务端 → 客户端：不新增消息类型，只扩展条目字段。

```ts
interface ChatEntry {
  /** 已排队、尚未发送的用户消息。 */
  queued?: boolean;
  /** 空闲直发的乐观用户条目仍在等待 pi 回执。 */
  promptPending?: true;
  /** 图片元数据；base64 不走 WS。 */
  images?: Array<{ mimeType: string; bytes: number; width?: number; height?: number }>;
  /** 这批图片在 pi 会话文件里的条目 id；刚发出、pi 还没确认时缺省。 */
  imageRef?: string;
}
```

校验：`images` 长度 ≤4、mime 在白名单、单张 base64 解码后 ≤1.5MB、`text` 与 `images` 至少一项非空；不合法回 `error` 并丢弃，不落库。客户端与服务端用同一个 1.5MB 上限，GIF 也按这个上限，不另设 2MB 规则。撤回回执 `{ text, imageCount }` 走 `commandResult`，图片字节不随回执返回。

## 服务端设计

### 队列

- 队列挂在会话运行时对象上，不挂在视图上：`queue: Array<{ entryId: string; text: string; images?: ImageInput[] }>`，上限 5。视图里的排队条目是它的投影。
- 入队：把用户条目以 `queued: true` 写进视图并 `entry.upsert`，不调用 pi；入队前仍执行 hub 层现有的 TUI-only / `disabledReason` 校验。
- 出队触发：本轮收尾后取队首。正常 `agent_settled`、`abort` 或 `closeSession()` 走 `finishClose`/`settleTurnAfterClose`、进程异常退出均可触发出队。关闭进程后经 `ensureRunning` 重开，再用同一个 `entryId` 发普通 `prompt`。服务关闭或移除会话、项目时跳过出队。
- 视图重建后重新发布：`open()` 用历史重建 `view` 时历史里没有排队条目，重建完成后必须把队列条目重新 upsert 回视图再 `emitOps`。漏了这条，排队气泡会在每次重开进程后消失。
- 条目 id 稳定：`user-<clientMessageId>` 发出前后不变，`mergeEntries` 让排队气泡就地变成普通气泡；`turnCandidate` 照常建立，轮次归属与现在一致。
- 出队与结束原因无关：正常、停止、出错、进程异常退出，只要队列非空就出队（用户排队的语义就是「接下来做这个」）。
- 重开失败、pi 拒绝发送或关闭时未收到回执，均保留该条排队状态并通过视图 `error` 提示。暂停原因与队列同属会话运行时状态，成功重开 pi 后仍会显示。撤回失败条目或对任意排队条目使用「立即发」可恢复出队。pi 确认接受后即提交出队，后续元数据写入失败仅显示错误。
- 撤回：删条目与队列项，回执带 `{ text, imageCount }`。
- 立即发：运行中 → 记 `promoteId` 再 `abort`；收尾时若 `promoteId` 仍在队列，先发它，其余保持原顺序。空闲 → 直接发这一条。
- 空闲回收：队列非空的会话不参与 `process_limit`/`idle_timeout` 回收（队列正常只在本轮收尾的间隙存在，这条是防御）。
- 服务重启：队列随进程消失（见已知限制）。

实现注意：出队排到下一拍并走 `withPromptLock`，在拿到锁时和重开进程后检查是否仍空闲。`started` 回执先于 `agent_start` 到达时，出队也要等本轮收尾。

### 图片

- `manager.prompt` 增加 `images` 参数，转成 pi 的 `ImageContent`（`{ type: "image", data, mimeType }`），随 `prompt` 命令发出去。
- 历史解析：`history.ts` 里用户消息与 `custom_message` 的内容块，图片块抽成元数据写进 `ChatEntry.images`；`text` 仍是文字部分（图片-only 消息 `text` 为空字符串）。
- 视图条目 id 与 pi 条目 id 不是一回事：乐观条目叫 `user-<clientMessageId>`，pi 存档后是它自己的 id，`confirmUserMessage` 也不会改写条目 id。所以图片地址用 `imageRef`（pi 条目 id）：`GET /api/sessions/:sessionId/images/:imageRef/:index`。
  - `imageRef` 的来源：pi 确认用户消息时（`message_end` 里的 `entry.id`）写回视图条目；从历史重建出来的条目，`imageRef` 就是条目 id 本身。
  - 走现有 cookie 鉴权；只允许该会话所属会话文件里的图片。
  - 解析会话 JSONL，按 pi 条目 id 找图片块，返回二进制与 `Content-Type`；`Cache-Control: private, max-age=31536000, immutable`。
  - 按会话文件（mtime + size）缓存解析结果，LRU 上限 8 个会话；找不到返回 404，客户端回落到占位。
- 图片-only 消息的轮次归属：`confirmUserMessage` 现在遇到空文字直接返回，需扩展——候选带 `imageCount`，文字为空时按「候选与来件都只有图片」匹配。
- 图片-only 消息的发送：`message` 发空字符串（真实 pi 是否接受空 message 要在实现时用契约冒烟确认；若被拒绝，退化为发送 `(图片)` 占位文字，并在气泡里不显示这段占位）。会话标题取「图片消息」。假 pi 也要跟着接受「空文字 + 图片」的 prompt。

### 校验与限制

- 服务端同样执行数量/mime/体积校验，不信任客户端。
- 若当前模型 `input` 明确不含 `image`，直接拒绝并提示，不送进 pi。

## 客户端设计

### 输入区（`Composer.tsx`）

- 附件状态：`attachments: Array<{ id: string; blob: Blob; previewUrl: string; width: number; height: number }>`，切换会话时清空并 `revokeObjectURL`。提交中的 Blob 由发起会话持有，回到该会话时可恢复。并行压缩前按导入顺序预留位置，缩略图和发送都沿用此顺序。
- 发送：`text.trim() === ""` 但 `attachments.length > 0` 时也允许；发送时把 Blob 转 base64 一并交给 store。技能和提示模板仍走 `prompt` 并随请求发送图片，应用命令和扩展命令保留暂存图片。
- HTML 的图片 CSP 为 `img-src 'self' data: blob:`，用于附件缩略图及 `Image` 备用解码所需的对象 URL。
- 运行中不再 `readOnly`；`send()` 的 `running` 提前返回改成带 `send` 语义的分支（排队）。
- 回形针按钮：模型不支持图片时 `disabled` + `title` 说明。
- 压缩逻辑抽到 `client/src/lib/image-attach.ts`：`compressImage(file)`、`validateAttachment`、`blobToBase64`，纯函数便于单测（canvas 由注入的实现提供）。

### 气泡与排队条目（`ChatEntryView.tsx`、`ChatView.tsx`）

- 用户气泡：`images` 非空时图在文字上方；本地 `entryId` 命中对象 URL 缓存时用本地图，否则用 HTTP 地址。
- 排队条目：虚线边框 + `排队中` 徽标 + 「立即发」+ `×` 撤回；撤回后文字回填草稿（通过 store 的 `withdrawQueued(entryId)` → 回执 → 写 localStorage 草稿并聚焦）。
- 撤回的合并规则：输入框为空就填入；已经有草稿就换行追加到末尾，不覆盖用户正在写的东西。
- 排队消息的图片：本标签页的 Blob 缓存里有副本时，撤回连图一起恢复。换设备、刷新或热视图淘汰后撤回只有文字，并提示「N 张图片已丢弃」。
- 图片浮层：复用 `PathFloat` 的浮层样式，新增 `ImageLightbox`，焦点进入关闭按钮，Tab 留在浮层内。Esc、关闭按钮或点击背景关闭，焦点回到原缩略图按钮，虚拟行已卸载时回到对话记录。
- 模型 chip：`modelState.current.label ?? modelId`，去掉思考级别。
- chips 留白：在 `ChatView` 的 dock 内包一层带 `pt-[11px] pb-[10px]` 的容器。

### store（`store/session.ts`）

- `sendMessage(text, images, send)`：空闲/运行两条路径；运行中默认发 `send: "queue"`。
- 空闲和运行中的提交都按发起会话等待权威补丁或快照。入队行可直接确认。空闲直发先发布带 `promptPending` 的乐观行，pi 接受后通过 `entry.upsert` 清除标记，拒绝则移除该行。确认后只清理未修改的草稿和已提交的附件。拒绝沿用 `error`，用 `requestId: clientMessageId` 关联原提交，并在对应输入区提示。
- 断线先释放未确认提交的气泡 URL，保留 Blob 供重连快照核对。等待 15 秒后显示「结果未知」，关联与 Blob 继续保留，迟到的同请求拒绝会替换提示。快照缺行时仍等待确认。用户可以点击未知提示旁的「清除未确认的发送」，释放该次提交的图片副本并恢复普通发送。输入区提示「已放弃确认，消息可能已经发出」，并保留文字草稿和其他附件。待确认记录止于关联的权威确认、关联拒绝、会话移除、进程关闭或用户显式清除。未消费的拒绝与撤回反馈由会话保留，直到输入区消费或会话移除。热视图淘汰时释放已接受排队图片的 Blob 和 URL，待确认提交仍保留关联与 Blob 供后续核对。
- 草稿编辑版本按会话保留，确认时只清理提交时的版本。等待确认仅拦截走 `prompt` 的输入，应用命令仍可执行。命令面板只处理来自输入框或面板内部的键盘事件。
- `withdrawQueued(entryId)`、`promoteQueued(entryId)`：按 `requestId` 和 `sessionId` 匹配回执。离线或写入失败时提示未发送，写入后断线或超时则提示结果未知。撤回回填和焦点均按发起会话处理。
- 排队条目直接来自快照/补丁，store 不另存队列。

## 评审问题与处理

设计写完先让一位新同事读了一遍。他提的八个问题与处理如下（前三个会改变实现形状，所以直接写进上文）：

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | 停止会关掉 pi 子进程并重建视图，排队条目存在哪里、靠什么活下来 | 队列挂运行时对象、视图只是投影；重建后重新 upsert；出队经 `ensureRunning`；有排队的会话不参与空闲回收 |
| 2 | 图片接口按视图条目 id 找，但乐观 id 不在 JSONL 里 | 改用 `imageRef`（pi 条目 id），在 pi 确认用户消息时写回视图 |
| 3 | 撤回回执没有 `requestId`，且撤回的图片无处可取 | 两个队列命令带 `requestId`，回执走 `commandResult`；撤回只回文字与图片数，图仅本标签页能从 Blob 缓存恢复 |
| 4 | 运行中 `/` 命令是被排队还是立即执行 | 命令不排队：能执行的立即执行，禁用的直接提示 |
| 5 | 出错、崩溃结束时队列还发不发 | 照发出队；只有出队那一发失败才暂停 |
| 6 | GIF 是 1.5MB 还是 2MB | 统一 1.5MB，不分格式 |
| 7 | 图片-only 消息的 `message: ""` pi 收不收；标题取什么 | 发空串，实现时用契约冒烟确认，不接受则退化为 `(图片)` 占位；标题取「图片消息」 |
| 8 | 撤回时输入框已有草稿怎么办 | 空则填入，非空则换行追加 |

## 兼容与回滚

- 协议 v3：新前端 + 旧后端、旧前端 + 新后端都在握手里被拒绝，与 V2 一致；回滚就是同时回退两端。
- 旧客户端拿不到 `queued` 字段时按普通用户消息渲染（不会崩），但握手已经先拦住。
- 图片接口 404 时气泡只显示文字与「含 N 张图片」占位。

## 测试计划

- 单元（Vitest）：
  - 队列：入队上限、收尾出队、发送失败停队、撤回、立即发优先级、`send: auto/queue/direct` 三态、条目 `queued` 翻转。
  - 队列与进程生命周期：停止（关进程）后队列仍在且在重开进程后发出、视图重建后排队条目重新出现且顺序不变、异常退出也出队、有排队的会话不被空闲回收。
  - 归属：排队消息发出后轮次归属与现有规则一致；图片-only 消息的 `confirmUserMessage` 匹配。
  - 图片：mime/数量/体积校验（含 GIF 走 1.5MB 上限）、历史解析抽出图片元数据、`text` 为空、`imageRef` 在 pi 确认后写回、HTTP 路由命中与 404、缓存失效（文件 mtime 变化）。
  - 客户端：`compressImage` 尺寸与质量降级序列、`validateAttachment` 拒绝路径、模型不支持图片时置灰。
- 组件（jsdom）：缩略图渲染与删除、排队气泡按钮、撤回回填草稿、模型 chip 文字只有模型名。
- E2E（Playwright + 假 pi）：
  - 运行中发送 → 气泡显示「排队中」→ 本轮结束后自动发出并变成普通气泡。
  - 「立即发」→ 假 pi 收到 abort 与新 prompt，顺序正确。
  - 撤回 → 文字回到输入框。
  - 排队后点停止 → 下一条自动发出（进程被重开后仍然发生）。
  - 第二个浏览器上下文订阅同一会话，能看到同一条排队消息。
  - 通过 `setInputFiles` 发一张 PNG，气泡出现缩略图；重新加载会话后缩略图仍在（走 HTTP 图片接口）。
  - 模型 chip 只显示模型名。
- 视觉：chips 留白在 375px 与桌面宽度下都不贴线、不溢出；输入区多图时不撑破布局。

## 已知限制

- 队列在服务端内存里：服务重启丢失（排队气泡随之消失），浏览器关标签页不受影响。
- 压缩不可逆：模型与历史看到的都是压缩后的图；原图不保留。
- GIF 不转码，超过 1.5MB 直接拒绝。
- 排队消息的图片只有本标签页有本地副本：换设备、刷新或热视图淘汰后撤回只回文字。
- pi 对图片可能再做一次缩放；历史里显示的是 pi 会话文件里存的那份。
- 一次最多 4 张、一轮最多排 5 条；不做无限扩展。

## 留给实现者的决定

- 队列出队的触发点选在 reducer 收尾之后还是 manager 单独监听 `agent_settled`：只要不重入 `withPromptLock`、不越过 `emitOps` 的顺序即可。
- 图片接口缓存的键与淘汰细节（会话文件 mtime/size、LRU 容量）按现有 `sessions/` 里的缓存写法实现。
- 「已排队」的视觉细节（虚线间距、徽标字号）在现有 token 内微调。
- 撤回后是否自动聚焦输入框（倾向是）。

## 我替你做的判断（请复核）

1. 队列放服务端内存，不做磁盘持久化。
2. 排队 = 服务端收尾后发普通 prompt，不用 pi 的 `followUp`。
3. 停止只停当前轮，队列继续出队。
4. 图片走 HTTP 按需取，WS 快照只带元数据。
5. 队列上限 5 条、单条消息 4 张图、压缩目标长边 1536 WebP、单张上限 1.5MB。
6. 协议版本升到 3。
7. 出队与结束原因无关（正常、停止、出错都发），只有出队发送失败才暂停。
8. 命令不进队列。
9. 有排队消息的会话不参与空闲回收。
10. 撤回在本文窗口里连图恢复，跨设备只回文字加提示。

## 参考

- 原型：`.superpowers/brainstorm/543004-1796273247/content/`（`subagent-chips.html`、`image-attachments.html`、`running-send.html`）
- pi RPC 契约：`docs/rpc-commands.md`（`prompt` 的 `images` 与 `streamingBehavior`、`clear_queue`）
- 会话文件格式：pi `docs/session-format.md`（用户消息与 `custom_message` 的 `(TextContent | ImageContent)[]`）
- 既有设计：[V2 会话协议](2026-11-29-m-pi-session-protocol-design.md)、[输入区模型选择器与上下文占用](2026-12-01-m-pi-composer-polish-design.md)、[子代理运行提示](2026-12-02-m-pi-subagent-activity-design.md)

## 实现记录（2026-12-03）

四项收尾均已实现：模型 chip 只显示模型名；子代理 chips 上下留白；图片消息（浏览器压缩、`imageRef` 走 HTTP 按需读取）；运行中排队（服务端队列、立即发=停止再发送、停止后照常出队）。协议版本升到 3。

与设计的偏差：

- 图片元数据不含宽高。设计草稿里的 `width/height` 未实现，附件与气泡元数据只保留 `mimeType` 与 `bytes`；气泡按 CSS 限宽（最宽 180px）渲染，不按元数据宽高。
- 队列回执字段。`queue.withdraw` / `queue.promote` 带 `requestId`，回执复用现有 `commandResult` 帧（不新增专用消息类型）；撤回回执的 `data` 为 `{ text, imageCount }`。

覆盖：单测覆盖队列生命周期、图片解析/校验与 HTTP 路由；e2e 新增 `e2e/queue.spec.ts` 与 `e2e/images.spec.ts`，覆盖运行中排队、立即发、撤回、停止后出队、缩略图、图片-only 气泡与 reload 后经 HTTP 显示。
