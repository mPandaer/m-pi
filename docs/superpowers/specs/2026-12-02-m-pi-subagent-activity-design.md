# M‑PI 子代理运行提示设计

状态：待批准

## 目标

在会话输入区上方显示一条常驻提示：当前这个会话里有几个子代理正在运行、分别是哪几个（agent 名字）。用户不需要展开任何详情就能确认“后台确实在干活、主回复没卡住”。

范围只到“有哪些在跑”。不展示单个子代理的进度、日志、token，也不提供启动/停止操作。

## 非目标

- 不做全局（跨会话、侧栏、项目）的子代理计数，只在当前打开的会话里显示。
- 不解析子代理的对话内容，不做嵌套子代理树；嵌套委托如果出现在名单里，按普通名字展示，不分层。
- 不保留“刚刚结束”的历史；子代理结束就从列表移除。
- 不在提示上提供停止、跳转、查看详情的入口。

## 现状与依据

- m-pi 目前不展示任何子代理信息。前台委派只表现为执行过程里的一张 `subagent` 工具卡；工作流里并行运行的多个子代理被折叠成一次工具调用，数量不可见；主轮次结束后仍在跑的后台子代理完全看不到。
- 每个活动会话一个 `pi --mode rpc` 子进程。m-pi 与该进程之间已有一条私有 JSONL 通道（fd 3，`M_PI_LIVENESS_FD=3`），当前只上报 `idle`/`busy`/`unknown`，用于空闲回收前的复核（`extensions/m-pi-helper.js`、`src/server/rpc/liveness.ts`、`src/server/sessions/manager.ts`）。
- pi-subagents 0.90.0 在进程内事件总线上提供三组信号，helper 用 `pi.events.on` 即可收到：
  - `task:subagent:lifecycle`：前台委派，`{ id, status: "started" | "completed" | "failed" | "aborted", agent, description, workflowKey? }`。
  - `subagent:child-status`：`{ runId, childId, status: "started" | "stopping" | "stopped", workflowKey?, agent?, label? }`；工作流调度器发 `started`，普通异步作业单步停止时也会发 `stopping`/`stopped`。helper 只接受带稳定 `workflowKey` 的工作流帧，普通作业以 `status.json` 为准。
  - `subagent:async-started` / `subagent:async-complete` / `subagent:jobs-changed`：后台作业（`async: true` 的 single/chain/parallel，以及工作流根）。`async-started` 带 `id`、`asyncDir`、`mode`、`agent`、`agents`、`chain` 等；`jobs-changed` 只有 `{ version: 1 }`，是“去读一次 status”的提示。
- 后台作业的当前步骤不在事件里：pi-subagents 文档化的宿主用法是读作业 `asyncDir/status.json` 的 `steps[]`（`agent`、`label`、`status`、`currentStep`、`state`），并用 `jobs-changed` 触发重读，而不是高频轮询。
- 前端状态通道是 V2 的 Snapshot + Patch：`SessionState` 随 `state.patch` 下发，字段可选（如 `contextUsage`）以便兼容旧服务端；`state.patch` 在客户端是浅合并，新增可选字段可直接透传。

## 方案选择

| 方案 | 作用与代价 |
| --- | --- |
| 前端从工具卡推断 | 只能看到工具调用这一层：一个工作流调用里 3 个子代理算成 1 个；主回复结束后工具已结束，后台子代理消失。正好违背本次需求。 |
| 服务端数运行中的 `subagent` 工具调用 | 数量同样不准，且看不到后台作业的子步骤。 |
| helper 上报（选定） | helper 在 pi 进程内直接订阅生命周期事件，按会话维护名单，经已有的私有通道上报；服务端并入会话状态，前端渲染。前台委派、工作流步骤、后台作业都能覆盖，名字与数量准确。代价是通道协议、helper 逻辑与一处文档化的 `status.json` 读取。 |

`status.json` 只用于读取后台作业的当前步骤和嵌套委托名单，只取显示和识别这些条目所需的字段。格式不认识就让该作业不出现；不读取对话、会话文件或其他作业产物。

## 设计

### 1. helper：按会话维护运行中的子代理名单

三类来源统一进一张以稳定 `id` 为键的表；重复事件是幂等 upsert，不产生第二个 chip。

| 来源 | 事件 | 覆盖 | 名字 |
| --- | --- | --- | --- |
| 前台委派 | `task:subagent:lifecycle` | 主轮次内并行/顺序委派的子代理 | `agent`；有 `description` 时保留 |
| 工作流子代理 | 带 `workflowKey` 的 `subagent:child-status` | 异步工作流的每个步骤 | 优先非空白的 `agent`，其次 `label`、`childId`；`label` 单独保留 |
| 后台作业 | `async-started`、`async-complete`、`jobs-changed` | `async: true` 的 single/chain/parallel | 作业 `status.json` 里 `status: "running"` 的步骤 |

- 展示记录为 `{ id, agent, label? }`；`id` 分别是 lifecycle 的 `id`、`${runId}:${workflowKey}`、`${jobId}:${stepIndex}`。各来源共用会话名单内单调递增的到达序号；首次加入分配，重复公告、同一委托的来源归并和状态重读保留原序号。排序和超限时丢弃最早条目都只用序号，不用时钟。
- 工作流子代理只按 `child-status` 记录：`started`/`stopping` 视为运行中，`stopped` 移除。带 `parentWorkflowRunId` 或 `mode: "workflow"` 的作业不再从 `status.json` 派生 chip，避免与工作流子代理重复计数。
- 后台作业：`async-started` 记下 `id`、`asyncDir`、`mode`、`agent`；`jobs-changed`（250ms 合并）与作业运行期间每秒最多一次时重读 `status.json`，把 `steps[]` 中 `status: "running"` 的条目转成 chip（chain 因此只显示当前步，parallel 显示整组）。`async-complete`、作业进入终态或进程关闭时整条移除。
- 后台作业若在 `status.json` 里带 `nestedChildren`（及各层 `children`），递归展平；只显示有 `id` 和 `agent`、且 `state` 为 `running` 的委托，用 `${jobId}:nested:${id}` 去重，与普通步骤共用名单上限，作业结束时一同清空。**这一段目前是前向兼容**：pi-subagents 0.90.0 的运行器把嵌套记录写进独立的 nested-run 事件注册表，由它自己的投影函数合并，并不写进作业的 `status.json`，所以当前实际只能看到作业自身的顶层步骤（见“已知限制”）。
- 读取失败、必要的作业字段缺失或格式不认识：该作业不产生 chip，只写 stderr，不影响会话。
- 名单上限 20 条（超出丢最旧），名字截断 40 字符；事件处理包在 `try/catch` 里；不得启动模型轮次、不得写会话文件。
- 订阅句柄与现有 `subagent:async-started` 一起在 `session_start` 建立、`session_shutdown` 释放，`/reload` 后重新绑定（沿用现有 `release` 模式）。`pi-subagents` 未安装或版本更老时名单保持为空。

### 2. 私有通道：在保活帧里附带名单

- 帧格式向后兼容地扩展：`{ version: 1, status?, agents?: [{ id, agent, label? }] }`；`agents` 缺省视为空。
- 取状态请求与回复沿用现有 `{ version: 1, id }`，回复帧带同一份 `agents`，回收复核看到的是同一份数据。
- 变化时立即上报；“变化”按 `status + 序列化后的 agents` 判定（现有实现只按 `status` 去重，必须一并改，否则只有名字变化时会丢帧）。保留 1 秒定时帧作兜底，名单清空时也发一帧。
- 老服务端忽略 `agents`，新服务端把缺失当空，双方互不报错。

### 3. 通道生命周期：与空闲回收解耦

现在 fd 3 只在启用空闲回收时建立（`protectBackgroundWork: true` 时没有通道）。子代理提示不能受这个开关影响：

- 会话进程一律建立 fd 3 并设置 `M_PI_LIVENESS_FD`，`PiLiveness` 一律创建；`titleOnly` 进程维持现状不建立。
- 回收判断继续由 `sweepOnce` 开头的 `config.protectBackgroundWork` 早退与既有 `canCheck` 控制，行为不变。
- 通道建立失败（fd 3 不可用）时 helper 只写一行 stderr，前端不显示提示，不产生错误 UI。

### 4. 服务端：并入会话状态

- `src/server/rpc/liveness.ts`：先校验 v1 信封（若有 `id` 须为安全整数，若有 `status` 须为 `idle`、`busy` 或 `unknown`），再解析并逐项校验 `agents`（数组、字符串 id/agent、可选 label、条数上限）；只有合法信封缺省 `agents` 才视为空。名单变化时通知回调，非法帧不覆盖上一份有效名单。
- `src/server/sessions/manager.ts`：
  - 进程打开时把 `proc.liveness.onAgents` 绑到该会话；回调核对 `session.proc === proc` 后写入 `session.subagents` 并 `emitOps(session, true)`，让 V2 补丁把新名单推给已订阅的页面。
  - `snapshotState` 增加 `subagents: session.subagents`（默认 `[]`）。
  - 进程退出、关闭、重开、会话移除时清空。
  - `src/server/ws/hub.ts` 的侧栏摘要与 `contextUsage` 一样剔除 `subagents`；`sessionUpdate` 的显式字段列表不加这个字段。
- 共享类型：`SubagentInfo { id: string; agent: string; label?: string }`，`SessionState` 增加可选字段 `subagents?: SubagentInfo[]`。

### 5. 前端：输入区上方的 chips 行

- 新增 `client/src/components/SubagentActivity.tsx`，由 `ChatView` 放进输入区容器、`Composer` 之上（内容列宽与输入框对齐）。
- 形态（已与用户确认）：

  ```
  ● 2 个运行中  [explorer] [reviewer]
  ● 6 个运行中  [explorer] [reviewer] [builder] [+3]
  ```

  - 第一个 chip 固定是计数（`● N 个运行中`），任何宽度下都不被截断。
  - chip 文字默认是 agent 名；同一个 agent 名出现多次时，在这些 chip 上追加 `· label` 区分（例如 `explorer · 验收清单`），避免 5 个一模一样的 `explorer`。没有 label 时退化为 `agent` + 序号（`explorer 2`）。
  - 名字按到达顺序排列；宽度不够时保留放得下的若干个，其余合并为 `+N`。
  - 点 `+N`：原地展开成换行的全部名字，出现 `收起`；再点收起。展开状态属于组件，切换会话或会话关闭时复位。收起态固定一行。
  - 列表为空或字段缺失时整条不渲染。
- 可见数量按实际渲染宽度测量（`ResizeObserver` + 逐次收缩），不写死“最多 3 个”。
- 无障碍：计数 chip 用 `role="status"` 并带 `aria-label`（“N 个子代理运行中：explorer、reviewer”）；`+N` 带 `aria-expanded`；chip 的 `title` 是完整名字。配色、字号、圆角取 IDEA Dark 现有变量。
- 移动端同一组件：名字超长时 chip 内省略，`+N` 始终可见；不引入横向滚动。

### 6. 状态与失败处理

| 情况 | 表现 |
| --- | --- |
| 没有子代理在跑 | 整条隐藏 |
| 子代理结束 | 下一次帧移除对应 chip |
| 主回复结束、后台仍在跑 | 提示保持；切到别的会话再切回时从快照恢复 |
| 后台作业开始 | 事件到达即记名；作业当前步骤最多延迟约 5 秒（`jobs-changed` 由父进程轮询，macOS 上 5 秒一次），链式作业换步同样在这个窗口内 |
| 进程被回收或关闭 | 服务端发送不经过补丁队列的 `process-closed` 失效；客户端清空旧名单，保留对话 |
| 视图失效、未确认或标签页被接管 | 隐藏运行提示，保留已有对话；权威快照恢复当前名单 |
| `/reload` | 前台子代理此时必然不存在（运行中 `/reload` 置灰）；后台作业在 reload 后不再有历史事件，提示会消失直到该作业下一次事件，属于已知限制（见下） |
| pi-subagents 未安装 / 事件接口变化 | 名单为空，提示不出现，不报错；真实 pi 冒烟里加一条“事件确实收到”的探针 |
| 旧服务端 / 旧 helper | 各自忽略或缺失字段，不影响对话与现有保活 |

已知限制：子代理名单不落盘，`/reload`（或进程重启）后无法重建名单。pi-subagents 明确说明事件不重放；重建需要扫描它位于系统临时目录、作用域由环境变量决定的作业目录。当前列为可选的后续增补，不在本次范围。

已知限制：后台子代理内部再派生的委托（嵌套一层以上）不计入名单。它在 pi-subagents 0.90.0 里只有独立的 nested-run 事件注册表可用，作业的 `status.json` 不含嵌套名单；要覆盖就得复刻上游的投影逻辑或解析事件注册表，这与“只读 `status.json` 展示字段”的约束冲突。因此当前名单覆盖：前台委派、工作流子代理、后台作业自身的步骤；嵌套委托再深一层时少计，但不误报。若上游把嵌套名单写进 `status.json`，本文档预置的展平逻辑会自动生效。

## 测试与验收

单元与集成：

1. helper tracker：喂入 lifecycle、child-status（含只有 `label`、只有 `childId`、重复 `started`）、async 作业与 `status.json`（含无法解析、终态、chain 换步、parallel 整组），断言 fd 3 帧里的 `agents` 增删、去重与上限；fd 3 不可用时不起作用（扩充 `tests/liveness-fd.test.ts`）。
2. `PiLiveness`：解析合法帧、非法帧忽略、缺失 `agents` 视为空、回复帧与主动帧同等处理、只有名单变化也上报。
3. `session-manager`：假 pi 从 fd 3 推帧 → 快照 `state.subagents` 正确、订阅方收到 `state.patch`；进程退出后清空；`protectBackgroundWork: true` 时提示仍工作。
4. 前端：空列表不渲染；2 个名字；同名 agent 加 label 区分；窄宽度出现 `+N` 且点开/收起；会话切换后展开状态复位（`tests/client/`）。

端到端（假 pi 场景）：聊天页在子代理运行期间显示 chips，结束后消失；手机视口下 `+N` 可点开。

验收：

1. 前台单个委派运行中显示 `1 个运行中 · explorer`，结束即消失。
2. 前台并行两个子代理显示两个名字；重复的 `started` 事件不重复计数。
3. 后台工作流：主回复结束后提示仍在，切走再回来仍在，子代理结束后消失。
4. 后台 `async: true` 的 single、chain、parallel 作业：各显示一个 / 当前步 / 整组名字；chain 换步后 5 秒内更新。
5. 330px 窄屏 5 个名字时显示 `+N`，点开可见全部；收起态输入区高度不变。
6. 空闲回收或关闭会话后提示消失；重开后不显示旧名字。
7. 未安装 pi-subagents 时不出现提示，控制台无报错。

## 留给实现者的空间

- `+N` 的测量策略（逐次收缩 vs 先量后放）、展开动画与过渡时长。
- chip 的内边距与名字截断宽度；沿用 IDEA Dark 现有 chip 观感即可。
- 名单上限与截断长度（建议 20 条 / 40 字符）。
- `status.json` 重读的节流细节（`jobs-changed` 合并窗口、每秒上限的具体实现）。
- 是否把“停止中”的子代理单独标注（当前按运行中处理）。
