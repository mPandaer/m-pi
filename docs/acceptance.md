# m-pi V1 验收清单

日期：2026-11-28
对应范围：V1 spec 第 2.3 节交付标准与第 5.12 节手工验收清单
部署方式：见 [deploy.md](deploy.md)

本文既是可重复执行的手工验收步骤，也是本次在真实服务器上的结果记录。每条包含前置条件、操作步骤、预期结果、实际结果与证据/命令。**失败或无法执行的条目必须如实记录，不能改写为通过。**

## 0. 验收环境

| 项 | 值 |
| --- | --- |
| 服务器 | `lwh@server.local.com`（systemd 259） |
| 服务账户 | `lwh`（普通账户，非 root） |
| Node | `/home/lwh/.nvm/versions/node/v24.21.0/bin/node`（v24.21.0） |
| pi | `/home/lwh/.pi/agent/bin/pi`（1.7.0，已完成 provider 配置） |
| 部署目录 | `/opt/m-pi`（非 git 仓库，由 rsync 同步） |
| 配置 | `/home/lwh/.config/m-pi/config.json`（权限 600） |
| 监听 | 验收期 `127.0.0.1:8787`（通过 `ssh -L 18787:127.0.0.1:8787` 隧道访问）；验收后改为 `0.0.0.0:8787` |
| 数据 | `/home/lwh/.local/state/m-pi/m-pi.db`（SQLite/WAL） |
| 验收项目 | `/home/lwh/m-pi-accept-alpha`（信任，含验收扩展与模板）、`/home/lwh/m-pi-accept-beta`（验收后已删除） |

验收使用一次性的普通口令（由部署者保存在私有记录中，不写入本文）。

**验收残留物清理（已完成）**：验收结束后已删除两个验收项目及其 4 条会话元数据、项目目录、alpha 下的 `.pi` 验收 fixture，以及 `~/.pi/agent/sessions` 中对应的验收会话目录与 `--tmp-m-pi-contract-*` 探针残留；数据库项目/会话计数为 0。`host` 已从 `127.0.0.1` 改为 `0.0.0.0`，启动日志会提示“口令是唯一防线”（未启用 TLS，也没有 VPN 绑定作为边界）。验收口令按部署者决定保留，未轮换。

## 1. 结果总览

| # | 条目 | 结果 |
| --- | --- | --- |
| 1 | 两个项目、各两个会话同时运行并正确显示状态 | PASS |
| 2 | 后台完成：左栏变黄、标题加粗、页面标题未读数 | PASS |
| 3 | 点开未读变已读，刷新后仍已读 | PASS |
| 4 | 运行中关闭浏览器再打开，会话继续且看到最新进度 | PASS |
| 5 | 运行中重启服务：标记“上次运行被中断”，对话完整，不自动重发 | PASS（修复后） |
| 6 | 扩展 confirm 模态出现，选择后 pi 继续 | PASS（confirm 真机；select/input/editor 单测） |
| 7 | 切换模型和思考级别：下一轮生效，重开会话后保持 | PASS |
| 8 | 终端 `pi --resume` 能看到控制台会话，服务停止后可在终端继续 | PASS |
| 9 | 被 `handled` 的扩展命令：不进入运行中，出现系统行 | PASS |
| 10 | 未登录访问页面/API：显示登录页或拒绝 | PASS |
| 11 | `/` 命令面板键盘/鼠标可用，`/model` 打开选择器 | PASS |
| 12 | 修改 prompt 模板后 `/reload` 出现新命令；运行中 `/reload` 置灰 | PARTIAL（见条目说明） |
| 13 | 输入 `/settings`：提示 Web 端暂不支持，模型没收到 | PASS |
| 14 | 删除 helper 扩展后重开会话：`/reload` 置灰，其他功能正常 | PASS |

本次验收同时发现并修复了三个真实缺陷（详见第 3 节）：重开会话丢失项目信任参数、优雅退出未保留“上次运行被中断”标记、helper 缺失时会话无法启动（现改为省略 `-e` 继续启动）；另将 systemd `TimeoutStopSec` 从 10s 调到 20s 以覆盖 pi 的关闭序列。条目 12 的浏览器运行中置灰子项记为 PARTIAL（功能禁用已由协议层验证），其余条目通过。

## 2. 逐条验收

### 条目 1：两个项目、各两个会话同时运行并正确显示状态

- **前置条件**：服务已启动并登录；两个项目已添加；pi provider 可用。
- **操作**：
  1. 在 alpha、beta 两个项目下各新建两个会话。
  2. 四个会话同时发送计数任务；观察左栏与 `/api/sessions`。
  3. 用浏览器确认两个项目分组、四个会话行与状态点。
- **预期**：四个会话可同时进入运行中，全部完成后各有完成时间；左栏按项目分组，状态点正确（运行中蓝、已完成未读黄、已完成已读灰）。
- **实际结果**：PASS。2026-11-28 15:25（UTC）四个会话同时处于 `running=true`，随后全部完成并写入 `lastCompletedAt`；每条会话都能读到非空助手回复。浏览器左栏显示 `m-pi-accept-alpha`、`m-pi-accept-beta` 各两个会话，状态标识可读。
- **证据/命令**：
  - 临时 WS 驱动 concurrent（未入库，HTTP + `/ws`）：`PASS 四个会话同时进入运行中 :: a1=true a2=true b1=true b2=true`。
  - `curl -b cookie http://127.0.0.1:8787/api/sessions`。
  - Playwright（经 SSH 隧道）：`PASS 项目 m-pi-accept-alpha 有 2 个会话`、`PASS 项目 m-pi-accept-beta 有 2 个会话`。

### 条目 2：后台完成后的未读提示

- **前置条件**：四个会话已完成；当前查看 alpha 的 A1。
- **操作**：让 beta 的 B2 运行一个较长的计数任务，立即切回 A1，等待 B2 在后台完成。
- **预期**：B2 行状态点变黄（已完成未读），标题加粗；页面标题出现 `(N) m-pi`；beta 项目组显示未读数。
- **实际结果**：PASS。B2 完成时状态为 `completed-unread`；标题计算字重 600（`font-semibold`）；`document.title` 为 `(3) m-pi`；beta 组出现未读徽标。
- **证据/命令**：Playwright（经隧道）：`PASS 后台完成后左栏显示已完成未读`、`PASS 未读标题加粗 :: 600`、`PASS 页面标题出现未读数 :: (3) m-pi`、`PASS 项目组显示未读数`；协议层 `临时 WS 驱动（未入库） unread`。

### 条目 3：点开未读变已读，刷新后仍已读

- **前置条件**：条目 2 产生的未读会话 B2。
- **操作**：点击 B2 行，等待约 1–2 秒；刷新浏览器；重新选中 B2 后检查状态。
- **预期**：点击并渲染后状态点变灰（已完成已读）；刷新后仍为已读。
- **实际结果**：PASS。点击后状态变为 `已完成已读`；刷新后（选中状态由 localStorage 恢复）仍为 `已完成已读`；服务端 `lastReadAt >= lastCompletedAt`。
- **证据/命令**：Playwright：`PASS 点开后变为已完成已读`、`PASS 刷新浏览器后仍为已读`；`临时 WS 驱动（未入库） unread` 中 `PASS 标记已读后 lastReadAt 推进`。

### 条目 4：运行中关闭浏览器再打开

- **前置条件**：会话 B1 空闲。
- **操作**：选中 B1，发送“请回复：浏览器重开测试完成”，立即关闭浏览器页面；等待 3 秒后在同一浏览器上下文重新打开首页并回到 B1。
- **预期**：pi 进程不因浏览器关闭而中断；重新连接后快照包含最新进度/回复。
- **实际结果**：PASS。关闭页面后 pi 继续运行；新页面重连并订阅 B1 后看到助手回复“浏览器重开测试完成”。协议层也验证了：关闭 WebSocket 后会话继续，重连快照 `entries=4` 且包含最新回复。
- **证据/命令**：Playwright：`PASS 重新打开浏览器后看到运行中/已完成的回复`；`临时 WS 驱动（未入库） reconnect`：`PASS 关闭连接后 pi 继续运行，重连快照包含最新回复`。

### 条目 5：运行中重启服务

- **前置条件**：会话 A2 空闲。
- **操作**：向 A2 发送长任务，确认状态为运行中；立即执行 `sudo systemctl restart m-pi`；服务恢复后登录并重新打开 A2。
- **预期**：重启后 A2 标记“上次运行被中断”（已完成未读），对话完整，不自动重发 prompt。
- **实际结果**：PASS（修复后）。重启后 A2 为 `running=false`、`lastError="上次运行被中断"`、`lastCompletedAt` 有值；重新打开后 `entries=12`，原用户消息仍在，快照携带中断错误，没有自动重发。
- **证据/命令**：`临时 WS 驱动（未入库） interrupt`：
  - `PASS 服务重启后重新可访问`
  - `PASS 运行中的会话被标记为上次运行被中断`
  - `PASS 重启后对话完整，用户消息仍在 :: entries=12`
  - `PASS 快照携带中断错误`
- **修复说明**：原先优雅退出会把 `running` 立即写回 0，导致下次启动无法识别中断。现在 `SessionManager.shutdown()` 记下运行中的会话，关闭进程后恢复 `running=1`，交给 `markInterruptedOnStartup()` 标记；新增单元测试覆盖。

### 条目 6：扩展 confirm 模态

- **前置条件**：alpha 项目信任并加载项目扩展（`accept:confirm`）。
- **操作**：在 A1 输入 `/accept:confirm` 发送；在模态中点“确认”。
- **预期**：出现“需要确认”模态，显示扩展消息；回答后 pi 继续，扩展收到 confirmed。
- **实际结果**：PASS（confirm 部分）。模态出现，标题 `m-pi 验收`、正文“确认继续？”；点击确认后模态关闭，对话出现 `confirmed` 系统行（扩展 notify）。本次真实 pi 只演练了 confirm；select / input / editor 与取消没有在真实服务器上逐一点击，改由单元测试按 pi 1.7 的 `extension_ui_response` wire shape 覆盖。
- **证据/命令**：Playwright：`PASS 扩展 confirm 模态出现`、`PASS 确认后 pi 继续并显示 confirmed，模态关闭`；临时 WS 驱动 extension（未入库）中 `PASS 扩展 confirm 弹窗到达`；`tests/extension-responses.test.ts` 用假 pi 断言 confirm/select/input/editor 分别发出 `{type:"extension_ui_response",id,confirmed}` / `{value}`，取消发出 `{cancelled:true}`（单测覆盖 wire shape，非真实 pi 演练）。

### 条目 7：模型与思考级别

- **前置条件**：A1 空闲，pi 已配置多个模型与思考级别。
- **操作**：打开“模型与思考级别”，切换思考级别与模型；关闭后继续一轮对话；刷新浏览器并重新打开选择器；再关闭进程重开会话检查 `GET /api/sessions/:id/model-state`。
- **预期**：切换在下一轮生效；重新打开会话后保持。
- **实际结果**：PASS。浏览器中 `medium → low`、模型索引切换后刷新仍保持；协议层在 `cliproxyapi/deepseek-flash` 与 `deepseek-flash(high)` 之间切换，关闭进程并重新 `subscribe` 后 `current` 与 `currentThinkingLevel` 均保持。
- **证据/命令**：Playwright：`PASS 切换思考级别`、`PASS 切换模型`、`PASS 刷新后思考级别保持`、`PASS 刷新后模型保持`；`临时 WS 驱动（未入库） models`：`PASS 重新打开会话后模型保持`、`PASS 重新打开会话后思考级别保持`。

### 条目 8：终端 `pi --resume` 与停止服务后继续

- **前置条件**：控制台创建的会话 B1 已有对话；服务可停止。
- **操作**：
  1. 在 B1 的项目目录用 PTY 运行 `pi --resume`，查看选择列表。
  2. `sudo systemctl stop m-pi`。
  3. 用同一会话文件运行 `pi --session <sessionFile> -p "只回复：终端继续成功"`。
  4. 重新启动服务，在控制台重新打开 B1。
- **预期**：`--resume` 列表包含控制台创建的会话；服务停止后终端能继续同一会话；控制台重新打开后能看到终端追加的对话。
- **实际结果**：PASS。PTY 抓取到 `只回复：B1 短任务完成`；终端输出 `终端继续成功`；控制台重新打开 B1 后看到该轮对话（JSONL 为唯一事实）。
- **证据/命令**：`临时 WS 驱动（未入库） terminal`：
  - `PASS 终端 pi --resume 能列出控制台创建的会话`
  - `PASS 服务停止后可在终端继续同一会话 :: pi --session <file> -p`
  - `PASS 控制台重新打开后看到终端追加的对话（JSONL 为唯一事实）`

### 条目 9：`handled` 扩展命令

- **前置条件**：信任项目已加载 `accept:handled` 扩展。
- **操作**：在 A1 发送 `/accept:handled`。
- **预期**：pi 以 `disposition: "handled"` 返回；不进入运行中；对话出现系统行；该文本不写入用户消息。
- **实际结果**：PASS。`entries 6 → 8` 出现“命令已处理”系统行；会话保持已完成（`running=false`）；没有 `/accept:handled` 用户消息。
- **证据/命令**：`临时 WS 驱动（未入库） handled`：`PASS handled 命令产生系统行`、`PASS handled 命令不进入运行中`、`PASS handled 命令未作为用户消息写入`。

### 条目 10：未登录访问

- **前置条件**：无 Cookie 的浏览器上下文。
- **操作**：访问 `GET /` 与 `GET /api/projects`。
- **预期**：页面显示登录页（或重定向），API 拒绝。
- **实际结果**：PASS。`GET /api/projects` 返回 `401 {"error":{"code":"unauthorized","message":"请先登录"}}`；无 Cookie 的页面停在登录页（前端 `bootstrapAuth` 收到 401 后进入 anonymous）。说明：V1 的 SPA 外壳 `index.html` 属于公开静态资源（spec 4.7 允许登录页与静态资源公开），未登录不会拿到任何项目/会话数据，也不能建立 `/ws`。
- **证据/命令**：Playwright 匿名上下文：`PASS 未登录 API 返回 401`、`PASS 未登录页面显示登录页`；`curl -w '%{http_code}' http://127.0.0.1:8787/api/projects`。

### 条目 11：`/` 命令面板与 `/model`

- **前置条件**：会话已选中，命令表已加载。
- **操作**：在输入框输入 `/`；检查扩展/模板/应用命令；用键盘选择并打开 `/model`；用鼠标点选一个应用命令。
- **预期**：面板按来源分组，键盘与鼠标都可用；`/model` 打开模型选择器。
- **实际结果**：PASS。面板包含 `/model`、`/accept:confirm`、`/acceptance-one`、`/reload`；`/model` 打开“模型与思考级别”并加载模型列表；鼠标点选 `/session` 显示“会话统计”。真实 pi 返回的命令名不带斜杠，服务端已统一补 `/`（本次修复，见第 3 节）。
- **证据/命令**：Playwright：`PASS 命令面板包含 /model`、`PASS 命令面板包含 /accept:confirm`、`PASS 命令面板包含 /acceptance-one`、`PASS /model 打开模型选择器并加载模型`、`PASS 命令面板支持鼠标点选`；`tests/client/command-palette.test.tsx`、`tests/session-commands.test.ts`。

### 条目 12：修改 prompt 模板后 `/reload`

- **前置条件**：A1 空闲；alpha 项目已有模板 `acceptance-one`。
- **操作**：新增 `.pi/prompts/acceptance-two.md`；在 Web 端执行 `/reload`；在运行中再尝试 `/reload`。
- **预期**：空闲 `/reload` 成功后新命令出现在命令表/面板；运行中 `/reload` 置灰并被拒绝。
- **实际结果**：PARTIAL。`/reload` 返回成功，命令表出现 `/acceptance-two`；运行中快照中 `/reload` 带 `disabledReason="运行中无法重载"`，直接提交返回“会话运行中，无法重载”。浏览器中运行态输入框只读、按钮变为“停止”，因此**无法在运行中从浏览器再次打开面板观察置灰**；该禁用状态已由协议层覆盖，但浏览器子项记为 PARTIAL，不把条目 12 标为完全通过。
- **证据/命令**：`临时 WS 驱动（未入库） reload`：
  - `PASS 空闲时 /reload 执行成功`
  - `PASS /reload 后新模板出现在命令表 :: /acceptance-two`
  - `PASS 运行中 /reload 置灰 :: 运行中无法重载`
  - `PASS 运行中执行 /reload 被拒绝`
- Playwright：`PASS 空闲时 /reload 可用`；运行中浏览器子项记为 PARTIAL（输入框只读，无法在运行中打开面板），同一禁用条件已在 WS 协议层验证。

### 条目 13：`/settings` 拦截

- **前置条件**：A1 空闲。
- **操作**：输入 `/settings` 并发送。
- **预期**：提示“Web 端暂不支持”，不进入运行中，模型没有收到该文本。
- **实际结果**：PASS。前端显示“命令 /settings 在 Web 端暂不支持”；会话保持已完成；`entries` 数量不增加，对话中没有 `/settings`。协议层也验证了服务端 `unsupported-command` 拦截（双层防护）。
- **证据/命令**：Playwright：`PASS /settings 显示 Web 端暂不支持`、`PASS /settings 未进入运行中`；`临时 WS 驱动（未入库） settings`：`PASS /settings 被拦截 :: Web 端暂不支持`、`PASS /settings 未写入对话，模型没有收到`。

### 条目 14：删除 helper 扩展后重开会话

- **前置条件**：已部署的 helper 位于 `/opt/m-pi/extensions/m-pi-helper.js`；服务运行中。
- **操作**：
  1. `mv /opt/m-pi/extensions/m-pi-helper.js /opt/m-pi/extensions/m-pi-helper.js.bak`。
  2. `sudo systemctl restart m-pi`。
  3. 在 Web 端重新打开 A1；检查 `/reload`、命令表与聊天。
  4. 恢复 helper 并再次重启服务。
- **预期**：会话仍能打开和对话；`/reload` 置灰并提示“关闭并重新打开会话”；其他应用/扩展命令与聊天正常。
- **实际结果**：PASS（字面步骤）。helper 文件缺失时服务启动会话**不再传 `-e`**，pi 正常启动；A1 打开后 `entries=8`；`/reload` 的 `disabledReason="helper 未加载，请关闭并重新打开会话"`；`/accept:handled` 扩展命令与 `/model` 应用命令仍在命令表；聊天返回“helper 删除后聊天正常”。恢复 helper 后服务可用。
- **证据/命令**：
  - `临时 WS 驱动（未入库） helper`：
    - `PASS helper 文件缺失时仍能打开会话 :: entries=8`
    - `PASS helper 文件缺失时 /reload 置灰 :: helper 未加载，请关闭并重新打开会话`
    - `PASS 其他扩展命令仍在命令表中`
    - `PASS 应用命令仍在命令表中`
    - `PASS helper 文件缺失时聊天正常 :: status=running`
    - `PASS helper 已恢复，服务可用`
  - `journalctl -u m-pi`：
    `[m-pi] 未找到 helper 扩展：/opt/m-pi/extensions/m-pi-helper.js；/reload 将不可用，其他功能不受影响`
  - `ls -l /opt/m-pi/extensions/m-pi-helper.js*`：恢复后仅保留原 helper，`.bak` 已归位。

## 3. 验收中发现并修复的问题

1. **重开会话丢失项目信任参数**（`src/server/sessions/manager.ts`）
   - 现象：新建会话能加载项目 `.pi` 扩展与模板，但关闭进程后重新打开，项目扩展和模板全部消失，`/accept:handled` 被当作普通文本发给模型。
   - 原因：只有 `create()` 传 `--approve/--no-approve`，`open()` 与改名临时进程没有传。
   - 修复：统一 `trustArgs(projectPath)`，新建、恢复、改名临时进程都按项目信任传参；扩展测试断言启动参数。
2. **真实 pi 命令名缺少 `/` 前缀**（`src/server/sessions/commands.ts`）
   - 现象：真实 pi 的 `get_commands` 返回 `accept:confirm`、`acceptance-one` 等裸名，前端命令面板只显示 `/` 开头的命令，导致扩展、模板、技能命令在面板中不可见（假 pi 使用带斜杠的名字，掩盖了问题）。
   - 修复：服务端统一补 `/`；内部 `m-pi:reload` 继续隐藏；同名校验与 TUI 独有命令判断随之正确。
3. **优雅退出丢失“上次运行被中断”标记**（`src/server/sessions/manager.ts`）
   - 现象：`systemctl restart` 时应用先结束进程并把 `running` 写为 0，启动时没有可标记的会话。
   - 修复：`shutdown()` 记录运行中的会话，关闭进程后恢复 `running=1`，由 `markInterruptedOnStartup()` 标记中断；新增单元测试。
4. **systemd 停止超时**（`deploy/m-pi.service`、`docs/deploy.md`）
   - 现象：存在 pi 子进程时，`TimeoutStopSec=10` 可能在应用完成关闭序列前触发 SIGKILL，日志出现 `State 'stop-sigterm' timed out`。
   - 修复：pi 的关闭序列为“关闭 stdin（5s）→ SIGTERM（5s）→ SIGKILL”，将 `TimeoutStopSec` 调到 20s；实测有会话时停止耗时约 0.05s，无残留 pi 进程。
5. **helper 文件缺失导致会话无法启动**（`src/server/sessions/manager.ts`、spec §5.4/§5.5/§7）
   - 现象：启动会话总是传 `-e <helper>`；helper 被删除或安装不完整时，pi 直接拒绝启动，聊天与其他功能全部不可用。
   - 修复：启动前校验 helper 存在且是普通文件；校验通过才传 `-e`，缺失时省略 `-e` 继续启动，`canReload=false`，`/reload` 置灰并提示“关闭并重新打开会话”，其他命令与聊天不受影响；首次缺失时日志给出明确警告。新增 manager 单测覆盖“helper 路径不存在仍能 create/open/prompt”。

## 4. 复现命令

服务器上执行（口令由部署者提供）：

```bash
# 服务状态与日志
sudo systemctl status m-pi --no-pager
sudo journalctl -u m-pi -n 100 --no-pager

# 登录与 API
curl -s -c /tmp/mpi-cookies.txt -X POST http://127.0.0.1:8787/api/login \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:8787' \
  -d '{"password":"<验收口令>"}'
curl -s -b /tmp/mpi-cookies.txt http://127.0.0.1:8787/api/sessions
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/projects   # 期望 401

# 真实 pi 冒烟（协议/扩展/reload/导出；模型冒烟需要 provider）
cd /opt/m-pi
export PATH=/home/lwh/.nvm/versions/node/v24.21.0/bin:$PATH
npm run smoke:pi
npm run smoke:pi:model
```

浏览器验收通过 SSH 隧道在服务器上执行：

```bash
ssh -N -L 18787:127.0.0.1:8787 lwh@server.local.com
# 本地 Playwright 指向 http://127.0.0.1:18787
```

WebSocket 协议层条目使用临时 Node 驱动（HTTP + `/ws`，复用已部署的 `ws` 包）逐条执行；该驱动未提交入库，本文的 `PASS` 行是其当次实际输出，可重复路径是上面的手工步骤与仓库测试。服务端单元/集成/端到端测试与真实 pi 冒烟见仓库：

```bash
npm test
npm run build
npm run test:e2e
npm run smoke:pi
```

## 5. IDEA Dark 主界面回归（2026-11-29）

按 [样式设计](superpowers/specs/2026-11-29-m-pi-idea-dark-polish-design.md) 在隔离工作树用假 pi 验证。

- `npm run build` 构建成功。最终 `npm test -- --maxWorkers=2` 通过 400 项。默认并发的测试曾出现 CLI 构建产物用例超时和 RPC stdin 错误事件用例失败，两项在降低并发后通过。
- `npm run test:e2e` 的 Chromium 回归通过 10 项，覆盖 390px 内容块横向拖动与键盘滚动、长正文换行、桌面两栏独立滚动、强制色模式下的滚动条和输入框焦点、项目折叠、窄屏侧栏关闭后的焦点恢复、复制按钮布局与虚拟长对话回到底部。
- `npm run test:e2e -- e2e/idea-dark.spec.ts --browser=firefox` 通过 4 项，强制色模拟用例跳过。Chromium 窄屏触控模拟中，代码横滑与会话纵滑均通过。Firefox 覆盖式滑块拖动与实体触屏仍待手动验收。

## 6. V2 供应商设置手工冒烟（2026-11-29，PASS）

日期：2026-11-29
范围：V2「设置 / provider 管理」与模型选择器（不属于 V1 验收结论）
状态：**PASS**。在临时 `PI_CODING_AGENT_DIR` + 真实 CLIProxyAPI（`127.0.0.1:8317`）上执行；真实 `~/.pi/agent/models.json` 未改动，临时目录已清理。

实测记录：

- 隔离启动：临时 config（端口 8788）+ 空 agent 目录；`GET /v1/models` 返回 200，5 个模型（`deepseek-flash`、`deepseek-flash(high)`、`deepseek-flash(medium)`、`glm-5.3-flash`、`glm-5.3-flash(high)`）。
- 创建配置 → `models.json` 状态 `managed`，带 `$m-pi` 标记。
- 拉取模型：5 个；供应商响应不含上下文/价格，models.dev 同 id 多供应商值冲突，按设计不猜，`contextWindow/maxTokens` 用默认 128000/16384，`reasoning` 标目录来源。
- 保存 `smoke-relay` / `deepseek-flash`：写盘 + 回读通过；`pi --list-models` 显示 `smoke-relay deepseek-flash 128K 16.4K`。
- 测试模型：m-pi 直连返回 `ok:true`，回复含「你好！」，约 477ms。
- 新会话默认：设置 `smoke-relay/deepseek-flash` 后新建会话，`model-state.current` 即该模型；`providers` 里 `smoke-relay` 标 `managed:true` 并带显示名。
- 真实一轮：`PI_CODING_AGENT_DIR=<tmp> pi --provider smoke-relay --model deepseek-flash --no-tools --no-session -p '请只回复：冒烟通过'` → `冒烟通过`。
- 说明：本次保存的是最小模型字段（id/name），pi 默认 `reasoning=false`，所以 `thinkingLevels` 只有 `off`；UI 从目录预填时会带上 `reasoning:true`，不影响连通性结论。

自动化已覆盖的部分（可重复执行，使用假 pi 与假上游 `127.0.0.1:4174`）：

- `e2e/providers.spec.ts` → 创建配置、拉取模型、保存、测试模型、返回会话切模型；接管 dry-run 的丢弃项预览；外部修改后的 drift 横幅与「覆盖」恢复。
- 命令：`npm run test:e2e`。

可重复的真实环境步骤（建议先在临时 agent 目录执行，避免改动真实 `~/.pi/agent/models.json`）：

1. 以临时配置启动 m-pi，并设置 `PI_CODING_AGENT_DIR` 指向新的空目录（例如 `mktemp -d`），然后在浏览器打开设置 → 创建配置 → 添加供应商，Base URL 填真实 CLIProxyAPI 的 `http://127.0.0.1:8317/v1`。
2. 点「获取模型列表」，确认拉取到真实模型；勾选一个，保存，确认页面显示「models.json 由 m-pi 管理」且重新打开设置后供应商仍在。
3. 点该模型的「测试」→「确认测试」，确认返回文本（真实供应商可能产生少量费用）。
4. 返回会话，打开模型 chip，切换到刚保存的供应商/模型，确认 chip 更新；发送一轮对话确认下一轮生效。
5. 在模型选择器打开「模型」列表，展开末尾的「新会话默认」，点击「设为新会话默认」。新建会话，确认使用该默认模型。
6. 重启 m-pi 与 pi 进程后再看设置页，确认 `get_available_models` 仍加载带 `$m-pi` 标记的文件（pi 升级后也执行这一条）。
7. 重新打开设置页，确认来源徽章仍在（来源从 m-pi 的 state 文件读取，而不是从 `models.json` 推导）。

记录要求：逐条填写 PASS/FAIL 与实际输出；若使用临时 agent 目录，结束后删除该目录并确认真实 `~/.pi/agent/models.json` 未被修改。

## 7. 对话优化与阅读锚点验收（2026-11-29）

范围：[对话执行过程与手机浏览器适配设计](superpowers/specs/2026-11-29-m-pi-chat-process-mobile-design.md) 的对话部分——轮次归属、默认收起的执行过程、双层展开、居中 840px 对话列、阅读锚点与断线重建。手机真机适配不在本节范围，仍列在 [goals 能力版图](superpowers/specs/2026-11-22-m-pi-goals.md) 第 7.4 节。

自动化证据（全部使用假 pi，可重复执行）：

- `npm run build` 通过。
- `NODE_ENV=test npm test -- --maxWorkers=2` 通过 81 个文件、695 项。
- `npm run test:e2e` 默认 Chromium 通过 31 项，无跳过。
- 默认 Chromium 覆盖 390px 对话、1440px 对齐及 1080px 拖动侧栏后的普通与虚拟列表两侧边缘。320px 全站、可视视口、安全区及 iOS Safari / Android Chrome 真机按独立手机适配计划验收。
- `tests/client/scroll.test.tsx` 覆盖普通列表的阅读锚点、贴底、视口变化、折叠回落和重建后的子行定位，并验证迟到滚动写入以及底部夹位。虚拟列表的真实几何与行重挂由浏览器验证。
- `e2e/chat-process.spec.ts` 覆盖以下行为。
  1. 普通问答的行顺序与稳定标识，展开后的子行带 `data-chat-parent-id`。
  2. 扩展命令恰好回显一次且不绑定轮次，部署正文和工具归入独立轮次。实时事件和 pi 落盘条目共用部署夹具，重建后仍按 `toolCallId` 还原同一独立过程与工具结果。命令回显是实时发送记录，重建后允许 0–1 条且均不归轮次。
  3. 普通列表展开视口上方的执行过程后保持阅读位置，偏移误差 ≤ 2px。
  4. 虚拟列表记录锚点后调整视口，再展开视口上方的执行过程。两个步骤都检查同一行实际相交且偏移误差 ≤ 2px。
  5. 虚拟列表的上下行等量测高变化时，总高度不变，锚点仍实际相交且偏移误差 ≤ 2px。
  6. 虚拟列表滚到后部过程子行，先断言摘要已移出 overscan，再折叠，验证摘要按 ID 重新挂载并对齐到视口顶端，偏差 ≤ 2px。
  7. 虚拟列表滚出窗口时确认过程摘要与工具卡都已卸载，滚回后确认两层仍展开且工具输出可见。
  8. 虚拟列表贴底展开过程时，末尾正文仍与滚动容器实际相交。
  9. 服务端通过 `GET /api/_e2e/drop-sockets` 关闭 WebSocket，断线期间同页显示重连提示且禁用发送，恢复后同一回复行继续流式，全部行 ID 保持一致。
  10. 停止首字前的运行与工具执行中的运行，两次均等待夹具声明的 8 秒迟到事件窗口，正文未出现，所属轮次显示「已停止」。
  11. 停止后续发用显式屏障分别覆盖「回复走后续补丁」与「快照已含回复」。两条路径都检查目标会话的快照前无条目补丁、回复只显示一次。重建前后核对正文、思考、工具参数、失败计数，并在轮次 ID 改变后验证两层仍展开。
  12. 虚拟列表的摘要折叠回落、迟到测高和底部夹位连续发生后，摘要仍实际可见，「回到底部」消失，后续正文继续跟随。
- 用例按创建响应的会话 ID 删除数据并检查响应状态。假 pi 历史位于本次运行的独立临时目录。

阅读锚点行为：

- 每行通过 `data-chat-row-id` 暴露稳定标识；展开的过程子行另带 `data-chat-parent-id` 指向所属摘要。
- 用户向上阅读时记录首个可见行的 id 与视口偏移。2px 偏差是上面第 3–6 项的实测阈值。校正目标超出滚动范围时受浏览器边界约束，夹到底部后按实际位置恢复跟随。重建后锚点与所属摘要均缺少唯一证据时无法恢复原行位置。
- 原审查发现的「迟到滚动写入打断锚点复核」和「底部夹位后未恢复跟随」由本轮单测与第 12 项组合场景覆盖。
- 贴底时继续跟随最新正文；切换会话沿用原有「回到新会话底部」规则，不跨会话沿用锚点。

折叠回落规则：

- 执行过程默认收起，摘要一行；展开后思考、进度文字与工具按条目顺序成为子行。
- 二级工具卡与外层过程使用同一套展开状态：按会话与稳定 id 保存在内存中，同轮流式更新、虚拟行滚出视口重挂后仍保留。进程重开时用该会话内唯一的工具调用证据匹配轮次，迁移能识别的展开选择与行键。重新载入页面恢复默认收起。
- 受控工具卡的展开改为点击同步切换：`details` 的 `toggle` 事件异步派发，虚拟列表在这之间重渲染会把 `open` 覆盖回旧值，导致点击丢失。

真实 pi 记录：

- `npm run smoke:pi`（真实 pi 1.7.0，隔离临时 HOME、无 provider）：`get_commands`、扩展 confirm、`/m-pi:reload`、`export_html` 与 `abort` 后进程组 10ms 内退出，全部通过。
- **「停止与重开」在真实 pi + 真实 provider 上：未验证。** 原因：本轮只执行了隔离冒烟；`npm run smoke:pi:model`（真实模型调用、abort 后 settled）会触发真实计费，未执行。m-pi 层「停止 → 同一页面继续发送 → 先收到按 pi JSONL 重建的快照」目前只有假 pi 的端到端用例覆盖（第 11 项）。
- 全量 `npm run test:e2e` 曾出现 `e2e/idea-dark.spec.ts` 的「桌面两栏独立按需显示滑块，长对话可回到底部」偶发失败（等待 `virtual-entries` / 会话壳未就绪）。在未包含本轮改动的 HEAD 上同样失败、单独运行通过，属既有偶发，与本轮改动无关，未修复。

### 7.1 已知问题（合并时保留，待后续计划处理）

以下问题在合并前被独立复审确认，触发条件都集中在「进程启动/重建窗口内的归属判定」这一子系统。核心对话体验（执行过程、折叠、居中列、阅读锚点、停止与重连、长会话）已由上方用例覆盖并通过；下列条目在正常路径上不出现，但触发时会产生错误结果，因此在此列明，不视为通过。

| # | 触发条件 | 影响 | 现状 |
| --- | --- | --- | --- |
| N1 | 同一轮内出现两条同 `toolCallId` 的 `toolResult`，且历史按遍历顺序关联结果 | 歧义判定随遍历变化：第一条按歧义保留后其 `turnId` 被清除，第二次查找只看到第二条并把它合并进调用卡，标记为 `finished` | 未修。应在未修改的候选集合上完成判定，再改展示归属 |
| N2 | 历史截断在「`toolUse` → 已有结果的 `toolResult`」，新的独立运行复用同一个 `toolCallId`，且窗口内没有消息归属证据 | 新运行凭该 ID 认领历史末轮，其工具 start/end 命中旧的 `finished` 卡后早退，停止流程还可能把历史末轮改成 `stopped` | 未修。认领必须要求同轮证据，不能只看裸 ID |
| N3 | `get_entries` 回执前出现两个 `agent_start` 分组，各自带一条「同角色 + 同内容 + 同时间戳」的消息，而历史只有一条对应记录 | 两条回放都会命中同一持久消息而被丢弃，且不产生告警 | 未修。跨分组重复应保留并告警 |
| N4 | 同一条完整助手消息里出现两个相同 `toolCallId` 的调用 | 实时归约把两者写进同一张卡，后者覆盖前者参数且不告警 | 未修 |
| N5 | 启动窗口内到达的助手消息 `message_end` 带 `errorMessage`，且该消息按身份被判为重复 | 消重早退在写入错误提示之前返回；历史只恢复轮次的 `error` 状态，具体提示既不展示也不写回 | 未修。错误状态与提示应独立处理，再决定跳过重复正文 |
| N6 | 重连用例的尾段增量被客户端丢弃，随后由 `entry.sync` / `entry.replace` 或 resync 快照补回正文 | 现有端到端断言仍可通过，未真正证明尾段增量应用到同一行 | 测试证据缺口。断言需同时排除这些替换路径 |

处理方向（供后续计划参考，不在本分支实施）：为消息与工具引入显式的运行归属（而不是在重建边界上按 `timestamp` / `toolCallId` 互相推断），或改为提交后强制再取一次权威快照、不重放窗口事件。这属于身份模型的设计决策。

## 8. 对话触屏滚动验收（2026-12-01）

范围见 [移动端对话滚动修复设计](superpowers/specs/2026-12-01-m-pi-mobile-chat-scroll-design.md)。

- **模拟通过。** Linux 无头 Chromium 159.0.8154.6，Playwright 390 × 760 CSS px 触屏环境，CDP 派发触点。使用已完成的「长对话滚动样例」从历史中部双向拖动。每次拖动位移超过 140px，未观察到大于 2px 的反向变化或页面 `scrollTop` 写入。快速抬手后的同向惯性位移超过 12px。再观察一个安静期后，停止位置及可见锚点偏移误差不超过 2px。流式追加时从底部向上翻，停止后保留实际阅读位置，点「回到底部」后继续跟随。三项各重复三次，9 项通过。
- **单测通过。** `tests/client/scroll.test.tsx` 25 项通过，覆盖触屏接触和惯性中的内容与视口变化、反向重触摸、取消后的安静期、原触点节点移除与卸载清理、轻触折叠及停稳后的锚点校正。单纯虚拟挂载窗口迁移不通知内容校正，待定位目标挂载后可继续对齐。全量 Vitest 763 项通过。
- **复审回归通过。** 静止触点取消且视口缩小时，安静期结束后恢复贴底。拖动和惯性期间从 200 条增至 201 条时，虚拟列表从当前偏移渲染且不调用 `scrollTo()` 或写入 `scrollTop`。上述边界由几何夹具验证。浏览器回归同时观察两种写入，触屏用例 3 项及完整 E2E 34 项均通过。滚动单测 28 项、全量 Vitest 766 项通过。
- **重触回归通过。** 静止取消后在安静期内再次轻触，第二次抬手后仍等待本轮安静期，随后恢复贴底。若首次接触已滚动，则从实际阅读位置重新建立锚点。滚动单测 31 项、全量 Vitest 769 项、Chromium 触屏用例各重复三次共 9 项通过。
- **视口夹位回归通过。** 几何夹具模拟视口变高时浏览器把静止接触的滚动位置从 720px 夹到 600px，随后视口缩小并取消触点。安静期后恢复贴底到 840px，下一条追加后跟随到 896px。夹位后继续上滚的用例保留 560px 的阅读位置。滚动单测 33 项、重跑全量 Vitest 771 项、完整 Chromium E2E 34 项及触屏重复验证 9 项通过。
- **迟到的夹位事件回归通过。** 视口缩小、滚动上限恢复到 840px 后才派发夹位的 `scroll`，静止触点取消后仍回到 840px，下一条追加后跟随到 896px。若同一事件合并了继续上滚，则保留 560px 的阅读位置。滚动单测 35 项、重跑全量 Vitest 773 项、完整 Chromium E2E 34 项及触屏重复验证 9 项通过。
- **先上滚再夹位的回归通过。** `touchmove` 在延迟的 `scroll` 到达前读到 640px 的实际滚动位置。后续视口变化夹到 600px，取消触点并结束安静期后保持 600px，追加一条后仍保持该阅读位置。若 `touchmove` 只读到夹位，仍恢复贴底到 840px，下一条追加后跟随到 896px。滚动单测 37 项、重跑全量 Vitest 775 项、完整 Chromium E2E 34 项及触屏重复验证 9 项通过。
- **整分支复审回归通过。** `touchcancel` 首次读到原生位移且 `scroll` 在夹位之后才到达时，仍保持 600px 的阅读位置，追加后不变。取消时只读到夹位则在安静期后继续贴底（840px，追加后 896px）。Chromium 触屏拖动时向混合行高列表追加第 201 条，触屏持有滚动期间无 `scrollTop` 或 `scrollTo()` 写入，切换后保留同一可见行且偏移误差不超过 2px。滚动单测 39 项、全量 Vitest 777 项、触屏重复验证 12 项和完整 Chromium E2E 35 项通过。
- **近底部门槛回归通过。** Chromium 159.0.8154.6 在 390 × 760 CSS px 触屏环境中，从距底 350px 处向底部拖动 120px。尾部六行各约 180px，接触期间异步追加第 201 条，确认普通布局仍在且无程序滚动写入。取消触点后切换为虚拟列表，保留首个可见行 ID 和 2px 内的偏移。下一条追加后仍保留锚点并显示「回到底部」。历史中部场景也通过。滚动单测 39 项、全量 Vitest 重跑 777 项、触屏重复验证 15 项和完整 Chromium E2E 36 项通过。首次全量 Vitest 的启动测试曾返回 HTTP 404，重跑通过。
- **真机待验证。** iOS Safari 和 Android Chrome 均无可用设备。发布前分别记录系统版本、浏览器版本和以下场景的结果：双向拖动和惯性、惯性中重触及反向拖动、流式中上翻、距底拖动时追加跨过虚拟化门槛、软键盘改变视口时取消触点、轻触折叠和点回到底部。
