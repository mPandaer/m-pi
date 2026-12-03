# 真实 pi 契约探测记录

本文记录 `scripts/pi-contract.ts` 在真实服务器 pi 上的探测结果、与适配层的差异以及修正结论。协议信封修正（`e656d2f`）、事件负载修正（`e449cbf`）与 provider 错误生命周期修正（`f07ffd7`）之后，服务器探测为 `ok: true`、`missing: []`。探测只创建临时项目与临时数据库，不覆盖 `HOME`，不修改 `~/.pi/agent` 配置；pi 自己创建的会话文件保留在服务账户的 `~/.pi/agent/sessions` 下，可按需手动清理。

- 探测时间：2026-11-28
- 服务器：`lwh@server.local.com`，工作副本 `/opt/m-pi`
- Node：`v24.21.0`（`/home/lwh/.nvm/versions/node/v24.21.0/bin/node`）
- pi：`/home/lwh/.pi/agent/bin/pi`，版本 `1.7.0`
- 本机复核：macOS，pi `1.7.0`，结果与服务器一致

## 结论摘要

### 修正前（历史记录）

**当时适配层的 RPC 协议与真实 pi 不兼容，探测无法通过。** 真实 pi 的 RPC 命令/响应使用 `type` 字段分派，而 `src/server/rpc/client.ts` 发送 `method` + `params`、解析 `result`。真实 pi 对应用发出的每条命令都返回：

```json
{"id":1,"type":"response","success":false,"error":"Unknown command: undefined"}
```

因此 `createSessionManager().create()` 在 `readState` 阶段即失败，`getModelState`、`get_commands`、`get_entries`、`export_html` 均无法验证。这不是字段级差异，而是协议信封差异。

### 修正后（2026-11-28，commits `e656d2f`、`e449cbf`、`f07ffd7`）

`src/server/rpc/client.ts` 已改为真实 pi 的信封：发送 `{id, type, ...fields}`，解析 `{type:"response", command, success, data|error}`；`extension_ui_response` 通过不期待响应的写入发送。事件层按真实 pi 1.7 的嵌套 `assistantMessageEvent` 消费增量与 `message_end` 的完整 content 块；provider 错误在 `agent_settled` 后仍保留并持久化 `lastError`。在真实 pi 1.7.0 上重跑 `scripts/pi-contract.ts`，结果 `ok: true`、`missing: []`，`get_state` / `get_commands` / `get_available_models` / `get_entries` / `export_html` 均返回预期形状；`--prompt` 流式调用返回 `deltaSeen: true`、`assistantText: "pong"`、`completed: true`。

## 实测协议形状

以下为在服务器上用 `pi --mode rpc --no-session --no-extensions --no-context-files --offline` 直接发送原始 JSONL 得到的结果（省略无关字段与本地路径）。

### 命令信封

真实 pi 接受：

```json
{"id":1,"type":"get_state"}
{"id":2,"type":"get_commands"}
```

修正后（`e656d2f`）应用发送相同形状：`{id, type, ...fields}`，字段平铺，不再包 `params`。

历史记录：修正前应用发送 `{"id":1,"method":"get_state","params":{...}}`，被 pi 拒绝为 `Unknown command: undefined`。已核对 1.4.0、1.6.0、1.7.0 的发布包，`rpc-mode` 均使用 `command.type`（`command.method` 出现 0 次），因此旧的 `method` 协议在任何目标版本上都不成立。

### 响应信封

真实响应：

```json
{"id":1,"type":"response","command":"get_state","success":true,"data":{...}}
{"id":2,"type":"response","success":false,"error":"..."}
```

修正后应用按 `success` 解包：成功时 resolve `data`，失败时 reject `error`；无 id 的解析失败响应也会被识别。

历史记录：修正前应用期待 `{"id":N,"result":...}` 或 `{"id":N,"error":"..."}`，与实际响应不匹配。

### `get_state`

实测（服务器，已裁剪）：

```json
{
  "model": {
    "id": "claude-opus-5-5",
    "name": "Claude Opus 5.5",
    "provider": "anthropic",
    "reasoning": true,
    "contextWindow": 1000000
  },
  "thinkingLevel": "medium",
  "isStreaming": false,
  "isCompacting": false,
  "sessionFile": "...",
  "sessionId": "...",
  "sessionName": "...",
  "autoCompactionEnabled": true,
  "messageCount": 0,
  "pendingMessageCount": 0
}
```

要点：当前模型用 `model.id`，不是 `modelId`。`thinkingLevel` 字段与适配层一致；`sessionFile` 可能缺失。

### `get_available_models`

```json
{"models":[{"id":"gpt-6.1-sol","name":"gpt-6.1-sol","provider":"cliproxyapi","reasoning":true,...}]}
```

模型 ID 在 `id`，`provider` 在顶层。当前 `fetchModels` 已同时接受 `id`/`modelId`，这一项无需修改。

### `get_available_thinking_levels`

```json
{"levels":["low","medium","high","xhigh","max"]}
```

与当前适配层一致。

### `get_commands`

```json
{
  "commands": [
    {
      "name": "pause",
      "description": "...",
      "source": "extension",
      "sourceInfo": {
        "path": "...",
        "source": "npm:@router-for-me/pi-cliproxyapi-provider",
        "scope": "user",
        "origin": "package"
      }
    }
  ]
}
```

要点：`source` 取值与适配层一致；`sourceInfo` 没有 `tag`，`sourceTag` 会一直缺失；`argumentHint` 不在 RPC 返回里，当前仍按 prompt 模板文件 frontmatter 读取（`sourceInfo.path` 存在，可继续工作）。

### `get_entries`

```json
{
  "entries": [
    {"type": "model_change", "id": "33d57514", "parentId": null, ...}
  ],
  "leafId": "..."
}
```

与当前 `readHistory` 的 `{entries, leafId}` 解析一致，`leafId` 存在。注意新会话的条目多为 `model_change`/会话元数据，`entriesToChat` 会过滤掉，因此新建会话的聊天 `entries.length` 为 0。

### `export_html`

真实命令参数是 `outputPath`：

```json
{"id":1,"type":"export_html","outputPath":"/tmp/x.html"}
```

响应为 `data.path`（`{"path":"..."}`）。修正后应用发送 `{type:"export_html", outputPath}` 并由客户端解包 `data.path`；`manager.exportHtml` 仍保留 `{path}`、`{content}` 与直接 HTML 字符串三种返回兼容。`manager.exportHtmlWithSource` 同时返回 `source: "pi" | "local"`，探测以此区分真实 pi 导出与服务端本地渲染兜底：`source: "local"` 时记入 `missing: ["export.source"]`，避免把兜底文件误判为 pi 导出成功。

真实 pi 对没有任何消息的会话会拒绝导出：`export_html` 返回 `Nothing to export yet - start a conversation first`。因此探测在导出前发送一条极短探测消息，等待 pi 创建会话文件后立即中止，再重新打开会话执行导出；这条消息不用于校验模型输出。导出完成后探测会删除返回的临时 HTML 文件。

### 事件

真实 pi 事件继承自 `AgentSessionEvent`；事件名（`agent_start`、`agent_settled`、`message_start/update/end`、`tool_execution_*`、`entry_appended`、`session_info_changed`、`compaction_*` 等）与 `src/server/sessions/events.ts` 消费的名称一致，但 `message_*` 的负载形状与最初实现不同：

- `message_start` / `message_end` 只带 `{type, message}`，消息本身没有 `id`；普通用户消息的 `message_end` 先于 JSONL 追加，pi 1.7.0 不为这次追加发 `entry_appended`。持久条目可以通过原始 `message.timestamp` 和完整内容对齐。
- `message_update` 为 `{type, usage, assistantMessageEvent:{type:"text_delta"|"thinking_delta"|"toolcall_*"|"text_end"|"thinking_end"|..., contentIndex, delta|content|toolCall}}`，没有顶层 `messageId` / `contentIndex` / `delta` / `type:"thinking"`；
- `text_end` / `thinking_end` / `toolcall_end` 是嵌套事件，不是顶层会话事件。

`events.ts` 已为当前 assistant 消息生成合成 id：`message_start` 建立、delta 追加、`message_end.message` 用完整 content 块权威替换；`thinking` 块归入 `ChatEntry.thinking`，reopen 时 `entriesToChat` 也从 content 块恢复。fake pi 与 e2e 场景已同步为嵌套形状，并有回归测试覆盖实时渲染与 reopen。

## 适配层差异表

| 项目 | 修正前适配层（历史） | 真实 pi 1.6/1.7 | 修正后 |
| --- | --- | --- | --- |
| 命令分派 | `method` + `params` | `type` + 平铺字段 | 已改为 `type`（`e656d2f`） |
| 响应解析 | `result` / `error` | `{type:"response", command, success, data\|error}` | 已解包 `data` / 按 `error` 拒绝 |
| `get_state.model` | `provider` + `modelId` | `provider` + `id`（可选 `name`） | `normalizeModelState` 同时接受 `id`/`modelId`，`name` → `label` |
| `get_available_models` | `id` 或 `modelId` | `id` + `provider`/`name` | 一致 |
| `get_available_thinking_levels` | `{levels}` | `{levels}` | 一致 |
| `get_commands` | `sourceInfo.tag`、`argumentHint` | 无 `tag`；`argumentHint` 在模板文件 | `sourceTag` 缺失（无影响）；`argumentHint` 仍从 `sourceInfo.path` 读取 |
| `get_entries` | `{entries, leafId}` | `{entries, leafId}` | 一致；`leafId` 缺失时保留 `fallbackLeafId` 与平面顺序回退 |
| `export_html` 参数 | `params.path` | `outputPath` | 已改为 `outputPath` |
| `export_html` 返回 | `{path}` | `{path}` | `{path}`/`{content}`/直接字符串均兼容 |

## 本任务已做的适配

1. `src/server/sessions/manager.ts` 导出 `normalizeModelState(raw)`：
   - 缺失/非法字段降级为 `null` / `[]`；
   - 模型 ID 同时接受 `modelId` 与真实 pi 的 `id`；
   - `getModelState` 改为使用它。
2. `manager.exportHtml` 的返回值兼容 `{path}`、`{content}` 与直接 HTML 字符串；协议修正后发送参数只带真实 pi 的 `outputPath`。
3. 新增 `tests/pi-contract-shape.test.ts` 作为上述行为的回归基线。

上述为探测当时的字段级适配；当时未改变协议信封。随后完成了协议信封修正（`e656d2f`）、真实事件负载消费（`e449cbf`，嵌套 `assistantMessageEvent`、`message_end` 完整 content 块、thinking 恢复）与 provider 错误生命周期修正（`f07ffd7`，`agent_settled` 不再清空错误并持久化 `lastError`），原阻塞已解除。

## 已验证项（修正后）

2026-11-28 在真实 pi 1.7.0 上重跑 `scripts/pi-contract.ts`（服务器 `/opt/m-pi`，先 rsync 当前 worktree 并 `npm run build`）：退出码 0，`ok: true`、`piVersion: "1.7.0"`、`missing: []`。实际观察：

- `getModelState.current = { provider: "cliproxyapi", modelId: "deepseek-flash", label: "deepseek-flash" }`；`thinkingLevels = ["low","medium","high","xhigh","max"]`，`currentThinkingLevel = "medium"`；
- `refreshCommands` 返回 6 个 extension 命令（`pause`、`continue`、`fast`、`cliproxyapi-refresh`、`llama`、`mcp`），`argumentHint` 均为 `null`（无 prompt 模板可读）；
- 快照 `state.error = null`，`status = "completed-read"`；新会话 `entries = 0` 属预期（`entriesToChat` 过滤 `model_change` 等元数据），`get_entries` 的 `{entries, leafId}` 形状已在原始探测中确认；
- `exportHtml` 返回 `/tmp/m-pi-export-...html`，文件存在，`source: "pi"`（不是本地兜底）；探测结束后该临时文件已删除；
- `--prompt` 模式的真实流式调用：`deltaSeen: true`、`assistantText: "pong"`、`completed: true`（2026-11-28 实测）。若模型不可用，报告会带 `streaming.error` 且 `missing` 含 `streaming.*`，不会声称通过。

## 后台工作流保活与退出证明（2026-11-30）

使用 Pi `1.7.0`、pi-subagents `0.90.0` 和 Node `24.21.0`。每次启动使用独立的临时 agent 目录和 `PI_SUBAGENTS_TEMP_ROOT`。显式加载已安装的扩展 bundle 和临时探针扩展。假模型服务仅监听回环地址。探针通过本地 fd 3 接收控制指令，将结构化结果经 `extension_ui_request` 的 `method: "setStatus"`、`statusKey` 和 `statusText` 输出到 RPC stdout。父进程探测未发送 `prompt`。工作流结束后唤醒父会话使用同一个假模型服务。

| 场景 | 观察结果 |
| --- | --- |
| 真实注册和两步工作流 | helper 在扩展入口初始化注册表，pi-subagents 在 `session_start` 注册 `isActive`。同一个 Pi 进程在主会话 `isIdle() === true` 时报告后台工作活动。采样覆盖排队、第一步完成到第二步运行之间、两步已完成但仍待交付的阶段。随后观测到 `isActive === false` 且主会话唤醒轮次仍在运行。两个状态都回到空闲后探测结束。 |
| 空闲报告后工作流启动，再发送 stdin EOF | 注册表已变为 active 时，EOF 仍触发 `session_shutdown`，回执记为 `runtime-replaced`。 |
| 调用 `ctx.shutdown()` 后有新工作 | 提交关闭前以微任务注册一个活动来源。注册表显示该来源 active，Pi 仍触发 `session_shutdown`。该入口只等待 Pi 自身的空闲条件。两个关闭实验都以进入 shutdown 为观察点，等待窗口内未观察到自然退出，探针随后负责清理。 |
| 单个子代理超时 | `runs.all()` 的子步骤 `timeoutMs: 3000` 返回 `terminalOutcome: {state: "partial", reason: "timeout"}`。脚本在收到超时结果后立即查询 `runs.status(runId)`，该次结构化输出缺少退出证明，扩展事件 `subagent:process-terminal`、目标 RPC `status` 的 `details.lifecycleStatus.processTerminal` 和该运行的 `process-terminal.json` 记录了相同的 `runId`、`runnerProcessInstanceId` 和 `state: "observed"`。该证明记录 runner 的 `close` 事件。 |
| 整个工作流截止 | 扩展 RPC `spawn` 的 `params.timeoutMs: 3000` 产生 `workflow.failureKind: "timeout"`。假模型记录一次子代理请求，第二步未启动。 |

这组测试直接运行 Pi RPC。当前两个已验证的关闭入口均无法把活跃判断和实际关闭合在一起。工作流沙箱没有经验证的退出证明读取入口，暂按手动接续处理。

### M‑PI 后台活跃感知回收验收

用 `M_PI_SUBAGENTS_BUNDLE=/绝对路径/pi-subagents/bundle/index.js npx tsx scripts/smoke-pi-background.ts` 运行隔离冒烟。`M_PI_PI_PATH` 可指定 Pi 可执行文件的绝对路径。测试使用临时 HOME、agent 目录、项目、SQLite 和回环假模型。实测 Pi `1.7.0`、pi-subagents `0.90.0`。

- 开启保护后，从已认证的 WebSocket 发起主轮次。主轮次结束后断开连接并触发空闲阈值及进程上限。两个子步骤在同一父 Pi 下完成，结果写入父 JSONL，重连后通过 V2 Snapshot 读到；显式关闭使父 Pi 退出。
- 默认配置下，helper 用独立的 fd 3 发送 `{"version":1,"status":"idle"}` 一类状态消息。回收前服务端发送带 `id` 的请求，helper 即时采样并原样带回 `id`。服务端最多等 500 毫秒。这个通道不产生 RPC 事件或模型轮次。
- 默认配置下，先执行 `/reload` 再启动工作流。超出进程上限时回收空闲会话，保留后台工作流所在的父 Pi。第二步运行和父会话处理结果时再次触发空闲扫描，父 Pi 均保留。结果送达后，父 Pi 在重新累计的空闲时间超过阈值时退出。早期未探测后台状态的对照组曾在第一步运行期间被回收，回执标记 `runtime-replaced`。
- `redispatch` 场景用真实 Pi 和 pi-subagents 执行两次独立的 `subagent` 工具调用。浏览器断开后，第一个子代理的完成通知唤醒父会话。回环假模型收到通知中的交接标记后才发出第二次调用。实测两次调用由同一父 Pi 进程派发，第二个结果写回原会话。两次子代理运行期间和父会话处理结果时触发回收扫描均保留该进程，结果处理完成后才按空闲超时回收。
- 子代理超时与工作流截止复测均通过。单步超时保留结构化结果。脚本在收到超时结果后立即查询时，返回值缺少退出证明。扩展侧单独确认了对应 runner 的退出。本次冒烟未验证宿主观察退出之后的脚本查询。工作流截止时只启动了第一步。

## 后续选项（历史记录，已执行）

1. **扩大范围重写 RPC 客户端（已采用）**：已修改客户端编码/解包、fake pi 与相关测试，并重跑探测。
2. **引入兼容层（未采用）**：真实 pi 只接受 `type`，兼容层价值有限。
3. **更换 pi 构建（未采用）**：1.4.0、1.6.0、1.7.0 均使用 `type` 协议。

## 临时文件与清理

探测脚本在 `os.tmpdir()` 下创建 `m-pi-contract-*` 临时项目/数据库并在 `finally` 中删除。pi 创建的会话文件位于服务账户的 `~/.pi/agent/sessions`，不会自动删除；需要时可按创建时间手动清理。

## 对话分支验收

对话分支以隔离冒烟和假 pi 端到端测试验证，真实 provider 的停止和重开待验证。详见 [对话分支验收](acceptance.md#7-对话优化与阅读锚点验收2026-11-29)。

### 重开时的启动扩展交互

启动回放只用 `get_entries` 回执前的消息对齐历史。同一运行边界内，角色、内容、终止原因和数值 `message.timestamp` 完全一致且归属唯一时，才用历史条目替代该条回放。证据不足时保留回放消息并记诊断。对齐后的历史轮次保留原状态。历史工具缺少结果时，只有同轮次、调用 ID 唯一的实际执行事件才能恢复执行中状态。

重建期间收到的扩展请求在权威快照中交付。pi 1.7.0 的 RPC 实现先等待 `session_start` 处理器结束，再绑定 stdin。若启动处理器本身阻塞等待 `ctx.ui.confirm()` 等交互，RPC 不能在初始化阶段处理回复或返回历史。这条路径是已知的上游限制，假 pi 的重建请求用例只覆盖可完成初始化的进程。
