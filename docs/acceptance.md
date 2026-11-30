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
5. 在模型选择器点「设为新会话默认」，新建会话，确认新会话使用该默认模型。
6. 重启 m-pi 与 pi 进程后再看设置页，确认 `get_available_models` 仍加载带 `$m-pi` 标记的文件（pi 升级后也执行这一条）。
7. 重新打开设置页，确认来源徽章仍在（来源从 m-pi 的 state 文件读取，而不是从 `models.json` 推导）。

记录要求：逐条填写 PASS/FAIL 与实际输出；若使用临时 agent 目录，结束后删除该目录并确认真实 `~/.pi/agent/models.json` 未被修改。

## 7. 对话优化与阅读锚点验收（2026-11-29）

范围：[对话执行过程与手机浏览器适配设计](superpowers/specs/2026-11-29-m-pi-chat-process-mobile-design.md) 的对话部分——轮次归属、默认收起的执行过程、双层展开、居中 840px 对话列、阅读锚点与断线重建。手机真机适配不在本节范围，仍列在 [goals 能力版图](superpowers/specs/2026-11-22-m-pi-goals.md) 第 7.4 节。

自动化证据（全部使用假 pi，可重复执行）：

- `npm run build` 通过。
- `NODE_ENV=test npm test -- --maxWorkers=2` 通过 81 个文件、680 项。
- `npm run test:e2e` 通过 26 项（原有 17 项 + `e2e/chat-process.spec.ts` 9 项，0 项跳过）。
- `tests/client/scroll.test.tsx` 11 项覆盖阅读锚点（**单测，不模拟虚拟定位**）：普通列表记录首个可见行的 `data-chat-row-id` 与偏移，展开上方执行过程、行高变化和视口高度变化后断言同一行仍在原偏移（误差 ≤ 2px）；锚点行被收起时断言回落到所属执行过程摘要；贴底时展开上方内容后末尾正文仍在可视区域；测高变化不触发重渲染时 `contentResized` 按锚点校正。超过 200 条的虚拟列表在单测里只断言门槛切换与行标识，**几何断言一律在浏览器里做**（见下条），因为 jsdom 没有真实布局，用固定行高模拟会掩盖问题。
- `e2e/chat-process.spec.ts` 的 9 项用例覆盖以下行为：
  1. 普通问答：行标识稳定，执行过程子行标出所属摘要（用户行在过程摘要之前，展开后子行带 `data-chat-parent-id`）。
  2. 扩展独立运行的回答留在主对话，不并入上一轮执行过程。
  3. 普通列表：展开视口上方的执行过程后保持阅读位置（偏移误差 ≤ 2px）。
  4. 虚拟列表：锚点保持、视口变化不跳动，重挂后两层展开仍在。
  4b. 虚拟列表（浏览器真实测高/真实相交）：展开视口**上方**的执行过程后，锚点行仍与滚动容器相交且偏移误差 ≤ 2px；贴底时展开执行过程，末尾正文仍在视口内。断言用 `getBoundingClientRect` 相对滚动容器计算，不用 `toBeVisible`、不用 `toPass` 重试点击。
  4c. 虚拟列表折叠回落 **通过**。滚动到已展开过程的子行，确认它是首个与滚动容器实际相交的行，并记录其 `data-chat-parent-id`。用键盘折叠以保持操作前的阅读位置，断言子行从 DOM 消失，所属摘要通过 `getBoundingClientRect` 确认与容器相交，且摘要顶端与容器顶端的偏差 ≤ 2px。
  5. 连接中断后重连：同一轮内容不重复，流式继续（重新载入页面后按快照重建，行数仍为 2）。
  6. 取消前后：首字前与工具执行中停止都只留一条「已停止」，迟到的正文不出现。
  7. 停止后继续发送：历史按 pi 记录重建，新回复正常。按 WebSocket 帧顺序断言：`session.invalidate` → `snapshot`（快照里没有实时视图的「已停止」）→ 含新回复的帧；重建前后各断言一次同源夹具的正文、思考、工具参数与失败计数。
  8. 断线恢复：用 e2e 专用路由（`GET /api/_e2e/drop-sockets`）让服务端关闭 WebSocket（浏览器断网不会关闭已建立的连接），断言「连接断开，正在重连…」出现、发送按钮禁用、提示消失后流式继续推进，且同一行 id 只有一份、行 id 集合是原来的超集。
  9. 清理隔离：用例创建的会话从 `POST /api/sessions` 响应取 id，teardown 按 id 删除并断言响应 < 300；假 pi 的历史目录由场景指定并落在本次运行的 `tempDir` 里，服务端不再删除全局临时目录。

阅读锚点行为：

- 每行通过 `data-chat-row-id` 暴露稳定标识；展开的过程子行另带 `data-chat-parent-id` 指向所属摘要。
- 用户向上阅读时记录首个可见行的 id 与其相对滚动容器顶端的偏移。列表测高、展开/折叠、流式追加和视口高度变化后按该锚点校正，误差控制在 2px 内。
- 锚点行被收起（例如它本身是过程子行）时回落到其所属执行过程摘要的行，不会跳回顶部或底部。
- 贴底时继续跟随最新正文；切换会话沿用原有「回到新会话底部」规则，不跨会话沿用锚点。

折叠回落规则：

- 执行过程默认收起，摘要一行；展开后思考、进度文字与工具按条目顺序成为子行。
- 二级工具卡与外层过程使用同一套展开状态：按会话与稳定 id 保存在内存中，同轮流式更新、虚拟行滚出视口重挂后仍保留；重新载入页面恢复默认收起。
- 受控工具卡的展开改为点击同步切换：`details` 的 `toggle` 事件异步派发，虚拟列表在这之间重渲染会把 `open` 覆盖回旧值，导致点击丢失。

真实 pi 记录：

- `npm run smoke:pi`（真实 pi 1.7.0，隔离临时 HOME、无 provider）：`get_commands`、扩展 confirm、`/m-pi:reload`、`export_html` 与 `abort` 后进程组 10ms 内退出，全部通过。
- **「停止与重开」在真实 pi + 真实 provider 上：未验证。** 原因：本轮只执行了隔离冒烟；`npm run smoke:pi:model`（真实模型调用、abort 后 settled）会触发真实计费，未执行。m-pi 层「停止 → 同一页面继续发送 → 先收到按 pi JSONL 重建的快照」目前只有假 pi 的端到端用例覆盖（第 7 项）。
- 全量 `npm run test:e2e` 曾出现 `e2e/idea-dark.spec.ts` 的「桌面两栏独立按需显示滑块，长对话可回到底部」偶发失败（等待 `virtual-entries` / 会话壳未就绪）。在未包含本轮改动的 HEAD 上同样失败、单独运行通过，属既有偶发，与本轮改动无关，未修复。
