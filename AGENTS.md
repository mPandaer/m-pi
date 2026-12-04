# AGENTS.md

给在本仓库工作的 agent 的项目说明。**先读这份，再读 spec。**

## 项目是什么

m-pi 是一个跑在 Linux 服务器上的**单用户 Web 控制台**：以本机安装的 `pi` 为内核，从浏览器管理跨项目的多个 pi 会话，用原生聊天界面替代终端 TUI。

一句话边界：**pi 是内核，Web 只做交互层。** 不重写 agent 循环、模型接入、工具系统、扩展系统和会话格式。

## 当前状态

**V1 已实现、已部署并在真实服务器上完成验收。** 功能：登录、项目与会话侧栏、聊天流（Markdown/思考/工具/diff/bash）、输入区与 `/` 命令面板、模型与思考级别、扩展弹窗、未读与系统通知、断线重连与单连接接管、响应式布局；服务端提供配置、认证、SQLite 元数据、项目/会话 HTTP API、目录浏览、pi RPC 会话管理与 WebSocket 会话协议（`/ws`）。`npm run build` 产出 `dist/client` 并由 Fastify 直接托管；`npm run test:e2e` 用假 pi 覆盖主要用户路径。

**V2 会话协议已实现（2026-11-29）。** WebSocket 改为 Snapshot + Patch 流：订阅时发一次完整快照，之后只发带 revision 的增量 op（entry.begin/append/finalize/upsert、state.patch、commands.replace、extensions.replace）；出站队列有高低水位与合并，客户端保留最多 5 个热会话的缓存视图，空闲 pi 进程按 LRU 回收。设计与实测见 [docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md](docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md)。V1 验收结论不变。输入区显示上下文占用环，数据由服务端缓存并随 V2 补丁推送。

输入区上方显示本会话运行中的子代理数量与名字。普通异步作业也会发 `subagent:child-status`，helper 只接受带工作流身份 `workflowKey` 的帧；普通步骤从作业的 `status.json` 只读投影，`status.json` 里若带 `nestedChildren` 会递归展平，但 pi-subagents 0.90.0 不写这个字段，所以后台子代理内部的嵌套委托暂不显示（已知限制）。名单按单调到达序号排序和取最新 20 条，不用时钟。详见[子代理运行提示设计](docs/superpowers/specs/2026-12-02-m-pi-subagent-activity-design.md)。

验收结论（详见 [docs/acceptance.md](docs/acceptance.md)）：14 条 V1 验收中 13 条通过；条目 12 的“运行中在浏览器观察 `/reload` 置灰”子项为 PARTIAL——运行态输入框只读、无法在浏览器打开面板，同一禁用条件已在 WS 协议层验证。真实 pi 1.7 的契约探测、隔离冒烟与模型冒烟均通过。验收服务器当前绑定 `0.0.0.0:8787`（口令是唯一防线，未启用 TLS）；验收残留项目、临时会话与探针会话已清理，验收口令按部署者决定保留。

**移动端固定壳与两项会话选择修复已实现（2026-12-02）。** 窄屏会话头合为一行并贴顶，抽屉按钮并入会话头；页面本身不滚动，工作区跟随可视视口高度，输入区贴底、留安全区并随软键盘弹出上移。软键盘与安全区表现尚未在 iOS Safari 或 Android Chrome 真机验证。列表刷新保留尚未落库的新建会话和草稿；首次加载没有有效的已存选择时，默认选中最近活动的已落库会话。详见[移动端固定壳与新建会话选择修复设计](docs/superpowers/specs/2026-12-02-m-pi-mobile-shell-and-session-selection-design.md)。

**手机端独立前端已实现（2026-12-03）。** 窄屏不再复用桌面响应式：`client/src` 分 `core/`（store、socket、事件归约、共用叶子 UI）与 `desktop/`、`mobile/` 两套壳，`App.tsx` 按 `resolvePlatform(window.innerWidth)`（≤ 767 选手机壳）在加载时选一次壳，一次加载内不热切换（转屏、缩窗后需刷新）。手机壳覆盖登录、抽屉（项目/会话、浮动新建、设置）、一行会话头、对话流与「一次提问一张执行卡」投影、输入区（Enter 换行、点发送、图片、命令面板、运行中排队、子代理提示行）、模型 sheet、设置页与 magpie 嵌入页、扩展底部 sheet，以及图片大图预览、路径底部 sheet。桌面端原有的窄屏分支与窄屏测试已删除或改写为手机壳断言；共用叶子组件不再读 `hover`/`narrow`，平台差异由外壳通过 props 传入（如复制按钮的 `copyAlwaysVisible`）。软键盘、安全区与旋转的真机表现仍未在 iOS Safari 或 Android Chrome 上验证。详见[手机端前端设计](docs/superpowers/specs/2026-12-03-m-pi-mobile-frontend-design.md)。

**手机壳顶部留白已修（2026-12-04）。** 真机浏览器会报一个并不存在的 `visualViewport.offsetTop`（把地址栏也算进可视视口偏移），壳无条件跟随后在会话头上方露出页面底色；浏览器标签页里再吃一份顶部安全区，就是第二条留白。现在只有“可视视口被压小超过 80px”（软键盘）才让壳下移并收缩，其余情况贴页面顶部、高度补回可视视口底边并用布局视口封顶；页面底色改为画布色，顶部安全区只在 standalone / fullscreen / minimal-ui 生效。软键盘行为不变。详见[顶部留白修复设计](docs/superpowers/specs/2026-12-04-m-pi-mobile-shell-top-gap-design.md)。

**界面图标统一用 lucide-react（2026-12-04）。** 界面里不再出现图标字形字符（`☰ ⋯ ↑ ■ ⚙ ⓘ` 之类）：所有图标从 `client/src/core/ui/icons.tsx` 的词汇表取，统一 `ICON_PROPS`（16px、1.7 描边、`aria-hidden`、`focusable="false"`）与稳定的 `data-icon` 名；纯图标按钮保留 `aria-label`，带文字的按钮保留文字与 44px 触控区。范围覆盖手机壳、共用叶子和桌面的全部既有图标，旧的手写 SVG（复制、回形针、齿轮等）一并换掉；底部动作表与命令面板的条目也带图标（命令图标按 `action`/来源映射，集中在 `core/ui/command-icons.tsx`）。详见[界面图标设计](docs/superpowers/specs/2026-12-04-m-pi-icon-set-design.md)。

**模型与供应商由 magpie 管理（可选）。** m-pi 在设置页嵌入 magpie 的界面，对 pi 的模型配置只读。未配置或停掉 magpie 时，设置页给出说明，会话仍可用。

**输入区收尾、图片消息与运行中排队已实现（2026-12-03）。** 模型 chip 只显示模型名（`label` 优先，否则 `modelId`），思考级别只在选择器里看；子代理 chips 上下留白。一条消息最多 4 张图（粘贴/拖入/回形针），浏览器压缩成 WebP（GIF 不转码），随消息进入 pi 会话；气泡内缩略图经 `GET /api/sessions/<id>/images/<imageRef>/<i>` 按需读取，单张上限 1.5MB。会话运行中仍可输入，默认排队（本轮收尾后自动发出），排队气泡可「立即发」（停掉当前轮立刻发）或撤回（文字回填输入框）；排队状态属于会话，切换会话/关标签页不丢，停止后队列照常出队。协议版本升到 3。已知限制：队列在服务端内存里，服务重启丢失；排队消息的图片只有本标签页有本地副本，换设备或刷新后撤回只回文字。设计与实现见 [输入区收尾、图片消息与运行中排队设计](docs/superpowers/specs/2026-12-03-m-pi-composer-images-queue-design.md)。

部署、验证、故障排查与回滚见专题手册 [docs/deploy-magpie.md](docs/deploy-magpie.md)；通用部署见 [docs/deploy.md](docs/deploy.md) 第 12 节的摘要与指针。

先读这两份，它们是最新且权威的：

- [docs/superpowers/specs/2026-11-22-m-pi-goals.md](docs/superpowers/specs/2026-11-22-m-pi-goals.md) —— 长期目标、设计原则、RPC/扩展/SDK 边界、能力版图（V1 / V2 / 不做 / 待定）。
- [docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md](docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md) —— V1 范围、产品设计、技术设计（含 SQLite schema、HTTP/WS 协议）、测试与验收。
- [docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md](docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md) —— V2 会话协议（已实现）：Snapshot + Patch 流、出站背压、热会话缓存、进程 LRU。

参考、不再维护：[docs/superpowers/specs/2026-11-22-m-pi-web-console-design.md](docs/superpowers/specs/2026-11-22-m-pi-web-console-design.md)。

## 命令

```bash
npm ci                 # 安装依赖（better-sqlite3 优先用预编译二进制）
npm run set-password   # 首次部署设置口令，写入 ~/.config/m-pi/config.json
npm run set-magpie     # 配置 magpie 页面地址和密钥，改完需重启 m-pi
npm run dev            # 同时启动服务端与 Vite 开发服务器
npm run build          # 编译服务端到 dist/ 并构建前端到 dist/client
npm run build:client   # 只构建前端
npm start              # 运行编译产物
npm test               # Vitest 全量测试（含 tests/performance 归约基准）
npm run test:e2e       # Playwright 端到端测试（自动构建前端，启动假 pi 与假 magpie）
npm run smoke:pi       # 隔离真实 pi 冒烟：扩展 confirm、/reload、export_html、abort（<1.6 自动 SKIP）
npm run smoke:pi:model # 真实 provider 冒烟：模型调用、bash 工具与 abort 后 settled
```

新增命令时同步更新本节。

部署步骤见 [docs/deploy.md](docs/deploy.md)，magpie 集成见 [docs/deploy-magpie.md](docs/deploy-magpie.md)；V1 验收清单与实测结果见 [docs/acceptance.md](docs/acceptance.md)。

## 目录

```
docs/superpowers/specs/        设计与 spec（权威来源）
.superpowers/brainstorm/       UI 原型（HTML/CSS/JS），仅作视觉参考
client/                        前端源码（React + Vite）
deploy/                        systemd 单元与 logrotate 样例
e2e/                           Playwright 端到端测试与 e2e 测试服务
public/                        回退静态页（无 dist/client 时使用）
scripts/                       真实 pi 契约探测与冒烟脚本
src/server/                    服务端源码
src/server/magpie/             magpie 页面反代、状态探测与嵌入主题
src/server/pi-config.ts        只读解析 pi 的 models.json
src/shared/                    前后端共享类型
tests/                         单元与集成测试
AGENTS.md                      本文件
```

`.superpowers/brainstorm/` 下的 `.last-port`、`.last-token` 和各目录的 `state/` 是运行时产物，已在 `.gitignore` 中忽略；原型内容保留。

## 不可退让的约束

来自 goals 第 5 节，任何改动都不能违反：

1. **pi 是内核。** 不重写 agent 循环、模型接入、工具系统、扩展、技能、会话格式。
2. **会话是一等对象。** 会话属于一个项目目录；可同时运行多个；切换会话、关闭浏览器都不中断。
3. **对话正文的唯一事实是 pi 的 JSONL 会话文件。** 应用只存项目、标题、已读位置等元数据，**不复制消息内容**。
4. **不改变 pi 的安全模型。** 不在 Web 层再加工具权限审批；pi 以普通服务账户运行；不提供交互式 sudo。
5. **功能对齐，不要求交互对齐。** 用浏览器原生方式实现同等功能；不复刻键位、主题、自动补全、TUI 自定义组件。
6. **活动会话只由 RPC 子进程拥有。** 同一会话文件不允许双写；SDK 不驱动活动会话；进程内能力通过 helper 扩展补充。
7. **明确边界，不静默缺失。** 做不到或不做的事写进能力版图并标注版本，不能假装支持。
8. **不做 IDE / 终端模拟器。** 不做文件树、文件编辑器、git 面板、内置浏览器、浏览器内 shell。

## 前端规则

1. **夜间模式以 IntelliJ IDEA Dark 为视觉基准。** 新增和修改的页面及组件统一沿用 `client/src/styles.css` 中的 IDEA Dark 主题变量，保持背景、边框、文字和交互状态一致。样式基准见 [IDEA Dark 设计](docs/superpowers/specs/2026-11-29-m-pi-idea-dark-polish-design.md)。
2. **截至 2026-12-03 已实现的功能，全部要在手机浏览器上可用。** 登录、项目与会话、聊天、设置和弹窗都要在手机窄屏上可读、可操作。必要操作须有可触达的入口，输入框和关键按钮应在软键盘弹出时保持可用，宽表格、代码和日志在各自区域内横向滚动。新增功能不默认获得这条保证，先按第 4 条定平台归属。
3. **常见操作优先使用含义明确的图标。** 发送、停止、复制和关闭等按钮使用统一风格的图标，并提供无障碍名称、键盘焦点样式和适合触屏的点击区域。状态、进度和需要说明后果的操作保留文字。
4. **讨论任何新功能，第一个问题是它的平台归属：手机端、桌面端，还是两端都要。** 归属没定下来就不进入实现。答案写进该功能 spec 的首屏一行（`平台：手机端 / 桌面端 / 两端`），后续设计、验收都按它执行。
   - **手机端是核心子集，不追求与桌面端逐项对齐。** 手机端保留能独立完成任务的主干：回到会话、发消息、看运行状态、看结果、切换模型与设置。桌面端专属的形态（拖动调宽、悬浮二级菜单、并排 diff、快捷键面板、多列并排）不因为桌面端做了就在手机端补一个缩水版。
   - **归属只对一端的功能，另一端不自动获得**，也不该在另一端“顺带能看”。两端都要的功能，两端各自验收，不靠“应该也能用”推断。
   - 手机端判断标准是真实使用场景：经常用就必须做好，偶尔用可以做简化版，用不上就写进 goals 的能力版图而不是硬塞。
   - 平台差异靠界面外壳（壳、栏、弹层形式、输入区布局）承担，不靠往共享组件里加媒体查询和 `narrow ? A : B` 内联分支把两种交互缝在同一处。

## 规划的技术栈

前后端均已按此落地，后续模块继续保持：

- 服务端：Node ≥ 22.19 + TypeScript；Fastify + `@fastify/websocket`；元数据用 `better-sqlite3`（WAL）。
- 前端：React 19 + TypeScript + Vite + Tailwind CSS + Zustand；长列表用轻量虚拟滚动。
- 共享：事件归约、快照类型、命令表类型放在 `shared/`，前后端共用同一套类型与归约函数。
- 运行时：单个 systemd 单元 → 一个 Node 服务进程 + 每个活动会话一个 `pi --mode rpc` 子进程。
- 依赖下限：pi ≥ 1.6，且服务器上已完成 provider / 模型配置。

## 实现时的关键不变量

- **RPC 分帧**：严格 JSONL，只用 `\n` 分帧，行尾可选 `\r` 去掉；**不要用 Node `readline`**（会在 U+2028 / U+2029 处错误切分）。
- **单一写入者**：每个活动会话一个 RPC 子进程，它是会话文件的唯一写入者。
- **单连接**：V1 只接受一个活动 WebSocket 连接；新连接建立时服务端关闭旧连接，旧页面收到 `taken-over` 后不再自动重连。
- **快照与补丁**：遵循 V2 会话协议。客户端无有效视图时发送 `snapshot`，随后按 `baseRevision → revision` 原子应用 `patch`。快照生成和订阅登记在同一事件循环内完成。条目表重建或补丁链失效时重新同步快照，后续补丁以新快照为基准。
- **数据库**：只存元数据，不写流式 token；启动执行 `PRAGMA integrity_check`，失败拒绝启动并保留文件。
- **认证**：单用户单口令；scrypt 哈希 + 恒定时间比较；所有写操作校验 `Origin`/`Referer`；以 VPN 为访问边界，不内置 TLS。

## 文档约定

- 文档用中文；spec 文件名以日期开头（`YYYY-MM-DD-`）。
- **长期目标（goals）尽量稳定**；V1 spec 只写 V1，不要把 V2 功能塞进去。
- 新增功能先判断是否属于 V1；不属于就记入 goals 第 7 节能力版图，不直接塞进 V1 spec。
- 每次升级 pi，对照 TUI 的 slash commands、keybindings 和能力版图检查，避免功能悄悄退步。
- V1 spec 第 7 节“留给实现者的决定”是待定项；实现时逐条定下并把结论回写到 spec，不要只在代码里决定。

## 验收依据

- **平台归属决定验收重点：手机端优先，桌面端为辅。** 归属手机端或两端的功能，先按手机视口（如 390×844）跑 e2e 与手工验收，桌面端只在归属含桌面端时追加。两端都要的功能不能只有一份视口的测试。
- V1 交付标准：V1 spec 第 2.3 节。
- 测试策略：V1 spec 第 5.12 节（单元 / 集成 / 端到端 / 真实 pi 冒烟）。集成测试使用**假 pi RPC 脚本**（Node）实现 prompt、abort、get_state、get_entries、get_commands、compact、get_session_stats、`extension_ui_request` 和预置事件流。
- 端到端验收清单：V1 spec 第 5.12 节末尾的编号条目。

## 工作方式

- 动手前读 goals + V1 spec；改动若触及某项不可退让约束，先停下来说明冲突，不要自行放宽。
- 不确定是否在范围内时，查 goals 第 7 节能力版图；标为 V2 / 不做 / 待定的项不进入 V1。
- 修改代码后同步更新相关 spec 与测试；不要留下“文档说支持、代码没实现”的状态。
