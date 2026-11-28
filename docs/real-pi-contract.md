# 真实 pi 契约探测记录

本文记录 `scripts/pi-contract.ts` 在真实服务器 pi 上的探测结果、与当前适配层的差异，以及需要后续决策的事项。探测只创建临时项目与临时数据库，不覆盖 `HOME`，不修改 `~/.pi/agent` 配置；pi 自己创建的会话文件保留在服务账户的 `~/.pi/agent/sessions` 下，可按需手动清理。

- 探测时间：2026-11-28
- 服务器：`lwh@server.local.com`，工作副本 `/opt/m-pi`
- Node：`v24.21.0`（`/home/lwh/.nvm/versions/node/v24.21.0/bin/node`）
- pi：`/home/lwh/.pi/agent/bin/pi`，版本 `1.7.0`
- 本机复核：macOS，pi `1.7.0`，结果与服务器一致

## 结论摘要

**当前适配层的 RPC 协议与真实 pi 不兼容，探测无法通过。** 真实 pi 的 RPC 命令/响应使用 `type` 字段分派，而 `src/server/rpc/client.ts` 发送 `method` + `params`、解析 `result`。真实 pi 对应用发出的每条命令都返回：

```json
{"id":1,"type":"response","success":false,"error":"Unknown command: undefined"}
```

因此 `createSessionManager().create()` 在 `readState` 阶段即失败，`getModelState`、`get_commands`、`get_entries`、`export_html` 均无法验证。这不是字段级差异，而是协议信封差异，修复会触及 `src/server/rpc/client.ts`、`tests/fixtures/fake-pi.mjs` 及大量依赖假 pi 的测试，超出本任务允许修改的文件范围，需要先做范围决策。

## 实测协议形状

以下为在服务器上用 `pi --mode rpc --no-session --no-extensions --no-context-files --offline` 直接发送原始 JSONL 得到的结果（省略无关字段与本地路径）。

### 命令信封

真实 pi 接受：

```json
{"id":1,"type":"get_state"}
{"id":2,"type":"get_commands"}
```

应用当前发送：

```json
{"id":1,"method":"get_state","params":{...}}
```

后者被拒绝为 `Unknown command: undefined`。已核对 pi `1.6.0` 的发布包，其 `rpc-mode` 同样使用 `command.type`（`command.method` 出现 0 次），因此这不是 1.7 的回归，应用当前的 `method` 协议在任何目标版本上都不成立。

### 响应信封

真实响应：

```json
{"id":1,"type":"response","command":"get_state","success":true,"data":{...}}
{"id":2,"type":"response","success":false,"error":"..."}
```

应用当前期待 `{"id":N,"result":...}` 或 `{"id":N,"error":"..."}`。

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

响应为 `data.path`（`{"path":"..."}`）。应用当前发送 `params.path`，协议修正后应改为 `outputPath`；返回值的 `{path}` 解析本身兼容。

### 事件

真实 pi 事件继承自 `AgentSessionEvent`，事件名（`agent_start`、`agent_settled`、`message_start/update/end`、`tool_execution_*`、`entry_appended`、`session_info_changed`、`compaction_*` 等）与 `src/server/sessions/events.ts` 消费的名称基本一致；`message_update` 内层是 `assistantMessageEvent`，顶层 `text_end`/`thinking_end`/`toolcall_end` 是否存在需在协议修正后实测。事件层暂未发现阻塞性差异。

## 适配层差异表

| 项目 | 当前适配层 | 真实 pi 1.6/1.7 | 影响 |
| --- | --- | --- | --- |
| 命令分派 | `method` + `params` | `type` + 平铺字段 | 所有命令被拒绝，阻塞 |
| 响应解析 | `result` / `error` | `data` / `error`，带 `success`、`command` | 无法取到结果 |
| `get_state.model` | `provider` + `modelId` | `provider` + `id` | 已在本任务归一化 |
| `get_available_models` | `id` 或 `modelId` | `id` | 已兼容 |
| `get_available_thinking_levels` | `{levels}` | `{levels}` | 一致 |
| `get_commands` | `sourceInfo.tag`、`argumentHint` | 无 `tag`；`argumentHint` 在模板文件 | `sourceTag` 缺失；`argumentHint` 仍可读 |
| `get_entries` | `{entries, leafId}` | `{entries, leafId}` | 一致 |
| `export_html` 参数 | `params.path` | `outputPath` | 修正协议后需改 |
| `export_html` 返回 | `{path}` | `{path}` | 一致 |

## 本任务已做的适配

1. `src/server/sessions/manager.ts` 导出 `normalizeModelState(raw)`：
   - 缺失/非法字段降级为 `null` / `[]`；
   - 模型 ID 同时接受 `modelId` 与真实 pi 的 `id`；
   - `getModelState` 改为使用它。
2. `manager.exportHtml` 的返回值兼容 `{path}`、`{content}` 与直接 HTML 字符串；发送参数同时带 `path` 与真实 pi 的 `outputPath`（协议修正后可直接工作）。
3. 新增 `tests/pi-contract-shape.test.ts` 作为上述行为的回归基线。

这些改动不改变协议信封，因此不能解除当前阻塞。

## 未验证项

协议信封不兼容导致以下内容未能在真实 pi 上验证，需在修正客户端后重跑：

- `getModelState` 的真实取值（model/current/thinkingLevels）；
- `refreshCommands` 的真实命令表与 `argumentHint`；
- 快照 `state` 与历史 `entries`/`leafId`；
- `exportHtml` 真实路径。

## 后续选项（需决策）

1. **扩大范围重写 RPC 客户端（推荐）**：修改 `src/server/rpc/client.ts` 的命令编码与响应解包，更新 `tests/fixtures/fake-pi.mjs` 与相关测试，再运行本探测与 Task 4 冒烟。影响面较大但路径明确。
2. **引入兼容层**：在客户端内部同时识别两种信封。真实 pi 仍只接受 `type`，因此最终仍需发送 `type`，兼容层只剩响应侧意义，价值有限。
3. **更换目标的 pi 构建**：已核对 1.4.0、1.6.0、1.7.0 均使用 `type` 协议，不存在可直接匹配当前 `method` 协议的目标版本。

## 临时文件与清理

探测脚本在 `os.tmpdir()` 下创建 `m-pi-contract-*` 临时项目/数据库并在 `finally` 中删除。pi 创建的会话文件位于服务账户的 `~/.pi/agent/sessions`，不会自动删除；需要时可按创建时间手动清理。
