# m-pi Web Agent 控制台 设计文档

> **已拆分，保留作参考。** 总目标见 [`2026-11-22-m-pi-goals.md`](2026-11-22-m-pi-goals.md)，V1 设计见 [`2026-11-22-m-pi-v1-spec.md`](2026-11-22-m-pi-v1-spec.md)。本文件不再维护。

日期：2026-11-22
状态：旧版合并草案
工作名：m-pi

一句话：一个跑在 Linux 服务器上的单用户 Web 控制台，以本机安装的 pi 为内核，从浏览器管理跨项目的多个 pi 会话，用原生聊天界面替代终端 TUI。

---

## 1. 为什么做

开发环境正在从本机 Windows 迁到一台 32G 内存、1T 磁盘的 Linux 服务器。服务器上装有 pi，代码、依赖、测试和运行环境都在服务器上；以后写代码主要不是手写，而是指挥 pi 修改，人负责看过程和结果。

**总目标（不可退让，功能对齐）**：Web 端要覆盖 TUI 的全部内置功能；交互形式不要求和 TUI 一致，可以用更适合浏览器的方式实现。任何“Web 端暂不支持”都必须作为明确例外记录原因、替代方案和目标版本，不能默认接受。V1 先覆盖最常用的路径；V1 未覆盖的功能进入 5.11 的对等清单，逐项补齐。

第三方扩展的自定义 TUI 界面（`ctx.ui.custom()`、header/footer、working indicator、editor component 等）明确忽略；如果某个扩展的功能只能通过自定义 TUI 界面使用，则该扩展按不支持处理。RPC 模式下标准扩展对话框（confirm / select / input / editor）仍然支持。

在终端里用 pi 时，一个会话就是一个 Tab。同时开几个项目、几个会话之后：

- 没有全局视图，不知道哪些会话在跑、哪些已经跑完、哪些结果还没看。
- 每次切换都要翻 Tab，还要重新找回上下文。
- 终端里的流式文字、工具输出和 diff 混在一起，长时间阅读比专门的聊天界面累。
- 本机只留浏览器时，终端方案本身也不成立。

目标不是把终端搬进窗口，而是把"会话"变成一等对象：一屏看到所有项目、所有会话和它们的状态，点一下就进入原生对话。

成功的样子：

- 同时开 3 到 5 个会话、分布在 2 到 3 个项目时，不需要翻页面就能知道每个会话在做什么。
- 会话在后台继续运行，切换会话不中断，也不需要重新加载模型。
- 关掉浏览器、换一台设备、甚至重启服务之后，会话列表和对话都还在，点开可以继续。
- 典型的开发循环——下指令、看 Agent 执行、审 diff 和测试结果——比终端 TUI 更顺手。

## 2. 范围

### 2.1 V1 目标

- 功能对等：TUI 的内置功能 Web 都要有对应；交互形式用 Web 自己的方式，不要求逐项复刻。V1 未覆盖的功能进入 5.11 对等清单，不能静默缺失。
- 左右两栏主界面：左栏按项目分组的会话列表，右栏原生聊天。
- 会话状态只有三种：运行中、已完成（未读）、已完成（已读）。
- 跨项目：左栏按项目分组，同时管理多个项目的会话；可在某个项目下直接新建会话。
- 原生聊天：流式文本、Markdown、代码高亮、思考内容（可折叠）、工具调用、bash 输出、编辑 diff、错误信息。
- 输入 `/` 打开命令面板：合并 m-pi 应用命令与 pi 的扩展命令、提示模板、技能命令，支持键盘/鼠标、模糊搜索、分组和参数提示；`/reload` 通过 m-pi helper 扩展在会话内原地重载资源，不重启进程。
- 会话持久化与恢复：对话正文存放在 pi 自己的 JSONL 会话文件里，应用只存项目、标题、已读位置等元数据。
- 会话在后台继续运行；切换会话、关闭浏览器都不中断。
- 未读提示：左栏未读加粗、未读数显示在页面标题；安全上下文下可发浏览器通知。
- 扩展弹窗（confirm / select / input / editor）能被应用消费，避免会话卡死。
- 口令登录；以 VPN 为访问边界。
- 以 systemd 服务常驻，单个 Node 进程 + 每个活动会话一个 pi RPC 子进程。

### 2.2 非目标

以下条目是 V1 的范围限制，不是项目的永久非目标。与功能对齐相关的条目（图片粘贴、fork/tree、排队/steer、`!` bash 等）必须进入 5.11 的对等清单，标明补齐版本；不能因为写了“非目标”就永久不做。

功能对齐不等于交互形式对齐：不复刻 TUI 的键位、主题、普通自动补全、自定义 TUI 组件；这些交互项可以不做。`@` 文件提及与路径补全单列为 V2（见 5.11）。依赖 `ctx.ui.custom()` 等 TUI 自定义界面的第三方扩展，按不支持处理。

- 不嵌入终端，不运行 pi 的 TUI，不在浏览器里提供 shell。
- 不做文件树、文件编辑器、内置浏览器、git 面板、worktree 管理。
- 不做多用户、角色、审计日志。
- 不做手机专用布局（窄屏可用即可，不专门优化）。
- 不做图片粘贴、附件上传。
- 不做会话分支 / 回退 / fork 的界面（pi 已有能力，界面后续加）。
- 不做运行中的排队、steer、follow-up UI（运行中只支持停止）。
- 不做插件市场、扩展管理界面、主题市场。
- 不接管、不显示终端里创建的 pi 会话。
- 不做原生桌面打包，不做 HTTPS 证书管理；需要时由反向代理负责。
- 不提供交互式 sudo 密码输入；pi 以服务账户的现有权限运行。

### 2.3 反目标（即使做出来了也算失败）

- 重写 agent 循环、模型接入、工具系统——pi 是内核，这些都不碰。
- 把应用做成 IDE 或终端模拟器。
- 在应用里再加一层工具权限审批，改变 pi 原有的安全模型。
- 为了"跨项目"把不同 cwd 的会话混成一个上下文——pi 的会话天然属于一个工作目录，不做混合会话。
- 让同一个会话文件同时被应用和终端进程写入。
- 默认监听公网且没有口令。

## 3. 使用者与约束

- 单人使用（本人）。
- 服务器：Linux，systemd，Node ≥ 22.19，已安装 pi ≥ 1.6，并已完成 provider / 模型配置。具体发行版不限，部署步骤按 Debian/Ubuntu 风格写，其他发行版等价替换。
- 访问方式：本机浏览器经 VPN 访问服务器上的 Web 服务；服务不直接暴露到公网。
- pi 的配置、认证、模型、技能、扩展、会话文件都在服务账户的 `~/.pi/agent` 下，Web 端与终端 pi 共用。
- 服务以使用者自己的普通账户运行，不用 root；这样 pi 读写项目文件、执行命令的权限与 SSH 登录后一致。
- 典型负载：最多 5 个活动会话，通常 2 个项目来回切，最多 3 个项目。32G 内存足够为每个活动会话保留一个 pi 进程。
- 界面语言为中文。

## 4. 可选方案与选择

核心问题是：浏览器如何驱动服务器上的 pi。

### A. 常驻 Node Web 服务 + 每个会话一个 `pi --mode rpc` 子进程（选定）

- Web 服务持有浏览器连接，并 spawn pi 子进程；双方用 JSONL 命令与事件通信。
- pi 官方把 RPC 模式定位给 IDE、自定义 UI 和语言无关的集成；会话事件、命令、扩展 UI 都有完整协议，并提供 TypeScript 的 `RpcClient`。
- 会话进程互相隔离：一个会话卡死或崩溃不影响其他会话；状态由事件直接得出，不靠猜。
- 5 个 Node 子进程的额外内存对 32G 服务器可以忽略。
- 代价：需要实现进程生命周期管理（启动、退出、异常、服务重启后的处理）和一层浏览器—服务协议。

### B. Web 服务进程内直接嵌 pi SDK

- 一个 Node 进程里用 `createAgentSession` 管理多个会话，少一层进程边界。
- 代价：一个会话崩溃可能带走整个服务；扩展 UI 要自己接 SDK 层；pi 升级与 Web 服务绑定更紧；官方文档主要面向 SDK 的进程内用法，和"Web 服务"这种多客户端场景的契合度不如 RPC。
- 对 5 个会话的规模没有明显收益。

### C. 浏览器里嵌终端（xterm.js + 伪终端跑 pi TUI）

- 最快，几乎不用写 agent 交互。
- 但这就是把终端搬进浏览器，diff、折叠思考、工具卡片都做不好，和"好的交互"这个目标相悖。

选择 A。核心理由是 RPC 是 pi 官方为外部 UI 准备的口子，事件和扩展交互最完整；进程隔离让"多会话同时跑、互不拖累"这个需求成立；5 个会话的资源开销可以接受。

## 5. 产品设计

### 5.1 主界面

单页面，左右两栏，中间分隔条可拖动，左栏宽度可记忆（最小 200px，最大 420px）。界面只有一套布局（“紧凑指挥台”），不提供主题外的多种界面方案。

```text
┌──────────────────────────────┬────────────────────────────────────┐
│ π m-pi                       │ 重构登录模块          ● 运行中   ⋯  │
│ 项目 3                       │ /home/me/projects/opencode-plus     │
│ ▾ 📁 opencode-plus   1● 1●   │                                     │
│   ● 重构登录模块        刚刚  │  … 用户消息                          │
│   ● 修复 CI 构建    12 分钟前 │  … 思考、工具卡片、diff              │
│ ▾ 📁 ai-agent-learning   1●  │                                     │
│   ○ 梳理 agent 循环     昨天  │  ┌───────────────────────────────┐  │
│   ● 调研 MCP 工具接入 3 分钟前│  │ ! 允许执行这条命令？           │  │
│ ▾ 📁 tools              1●   │  │   npm test -- auth   [拒绝][允许]│ │
│   ● 整理部署脚本        昨天  │  └───────────────────────────────┘  │
│                              │  ┌───────────────────────────────┐  │
│ ＋ 添加项目…            ☾     │  │ 输入消息…              [停止] │  │
│                              │  └───────────────────────────────┘  │
│                              │  deepseek-v4.1-flash · 思考 中       │
└──────────────────────────────┴────────────────────────────────────┘
```

- 主题：默认跟随系统，侧栏底部提供日/夜切换并持久化。暗色采用 IntelliJ IDEA New UI 的 Darcula 色板（主背景 `#1e1f22`、侧栏 `#2b2d30`、边框 `#393b40`、选中 `#2e436e`、强调 `#3574f0`、正文 `#bcbec4`），避免大面积深蓝和高对比带来的眼疲劳。亮色采用冷白蓝（主背景 `#f5f7fb`、侧栏 `#edf1f7`、强调 `#2f6fdb`）。
- 左栏项目行：折叠箭头 + 文件夹图标 + 项目名（保持原始大小写）+ 运行中/未读计数；折叠用高度动画；会话列表缩进并有引导线；当前会话左侧有强调条；有待确认请求的会话显示“待确认”小标记。
- 左栏底部：添加项目 + 主题切换；不显示 VPN 或网络状态（Web 端无法感知 VPN）。WebSocket 断开时只在页面顶部显示临时提示条。
- 没有全局顶部栏；右栏顶部只有一行会话信息（标题、路径、状态、停止/更多菜单），不做工具栏。

### 5.2 项目与会话

**项目**是服务器上的一个绝对目录，加入控制台后出现在左栏。

- 添加项目：底部 `＋ 添加项目…` 打开对话框。可以输入服务器上的绝对路径，也可以用一个简单的服务端目录浏览器逐级选择。确认时校验目录存在、可读、可写。
- 项目名取目录名；悬停显示完整路径。
- 每个项目右侧一个 `＋`，在该项目目录下新建会话：点击后立即创建空会话并选中，右栏显示空状态引导；发送首条消息后标题取前 24 个字符，空会话在发送前不写入持久化元数据。
- 项目行显示运行中/未读计数，为 0 时不显示；会话列表缩进并有引导线。
- 项目按组内最近活动时间倒序；组内会话按最近活动时间倒序。
- 组可折叠，折叠状态存在浏览器 localStorage。
- 项目行右键菜单：项目设置（重命名显示名、调整项目信任）、在列表中移除。
- 在列表中移除项目前要求确认；该项目下正在运行的会话先 abort 并结束进程，项目及其会话元数据一起删除，pi 会话文件保留在磁盘上。
- 项目信任的修改只影响之后启动的会话；已在运行的会话保持启动时的信任状态，直到下一次启动。

**会话**属于一个项目，cwd 就是项目目录。

- 首条用户消息截断到 24 个字符作为标题，通过 `set_session_name` 写回 pi；可在行右键菜单重命名。
- 会话进程在第一次打开或创建时启动；切换会话不关闭进程。
- 关闭浏览器不关闭进程；会话继续跑。
- 从未发送过消息的空会话只在内存中存在，不写入持久化元数据，重启后不出现。
- 会话右键菜单：重命名、关闭进程（保留列表行和会话文件）、从列表移除（保留 pi 会话文件）。
- 从列表移除运行中的会话前要求确认，先 abort 并结束整个进程组，再删除元数据；不会把进程留在后台。
- V1 不提供"打开已有 pi 会话文件"的入口；从列表移除后若要恢复，只能在终端里用 `pi --resume` 继续，控制台不会重新发现它。
- 应用只列出自己创建/打开的会话。终端里创建的会话不扫描、不显示。

### 5.3 状态模型

只有三种可见状态，均从 pi 的 RPC 事件推导，并持久化到应用元数据。

| 状态 | 圆点 | 判定 |
|---|---|---|
| 运行中 | 蓝 | 收到 `agent_start` 且尚未收到 `agent_settled`；包含压缩、重试、工具执行、扩展弹窗。`prompt` 的 disposition 只用于判断 `handled` 系统行，不作为运行状态的事实来源 |
| 已完成（未读） | 黄 | `agent_settled` 时，该会话未被选中，或页面不可见；或运行中进程异常退出 |
| 已完成（已读） | 灰 | 未读会话被选中，且对话已渲染、页面可见时，立即标记已读 |

- 未读 = `lastCompletedAt > lastReadAt`。
- 页面不可见（切换标签、最小化）期间完成，即使该会话正被选中，也算未读。
- 页面重新可见且该会话仍选中时，延迟约 1 秒标记已读，避免和通知同时闪一下。
- 进程启动中显示一个短暂的加载态，不新增状态。
- 出错不新增状态：错误作为一条内联提示写进对话（仅当前运行期，不写回 pi 会话文件），状态仍是"已完成"，行内出现一个小 `!`，悬停显示错误摘要。
- `prompt` 返回 `disposition: "handled"` 时显示一条系统行，但不据此判断运行结束：扩展命令可能在 handled 之后自己触发一轮工作，若随后收到 `agent_start`，状态仍会进入运行中。运行状态只以生命周期事件为准。
- 扩展请求不新增状态。有待回答请求的会话行显示“待确认”小标记（运行中的子标记），请求按到达顺序排队；用户查看该会话时，在输入框上方出现等待栏，不覆盖对话区。页面不可见或正在看别的会话时，也要让用户知道。
- 运行中收到扩展弹窗时，状态仍是运行中。

### 5.4 对话区

- 会话头：标题、项目路径、状态；右侧"停止"（运行中）或"重新连接"（进程异常退出）。
- 对话内容：
  - 用户消息：纯文本，保留换行。
  - 助手消息：Markdown、代码高亮、表格、链接；思考块默认折叠，可展开。
  - 工具调用：按 `toolCallId` 配对；默认收起，显示工具名和一行摘要（如命令、文件路径）；展开显示参数与完整结果。
  - `edit`：渲染为 diff 卡片，优先使用工具结果中的 `details.diff` / `details.patch`。
  - `write`：显示"写入内容"卡片（文件路径 + 写入的完整内容，按全新增行样式呈现），不伪造旧内容 diff；pi 1.6 的 `write` 结果不携带旧内容，写完后也无法从文件反推。
  - `bash`：等宽命令 + 输出，保留退出码和耗时；错误输出标红。
  - 压缩：显示一条分隔提示"上下文已压缩"，不展示摘要内容。
  - 扩展注入的展示型消息（`custom_message`，`display: true`）：作为系统行显示；无展示内容的 `custom` 条目忽略。
  - 应用自身产生的提示（崩溃、重连、发送失败、扩展 `notify`）：作为临时系统行显示，不写入 pi 会话文件；重启后只保留元数据里的错误摘要。
  - 错误：红色内联块，包含 pi 返回的错误文本和"重新连接"入口。
- 扩展请求：`confirm` / `select` / `input` / `editor` 不做模态覆盖，而是在输入框上方出现一条等待栏。`confirm` 显示要执行的动作、来源和“拒绝 / 允许”；`select` 显示选项按钮；`input` / `editor` 在等待栏内展开输入区。回答后回传 `extension_ui_response`，用户取消则回 `cancelled`。同一会话多个请求按到达顺序排队，等待栏显示“还有 N 个”；等待期间会话仍是运行中，可以停止，但不能发送新消息。
- 流式：按 `contentIndex` 拼接 delta；`text_end` / `thinking_end` / `toolcall_end` 到达后用权威内容替换；`message_end` 到达后整条替换。流式更新合并到约 60fps 一批。
- 滚动：默认贴底；用户向上滚动时停止自动滚动，显示"回到底部"按钮；发送新消息后恢复贴底。
- 复制：消息、代码块、diff 都提供复制按钮；非安全上下文下使用兼容方式降级。
- 文件路径：对话里的绝对路径可点击，打开一个只读的路径信息浮层（路径 + 复制）；V1 不内置文件查看器。
- 链接：外部链接新标签打开，只允许 http/https。
- 长对话：超过 200 条 entry 启用虚拟滚动。

### 5.5 输入区

- 多行输入，Enter 发送，Shift+Enter 换行；中文输入法组合期间 Enter 不发送。
- 运行中：发送按钮变为"停止"，输入框保留内容但不可发送（V1 不做排队/steer）。
- 空闲：发送后立即进入运行中。
- 底部右侧显示当前模型与思考级别，点击弹出选择器（来自 `get_available_models` / `get_available_thinking_levels`，通过 `set_model` / `set_thinking_level` 生效）。这是会话级状态，由 pi 保存。
- 命令面板（`/`）：
  - 触发：输入框开头（允许前导空白）输入 `/` 时弹出；光标在命令 token 内继续过滤；输入空格后切换到参数补全；Esc 关闭。中文输入法组合期间不触发、不拦截 Enter。
  - 内容：服务端把 m-pi 应用命令与 `get_commands` 返回的扩展命令、提示模板、技能命令合并，随会话快照下发。应用命令优先；与内置同名的 pi 命令按 pi 的规则处理（有别名则显示别名，否则隐藏）。
  - 展示：按“应用 / 扩展 / 模板 / 技能”分组；名称和描述一起模糊匹配；显示来源标签和参数提示；支持最近使用；↑↓ / Tab / Enter 与鼠标操作；面板可滚动，不受终端浮层高度限制。
  - 选择：带选择器的应用命令（`/model`、`/thinking`）直接打开现有 Web 选择器；需要参数的（`/name`、`/compact`）插入 `/name ` 并把光标停在参数位；pi 命令插入 `/name `，用户按 Enter 发送。
  - 提交拦截：手动输入时先取第一个 token 精确匹配。应用命令直接执行；pi 命令走 `prompt`；TUI 独有且 RPC 不可用的命令（如 `/settings`、`/login`、`/share`）显示“Web 端暂不支持”的系统行，不发给模型；未知 `/xxx` 按普通文本发送。
  - 参数补全：`/model`、`/thinking` 使用 `get_available_models` / `get_available_thinking_levels`；提示模板的 `argument-hint` 由服务端读取 `sourceInfo.path` 的 frontmatter 得到（只对 prompt 源）；扩展命令的参数补全无法通过 RPC 获取，按自由文本处理。
  - 状态与缓存：运行中不可用的命令置灰并说明原因；命令表按会话缓存，打开会话、重连、`/reload` 后刷新；`get_commands` 失败时只显示应用命令，手输仍可用。
  - `/reload`：仅空闲时可用；向 pi 发送 `/m-pi:reload`，由 helper 扩展调用 `ctx.reload()`，完成后刷新命令表和会话快照。运行中或压缩中禁用；helper 不可用时提示“关闭并重新打开会话”。
- V1 应用命令：`/new`、`/resume`、`/name`、`/model`、`/thinking`、`/compact`、`/session`、`/export`、`/copy`、`/reload`、`/help`。
- 交互增强：V1 不做扩展参数补全和外部编辑器；`@` 文件提及与路径补全列为 V2，服务端用 `fd` 在项目内搜索，前端弹层，只插入相对路径。图片粘贴是功能项，列为 V2/可选。
- 输入草稿按会话保存在浏览器 localStorage，切换会话不丢。
- 不做自动重发。WebSocket 在发送后、响应前断开时，界面提示"发送状态未知"；重连后的快照会显示该消息是否已被 pi 接受，由用户决定是否手动再发。V1 不承诺 prompt 幂等。

### 5.6 未读与通知

- 左栏：未读会话标题加粗、状态点为黄色；项目组标题旁显示未读数。
- 页面标题：有未读时显示 `(N) m-pi`，页面可见时由前端在消息渲染完成后清除对应未读。
- 浏览器系统通知：仅在安全上下文（HTTPS 或 localhost）下可用；V1 尝试申请权限，不可用或被拒绝时只依赖未读标识，不报错。
- 触发：会话进入"已完成（未读）"且页面不可见，或用户正在看别的会话。
- 同一次完成只通知一次；5 秒内多个会话完成可合并为一条"N 个会话已完成"。
- 扩展请求在页面不可见、或用户正在看别的会话时，发一条“待确认”提示；不可用系统通知时，用左栏“待确认”标记和页面标题兜底。
- 不做托盘图标和角标。

### 5.7 登录与访问

- 单用户、单口令。首次部署时通过一个小脚本设置口令，口令以加盐哈希保存在服务配置中，不存明文。
- 登录页只包含口令输入和登录按钮；登录成功后发放签名 Cookie（HttpOnly、SameSite=Lax，有效期 7 天）。
- 登录失败限速：同一 IP 5 分钟内最多 5 次失败，之后短暂拒绝。
- 所有页面和 API 默认要求登录；登录页和静态资源除外。
- WebSocket 升级请求同样校验 Cookie 与 Origin。
- 服务监听地址可配置。部署时建议绑定 VPN 网卡的地址；绑定 `0.0.0.0` 时明确提示"口令是唯一防线"。
- 界面不显示 VPN 或网络状态；Web 端无法感知 VPN。只有 WebSocket 断开时，在页面顶部显示临时提示条，恢复后消失。
- V1 不内置 TLS。若将来要脱离 VPN 使用，由反向代理终止 TLS，并在配置里打开 `secureCookie`。
- 应用不存储模型 API Key；认证全部由 pi 管理。
- V1 只允许一个活动的控制台连接：新的登录连接建立时，服务端关闭旧连接，旧页面提示"已在另一处打开"。这样已读、通知和弹窗状态只有一个观看者，不做多标签页同步。

### 5.8 会话生命周期

- 新建：应用生成 UUID 作为 pi 的 `--session-id` → 以项目目录为 cwd 启动 `pi --mode rpc --session-id <uuid> -e <helperExtensionPath> [--name <title>] [--approve|--no-approve]` → `get_state` 拿到 `sessionFile`。
- 首条 prompt 被接受后，才把会话写入持久化元数据；从未发过消息的空会话不跨重启保留。
- 打开：未运行则启动 `pi --mode rpc --session <sessionFile> -e <helperExtensionPath>`，cwd 为项目目录；运行中直接绑定。
- 恢复历史：`get_state` + `get_entries` 全量拉取，沿 `leafId` 回溯 `parentId` 得到当前分支，重建对话；记录最后一个 entry id 作为增量游标。
- 增量：后续通过 `get_entries { since }` 和实时事件更新；事件与增量可能重叠，按 entry id / 消息 id 去重。
- 切换会话：进程保持运行；未选中的会话继续跑。
- 重载资源（`/reload`）：仅空闲且未压缩时执行；向 pi 发送 `prompt { message: "/m-pi:reload" }`，helper 扩展调用 `ctx.reload()`；完成后重新 `get_state` / `get_commands` 并刷新命令表与快照。运行中、压缩中禁用；helper 未加载时不发送，提示“关闭并重新打开会话”。
- helper 扩展随 m-pi 发布，通过 `-e` 显式加载；不写入 `~/.pi/agent/extensions`，也不依赖项目 `.pi/extensions`。pi 的 `reload` 会重新解析 `-e` 路径，helper 自身也会被重新加载。
- 重命名：会话在运行时直接 `set_session_name`；未运行时短暂启动一个不带 prompt 的 RPC 进程，改名后关闭。启动失败则先写应用元数据并标记待同步，下次打开时补写。
- 关闭进程（右键）：`abort`（如在运行）→ 关闭 stdin → 等待退出 → 超时向该会话的整个进程组发 `SIGTERM` → 再超时 `SIGKILL`；列表行和会话文件保留。pi 启动的 bash 工具和扩展子进程也属于这个进程组，随会话一起结束。
- 服务退出 / 重启：systemd 以 `KillMode=control-group` 结束整个进程组，pi 子进程一并退出。启动时把元数据中仍标记为运行中的会话改为"已完成（未读）"，在对话里显示"上次运行被中断"，不自动重发 prompt。
- 服务异常崩溃：同样在下次启动时按元数据标记中断；依赖 systemd 清理子进程，V1 不做 PID 文件清理。
- 浏览器断线：pi 进程不受影响；重新连接时先取快照，再恢复实时事件。
- 同一会话不要同时在控制台和终端里操作。pi 1.6 的会话文件没有跨进程锁；V1 不做写冲突检测，界面文档明确提示。

### 5.9 项目信任

RPC 模式无法显示 pi 内置的项目信任提示。应用跟随 pi 的规则，但把选择提前到"添加项目"时：

- 添加项目对话框里有一个开关"信任并加载该项目的 .pi 配置、技能与扩展"，默认关闭。
- 打开时，该项目启动的每个会话都带 `--approve`；关闭时带 `--no-approve`。
- 应用不写 `~/.pi/agent/trust.json`；项目设置保存在应用元数据里。
- 与终端 pi 的保存决策可能不同：终端按 pi 自己的规则，控制台按这里的开关。文档里说明这一点。
- 项目里的 `AGENTS.md`、`CLAUDE.md` 等上下文文件无论信任与否都会加载，界面在开关旁给出说明。

### 5.10 与终端 pi 的关系

- 设置、认证、模型、技能、扩展、会话文件全部共用 `~/.pi/agent`。
- 控制台创建的会话，在终端里 `pi --resume` 的列表中出现，服务关闭后可以在终端继续。
- 控制台不扫描、不展示终端里创建的会话。
- 文档和界面都提示：同一会话不要同时在控制台和终端里操作。

### 5.11 TUI 能力对等清单

总目标要求功能对齐，不要求交互形式一致。下表把 TUI 的主要能力逐项映射到 Web；V1 项要求功能可用，V2 项后续补齐（标“可选”的按实际需要决定）；“不做”项是用户明确接受的交互差异（扩展参数补全、外部编辑器、自定义 TUI 界面等），不计入功能缺口；“待定”项需要产品决定。

| 领域 | TUI 能力 | Web 计划 | 阶段 |
|---|---|---|---|
| 会话 | 新建、恢复、改名、统计、压缩 | 应用命令 + RPC | V1 |
| 会话 | 复制最后一条回复、导出 HTML | 浏览器剪贴板 `/copy`；`/export` 走 `export_html` | V1 |
| 会话 | 分支、树、fork、clone、导入 | RPC 已有 fork/clone/get_tree；需要分支/树 UI | V2 |
| 模型 | `/model`、`/thinking` | 底部选择器 + 命令 | V1 |
| 配置 | `/scoped-models`、`/settings`、`/login`、`/logout`、`/llama`、MCP 管理 | Web 设置/认证/MCP 页，或 CLI/配置文件 | V2 |
| 项目 | `/trust` | 添加项目时决定 | V1 |
| 运行 | `/reload` | helper 扩展原地重载 | V1 |
| 帮助 | `/hotkeys`、`/changelog` | Web 帮助/关于面板 | V1（等价） |
| 命令 | `/` 命令菜单、扩展/模板/技能命令 | 命令面板 | V1 |
| 扩展 | 标准对话框 confirm / select / input / editor | 输入框上方的等待栏 | V1 |
| 扩展 | 自定义 UI（custom / header / footer / working indicator / editor component） | 明确忽略；依赖它的扩展按不支持处理 | 不做 |
| 命令 | 扩展命令的参数补全 | 交互增强，不做；命令本身仍可执行 | 不做 |
| 输入 | 多行、IME | Web 输入框 | V1 |
| 输入 | 图片粘贴 | 功能项，可选 | V2/可选 |
| 输入 | `!` / `!!` bash | 与“不在浏览器提供 shell”冲突，需产品决定 | 待定 |
| 输入 | 排队、steer、follow-up | RPC 已支持 | V2 |
| 输入 | `@` 文件提及、路径补全 | 服务端 fd 搜索 + 前端弹层；只插入相对路径 | V2 |
| 输入 | 外部编辑器 | 交互项，不做 | 不做 |
| 对话 | 流式、Markdown、代码、思考、工具、bash、diff、扩展弹窗 | 原生聊天 | V1 |
| 状态 | 未读、通知、工作状态 | 左栏/标题/通知/状态点 | V1 |
| 外观 | 主题、键位 | Web 自己的亮/暗主题（默认跟随系统，侧栏切换并持久化）和快捷键 | 不共用 pi 主题；暗色采用 IDEA New UI 色板 |
| 其他 | `/share`、`/bug`、`/quit` | `/quit`=关闭会话；`/share`、`/bug` 忽略 | V1 / 不做 |
| 终端专属 | tmux、termux、终端设置 | 不适用 | 不适用 |

## 6. 技术设计

### 6.1 总体结构

```text
┌──────────────────────────── 浏览器（React） ────────────────────────────┐
│ 登录页 / 会话列表 / 对话区 / 输入区 / 扩展弹窗 / 模型选择                 │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTPS(可选) + WebSocket（Cookie 鉴权）
┌───────────────────────────────▼───────────── Linux 服务器 ───────────────┐
│ m-pi Node 服务（TypeScript，systemd 常驻）                                 │
│   认证 / 静态资源 / REST / WebSocket Hub                                  │
│   SessionManager ── 每个活动会话一个 RpcSession ── stdio JSONL ── pi       │
│       │  状态机、标题、未读、快照、扩展 UI 转发                            │
│   元数据存储（SQLite）                                                    │
└──────────────────────────────────────────────────────────────────────────┘
```

- 浏览器不直接接触文件系统、子进程或 pi 配置。
- 所有 Node 能力集中在服务端；浏览器只拿正常化的视图数据和有限命令。
- 每个活动会话一个 `RpcSession`，由 `SessionManager` 统一管理进程、状态、快照和订阅者。
- 每个 pi 子进程通过 `-e <helperExtensionPath>` 加载一个随应用发布的 helper 扩展，只注册 `/m-pi:reload`，用于在 RPC 模式下调用 `ctx.reload()`；它不读写项目文件，不改变 pi 的权限模型。

### 6.2 技术栈

- 服务端：Node ≥ 22.19 + TypeScript；Fastify + `@fastify/websocket`（或等价的轻量 HTTP/WS 组合）；元数据用 `better-sqlite3`（同步 API，WAL），优先使用预编译二进制，必要时才在服务器上本地编译。
- 前端：React 19 + TypeScript + Vite + Tailwind CSS + Zustand；长列表用轻量虚拟滚动。
- Markdown：react-markdown + remark-gfm，禁用原始 HTML；代码高亮用 Shiki。
- Diff：npm `diff` 包，自绘 unified diff 组件，不引入 Monaco。
- 共享代码：事件归约、快照类型放在 `shared/`，服务端和前端共用同一套 TypeScript 类型与归约函数。
- 测试：Vitest（分帧、归约、状态、鉴权）；Playwright（服务 + 假 pi 的端到端）；真实 pi 冒烟。
- 打包：Vite 产出静态文件，Node 服务直接托管；单个 systemd 单元。

### 6.3 浏览器—服务协议

**HTTP（request/response）**

- `POST /api/login`、`POST /api/logout`、`GET /api/me`
- `GET /api/projects`、`POST /api/projects`、`PATCH /api/projects/:path`、`DELETE /api/projects/:path`（移除项目及其会话元数据；运行中的会话先结束进程，不删 pi 会话文件）
- `GET /api/fs/list?path=`：服务端目录浏览器，返回子目录列表
- `GET /api/sessions`：会话摘要列表
- `POST /api/sessions`：在指定项目下创建会话
- `PATCH /api/sessions/:id`：重命名
- `POST /api/sessions/:id/read`：标记已读
- `GET /api/sessions/:id/export?format=html`：导出当前会话；服务端调用 `export_html` 写临时文件后返回下载
- `GET /api/sessions/:id/mentions?q=<prefix>&limit=50`：文件提及/路径补全候选；按会话所属项目目录用 `fd` 搜索（`q` 按固定字符串处理），只返回相对路径和类型（file / dir），不读取文件内容
- `DELETE /api/sessions/:id`：从列表移除（不删 pi 会话文件；运行中则先 abort 并结束进程组）

**WebSocket `/ws`**

客户端 → 服务端：

- `subscribe { sessionId }` / `unsubscribe { sessionId }`
- `prompt { sessionId, text }`
- `abort { sessionId }`
- `runCommand { sessionId, requestId, name, args }`：执行服务端应用命令（如 `/new`、`/name`、`/compact`、`/session`、`/reload`）；pi 命令仍走 `prompt`
- `refreshCommands { sessionId }`：手动刷新命令表
- `closeSession { sessionId }`
- `setModel { sessionId, provider, modelId }`
- `setThinkingLevel { sessionId, level }`
- `extensionResponse { sessionId, requestId, response }`
- `reconnectSession { sessionId }`

服务端 → 客户端：

- `snapshot { sessionId, seq, state, draft, pendingExtensions, commands }`：订阅成功后的第一帧，包含当前完整视图和合并后的命令表
- `event { sessionId, seq, event }`：pi 会话事件（带单调递增序号）
- `sessionUpdate { sessionId, status, needsAction, title, lastActivityAt, lastCompletedAt, lastReadAt, error }`
- `commandsUpdate { sessionId, commands }`：命令表变化（打开会话、`/reload`、资源刷新后）
- `commandResult { sessionId, requestId, ok, data?, error? }`：`runCommand` 的结果
- `extensionUpdate { sessionId, pendingExtensions }`：弹窗队列变化（新弹窗、已回答、超时）
- `error { sessionId?, message }`
- `sessionsChanged`：项目 / 会话列表变化提示，客户端重新拉取摘要

命令表对象：`{ name, description?, source: "app" | "extension" | "prompt" | "skill", sourceTag?, argumentHint?, action?, disabledReason? }`。`action` 只用于应用命令，取值如 `model`、`thinking`、`help`、`new`、`name`、`compact`、`session`、`reload`；非 app 命令没有 action。服务端合并应用命令与 `get_commands`，去掉 `sourceInfo.path` 等绝对路径；前端按 `source` 和 `action` 决定本地处理、走 `runCommand` 还是 `prompt`。

每个连接只订阅当前打开的会话；切换会话时退订旧的、订阅新的。服务端在同一事件循环内生成快照并登记订阅者，保证快照与后续事件之间不丢帧。

V1 只接受一个活动 WebSocket 连接。新的登录连接建立时，服务端关闭旧连接；旧页面收到 `error { code: "taken-over" }` 后显示"已在另一处打开"，不再自动重连。

### 6.4 pi 进程封装与 RPC

**启动参数**

- 新建：`pi --mode rpc --session-id <uuid> -e <helperExtensionPath> --name <title> [--approve|--no-approve]`
- 恢复：`pi --mode rpc --session <sessionFile> -e <helperExtensionPath> [--approve|--no-approve]`
- cwd 固定为项目目录；不传 `--no-session`。
- `helperExtensionPath` 固定为应用安装目录下的 `extensions/m-pi-helper.js`；启动前校验存在、是文件、路径在应用目录内，不来自项目配置或用户输入。
- 使用 `spawn`，`stdio: ['pipe','pipe','pipe']`，在 POSIX 上 `detached: true` 建立独立进程组；stderr 全量写日志文件，不解析为协议。
- 服务账户的 shell 环境可能与 SSH 不同；pi 路径支持配置，默认在 `PATH` 查找，找不到时在配置里指定绝对路径。

**协议客户端**

默认使用 pi 包导出的 `RpcClient`（版本与应用锁定）；若它在服务端环境不合适，再按 `rpc.md` 自实现一个约 200 行的客户端。无论哪种，必须满足：

- 严格 JSONL：只在 `\n` 分帧，行尾可选 `\r` 去掉；不得使用 Node `readline`（它会在 U+2028 / U+2029 处错误切分）。
- 每行 `JSON.parse`；区分命令响应（按 `id` 关联）、会话事件、`extension_ui_request`、解析错误。
- 写命令：单行 JSON + `\n`，遵守背压；命令带自增 `id`。
- 持续读取 stdout，避免管道塞满导致 pi 停住。
- 命令超时：`get_state` / `get_entries` 等 10 秒；`prompt` 不设超时（运行时长由事件决定）；超时后向 UI 报错但不盲目重发。
- 关闭：关闭 stdin，等待有序退出（最长 5 秒），再向进程组发 `SIGTERM`，再超时发 `SIGKILL`；意外退出时写入错误并标记未读。按进程组结束，避免 bash 工具和扩展子进程成为孤儿。

**V1 使用的命令**

- `prompt`、`abort`
- `get_state`、`get_entries`（含 `since` 游标）
- `get_commands`
- `set_model`、`get_available_models`
- `set_thinking_level`、`get_available_thinking_levels`
- `set_session_name`
- `compact`、`get_session_stats`
- `export_html`
- `extension_ui_response`

`get_commands` 只返回扩展命令、提示模板和技能命令，不包含 TUI 内置命令；内置命令由应用命令表处理，不能通过 `prompt` 发送。V1 不用的命令：`new_session`、`switch_session`、`fork`、`clone`、`steer`、`follow_up`、`bash`、图片 prompt 等。

**Helper 扩展（`/reload`）**

随 m-pi 发布一个很小的 ESM 扩展 `extensions/m-pi-helper.js`：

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

- 每个会话进程通过 `-e` 显式加载；路径由应用安装目录解析并在启动前校验。不写入 `~/.pi/agent/extensions`，不改用户的 pi 配置；pi 的 `reload` 会重新解析 `-e` 路径，helper 自身也会被重新加载。
- 命令表里隐藏 `m-pi:reload`，只暴露应用命令 `/reload`；`/reload` 发送 `prompt { message: "/m-pi:reload" }`。这是应用发起的内部命令，`handled` 响应不显示通用系统行，成功后显示一条“资源已重载”。
- `ctx.reload()` 会重新加载扩展、技能、模板和上下文文件；完成后应用重新 `get_commands`，并通过 `commandsUpdate` 刷新前端。运行中或压缩中 pi 会拒绝，应用提前禁用 `/reload`。
- 如果 `get_commands` 中没有 `m-pi:reload`（helper 未加载或版本不兼容），`/reload` 置灰并提示“关闭并重新打开会话”；其他命令不受影响。

**RPC、SDK 与扩展的分工**

- 活动会话只由一个 pi RPC 子进程拥有；这个进程是会话文件的唯一写入者。
- 进程内能力优先通过 pi 扩展（helper）提供，例如 `/m-pi:reload` 调用 `ctx.reload()`。扩展运行在 RPC 进程内，能拿到 RPC 没暴露的会话能力。
- 不在服务端进程内用 SDK 驱动活动会话：RPC 和 SDK 各自创建 `AgentSession`，同一会话文件没有跨进程锁，双写会分叉；SDK 默认也不会加载 CLI 的 codemode / tool_search / MCP 等内置扩展，行为会和 RPC 不一致。
- SDK 可以和服务端共存，但只用于不拥有活动会话的辅助任务（例如独立的测试或离线分析进程）；V1 不引入。
- 如果以后出现必须实现、但 RPC 和扩展都拿不到的会话功能（当前功能对齐清单里没有这种项），两条路：
  1. 推动 pi 上游增加 RPC 命令（例如 `get_command_completions`），保持现有架构；
  2. 把会话驱动改成 SDK worker：每个会话一个子进程，用 SDK 直接跑，再自定义协议。这样能拿到 `session.extensionRunner.getRegisteredCommands()` 里的参数补全、设置/认证等更多 API，但需要自己维护命令/事件协议、扩展 UI 转发和进程生命周期。注意：SDK worker 能补参数补全，但也不能把任意 TUI 自定义组件渲染成 Web UI；那仍然需要方案 C 或上游协议。
- 结论：V1 的组合是“RPC 拥有会话 + 扩展补充进程内能力”，不是“RPC 和 SDK 同时驱动一个会话”。这个组合能覆盖会话控制、标准扩展对话框和进程内动作；下面这些补不齐的项已接受为不做或降级，不阻塞功能对齐。

**RPC + 扩展补不齐的 TUI 能力（已接受为不做/降级）**

- 扩展参数补全：`get_commands` 和 `pi.getCommands()` 只返回命令元数据，不返回 `getArgumentCompletions`；helper 扩展也拿不到其他扩展的回调。这是交互增强，命令本身仍可执行。
- 扩展自定义 UI：RPC 模式下 `ctx.ui.custom()` 返回 undefined；`setHeader`、`setFooter`、`setWorkingMessage`、`setWorkingVisible`、`setWorkingIndicator`、`setHiddenThinkingLabel`、`addAutocompleteProvider`、`setEditorComponent`、`getEditorText` 是 no-op 或空值；主题 API 不支持。`setWidget` 只支持字符串行，不支持 component factory。依赖这些界面的第三方扩展按不支持处理。
- TUI 内置管理命令：`/settings`、`/login`、`/logout`、`/scoped-models`、`/llama`、`/mcp` 没有对应的 RPC 命令或扩展 setter。Web 需要自建设置/认证/MCP 页面，或调用 pi CLI/改配置文件；这是功能项，列入 V2。
- 终端专属：keybindings、主题、tmux/termux、终端图片协议等，Web 只能用自己的等价物，不能共用 TUI 的实现。
- 结论：这些是交互/渲染层面的缺口，不是功能对齐的阻塞项。V1 不需要 SDK worker，也不需要终端回退；用 RPC + helper + Web 自建即可。若将来要求第三方扩展的 TUI 界面 1:1，才需要考虑方案 C（浏览器终端 + PTY）或上游可序列化 UI 协议。

**消费的事件**

- 生命周期：`agent_start`、`agent_end`、`agent_settled`
- 消息：`message_start`、`message_update`（text / thinking / toolcall delta）、`message_end`
- 工具：`tool_execution_start`、`tool_execution_update`、`tool_execution_end`
- 状态：`queue_update`、`entry_appended`、`session_info_changed`、`thinking_level_changed`
- 压缩 / 重试：映射到对话内提示
- `extension_error`：在对话里显示系统行；`/reload` 失败时用它给出原因
- `extension_ui_request`：转发 UI
- 进程退出 / stderr：错误处理

### 6.5 对话重建与流式

- `get_entries` 返回 append-only 树（`id` / `parentId`），含已放弃的分支；从 `leafId` 回溯到根，只渲染当前分支。
- entry 类型映射：
  - `message`：按 role 渲染（user / assistant / toolResult / bashExecution / custom / branchSummary / compactionSummary；未知 role 降级为纯文本）。系统提示不渲染。
  - `compaction`：分隔提示。
  - `custom_message`：`display: true` 时作为系统行；无展示内容的 `custom` 忽略。
  - `session_info`：标题以 pi 的 `name` 为准，更新列表。
  - `branch_summary`、`model_change`、`thinking_level_change`、`context_edit`：作为轻量系统行或忽略。
- 服务端为每个活动会话维护一份归约后的视图（消息、工具卡片、草稿、状态、待回复的扩展请求），订阅时直接发送快照。
- 流式草稿在服务端归约，`message_end` 到达后整条替换；前端只负责渲染快照和增量，不在本地重新拼装协议。
- 工具调用与结果以 `toolCallId` 为准；实时状态来自 `tool_execution_*`，最终状态以 `message_end` / entries 为准。
- 运行状态只以 `agent_start` / `agent_settled` 为准。`prompt` 的 `disposition` 用于显示 `handled` 系统行和排队判断，不用来判断一轮工作是否结束。
- 事件与 `get_entries` 的竞态：订阅快照与事件在同一事件循环内完成；重连时重新取快照，不做跨连接的增量重放。

### 6.6 数据与配置

**应用元数据**存 SQLite，位于服务配置的 `dbPath`（默认 `~/.local/state/m-pi/m-pi.db`）。对话正文仍然只存在 pi 的 JSONL 会话文件里，数据库不保存消息内容。选 SQLite 而不是单个 JSON 文件，是为了事务写入、不必整文件重写，以及以后加搜索/统计时不用换存储；代价是多一套 schema 和迁移，驱动用成熟的 `better-sqlite3`，代价是多一个原生模块。

启动时打开数据库并执行迁移（`PRAGMA user_version`），开启 `journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。V1 schema：

```sql
CREATE TABLE projects (
  path           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  trust_project  INTEGER NOT NULL DEFAULT 0,
  added_at       TEXT NOT NULL
);

CREATE TABLE sessions (
  id                 TEXT PRIMARY KEY,          -- 应用生成的 UUID，同时作为 pi 的 --session-id
  session_file       TEXT,                      -- pi 的 JSONL 路径；首条消息前可能为空
  project_path       TEXT NOT NULL REFERENCES projects(path) ON DELETE CASCADE,
  title              TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  last_activity_at   TEXT NOT NULL,
  last_completed_at  TEXT,
  last_read_at       TEXT,
  running            INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  title_sync_pending INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_sessions_project_activity
  ON sessions(project_path, last_activity_at DESC);
CREATE INDEX idx_sessions_unread
  ON sessions(last_completed_at, last_read_at);
```

- 对话正文以 pi 的会话文件为唯一事实；应用不复制消息内容。
- 标题以 pi 的 `sessionName` 为准，数据库缓存一份。
- 未读 = `lastCompletedAt > lastReadAt`。
- `running` 用于服务重启后判断"上次运行被中断"。
- 首条消息前 `sessionFile` 可能不存在；从未发过消息的会话不写入数据库。
- 元数据变更以单条 upsert/update 语句提交；只在状态、标题、已读、活动时间变化时写库，不随流式 token 写。
- 删除项目时 `ON DELETE CASCADE` 清理其会话元数据；pi 会话文件不动。
- 启动时执行 `PRAGMA integrity_check`；失败则拒绝启动并保留数据库文件，打印路径与恢复指引，不静默重建。

**服务配置**位于 `~/.config/m-pi/config.json`（权限 600）：

```json
{
  "host": "10.8.0.2",
  "port": 8787,
  "password": { "algo": "scrypt", "salt": "...", "hash": "..." },
  "cookieSecret": "...",
  "piPath": "/home/me/.local/bin/pi",
  "dbPath": "/home/me/.local/state/m-pi/m-pi.db",
  "logDir": "/home/me/.local/state/m-pi/logs",
  "secureCookie": false
}
```

- 首次部署用 `m-pi set-password` 生成盐和哈希并写配置；没有配置时服务拒绝启动并打印指引。
- Cookie 签名密钥随机生成，首次启动写入配置。
- 不存模型密钥，不复制 `~/.pi/agent/auth.json`。
- 文件提及使用 `fd`；`fdPath` 可选，默认从 `PATH` 查找，找不到时回退到 pi 管理安装目录里的 `fd`；都不可用时功能降级为手写路径。

### 6.7 部署

- 构建：`npm ci && npm run build`，产出服务端 JS 和前端静态文件；同时把 `extensions/m-pi-helper.js` 复制到产物目录，服务启动时按应用根目录解析并校验。
- `better-sqlite3` 是原生模块：`npm ci` 时优先使用预编译二进制；服务器架构没有预编译包时，需要 `python3`、`make`、`g++` 才能编译。升级 Node 后执行 `npm rebuild better-sqlite3`。
- systemd 单元示例要点：
  - `User=<普通账户>`、`WorkingDirectory=/opt/m-pi`、`ExecStart=/usr/bin/node dist/server/index.js`
  - `KillMode=control-group`，确保 pi 子进程随服务一起退出
  - `Restart=on-failure`、`After=network.target`
  - 环境变量里设置 `NODE_ENV=production` 和配置路径（如 `M_PI_CONFIG`）
- 服务启动后监听配置地址；浏览器访问 `http://<vpn-ip>:8787`。
- 升级 pi：pi 自身升级不影响应用，因为走进程边界；启动会话时检查 pi 版本 ≥ 1.6，不满足则显示引导。
- 日志：服务日志写 stdout，由 journald 收集；每个 pi 会话的 stderr 写 `logDir/<sessionId>.log`，V1 不做自动轮转（部署文档提示用 logrotate 或临时清理）。
- 数据备份：数据库使用 WAL；部署文档给出 `sqlite3 m-pi.db ".backup backup.db"` 的示例。V1 不做自动定时备份。

### 6.8 安全

- 服务以普通账户运行，pi 能做什么取决于该账户的 OS 权限；应用不提升权限，不绕过 pi 的权限模型。
- 口令哈希使用 Node 内置 `crypto.scrypt`，不额外引入哈希依赖；比较使用恒定时间比较。
- 登录 Cookie 为 HttpOnly、SameSite=Lax；`secureCookie` 打开时加 Secure。
- 所有写操作校验 `Origin`/`Referer` 与 Host 一致；WebSocket 升级同样校验。
- 前端设置 CSP：只允许同源脚本/样式/连接，禁止内联脚本和远程资源。
- Markdown 禁用原始 HTML，链接只允许 http/https。
- 项目路径经过规范化与存在性校验；不把任意用户输入拼接进 shell 命令（启动 pi 用参数数组，不经过 shell）。
- 文件提及搜索限定在会话所属项目目录；`fd` 用参数数组启动，不经过 shell；不跟随指向项目外的符号链接；只返回相对路径，不读取文件内容，结果数量有上限。
- helper 扩展路径由应用安装目录决定，不来自项目配置或用户输入；启动前校验路径规范，拒绝加载项目目录下的同名文件。
- 命令表下发给浏览器前去掉 `sourceInfo.path` 等绝对路径，只保留来源类型、scope 和转义后的描述。
- 安全边界是 VPN + 口令；界面和部署文档明确：不要在没有 VPN 保护的情况下把端口暴露到公网，除非在前面加 TLS 反向代理。
- 会话文件并发：应用与终端同时写同一会话存在风险，V1 只做文档提示，不做锁。
- 浏览器断线不清理会话；只有服务停止才结束进程。

### 6.9 错误与边界

| 情况 | 行为 |
|---|---|
| pi 未安装 / 版本过低 | 页面显示引导：安装/升级说明、当前检测结果、重新检测按钮 |
| Node 版本过低 | 服务启动失败并在日志中说明需要 ≥ 22.19 |
| 配置文件缺失 / 口令未设置 | 服务拒绝启动，打印 `m-pi set-password` 指引 |
| 数据库损坏 / 迁移失败 | 拒绝启动，保留数据库文件，日志与页面给出路径；不静默重建覆盖 |
| 项目目录不存在 / 无权限 | 添加失败并提示；已有项目行标红，阻止新建会话 |
| 已有消息但会话文件损坏/丢失 | 右栏显示错误，行标记不可用；可从列表移除，不自动删文件 |
| 新建后从未发消息 | 不写入持久化元数据，重启后不出现 |
| 模型认证失败 | 显示 pi 返回的错误；不提供自动重发，用户查看对话后自行决定是否再发一次 |
| 运行中进程崩溃 | 状态置为已完成（未读），插入错误记录，提供"重新连接" |
| 服务重启 | 运行中的会话标记已完成（未读），显示"上次运行被中断"，不自动重发 |
| 扩展弹窗超时 | pi 自动按默认值继续；应用关闭弹窗并记录 |
| prompt 以 `handled` 返回 | 不进入运行中，显示系统行；状态不变 |
| 输入 TUI 独有命令 | 显示“Web 端暂不支持”系统行，不发送给模型 |
| `/reload` 时 helper 缺失 / 加载失败 | `/reload` 置灰，提示重新打开会话；其他命令不受影响 |
| `ctx.reload()` 失败 / 运行中重载 | 显示错误系统行；不重启进程；空闲后再试或重新打开会话 |
| `get_commands` 超时 / 失败 | 面板只显示应用命令，手输仍可用；后台重试 |
| `fd` 不可用 / 文件提及搜索失败 | 弹层提示“无法搜索文件”；输入仍可手写路径发送 |
| 命令名与内置冲突 | 应用命令优先；pi 命令有别名则显示别名，否则隐藏 |
| 用户中止 | `abort` 后等待 `agent_settled`，状态变为已完成，保留已生成内容 |
| WebSocket 断开 | 顶部提示；自动重连后取新快照；pi 进程不受影响 |
| 发送后、响应前 WebSocket 断开 | 提示"发送状态未知"；重连后以快照为准，不自动重发 |
| 单个会话关闭时有 bash / 扩展子进程 | 按进程组结束，不留孤儿 |
| 多个扩展请求并发 | 输入框上方的等待栏按到达顺序排队，逐个回答；行上保持“待确认”标记 |
| 从列表移除运行中的会话 | 确认后 abort + 结束进程组，再删除元数据 |
| 登录失败过多 | 5 分钟内限速；提示稍后再试 |
| 浏览器不支持通知 / 非安全上下文 | 只显示未读标识，不报错 |
| 同一会话在终端同时操作 | 不检测；文档与界面提示不要这样做 |

### 6.10 测试与验收

**自动化**

- 单元：JSONL 分帧（LF / CRLF / JSON 内的 U+2028）、命令与响应关联、事件归约、未读计算、分支回溯、口令哈希与恒定时间比较、路径校验、`handled` 后跟随 `agent_start` 的状态归约、多个扩展弹窗的队列顺序、数据库迁移与项目删除的级联清理。
- 命令：应用/pi 命令合并与同名优先级、模糊匹配、TUI 独有命令拦截、模板 `argument-hint` 解析、命令表去除绝对路径、`/reload` 的禁用条件。
- 进程：关闭单个会话时能结束整个进程组（用一个会派生子进程的假 pi 验证）。
- 集成：假 pi RPC 脚本（Node）实现 prompt、abort、get_state、get_entries、get_commands、compact、get_session_stats、extension_ui_request 和预置事件流；用真实 WebSocket 客户端验证登录、订阅、流式、停止、重连、服务重启标记。
- 命令集成：验证 `runCommand`、`commandsUpdate`、`/reload` 发送 `/m-pi:reload` 后重新拉取命令表，以及 helper 缺失时的降级。
- 文件提及集成：验证按会话项目范围搜索、只返回相对路径、limit 生效、请求取消能结束 `fd` 进程、符号链接不逃出项目。
- 端到端：Playwright 启动服务 + 假 pi，覆盖登录、添加项目、新建会话、流式显示、状态切换、未读、刷新恢复、第二个连接接管、发送后断开不自动重发。
- 端到端命令面板：输入 `/`、键盘/鼠标选择、`/model` 打开选择器、中文输入法组合期间 Enter 不触发、`/settings` 被拦截。
- 端到端文件提及：输入 `@` 触发候选、键盘/鼠标选择、目录继续下钻、含空格路径自动加引号、邮箱地址不触发、`fd` 失败时降级。
- 真实 pi 冒烟：在服务器临时目录启动真实 pi 会话，发送简单 prompt，验证文本、工具调用、停止和恢复。
- 真实 pi `/reload` 冒烟：在会话中新增一个 prompt 模板或技能，执行 `/reload` 后命令表出现新命令；运行中 `/reload` 被禁用。

**手工验收清单**

1. 添加两个项目，各建两个会话，同时跑长短任务。
2. 切到别的会话，等待某会话完成：左栏变黄、标题加粗、页面标题出现未读数。
3. 点开该会话：变灰；刷新浏览器后仍为已读。
4. 运行中关闭浏览器再打开：会话仍在跑，重连后看到最新进度。
5. 运行中重启服务：重启后会话标记"上次运行被中断"，对话完整。
6. 触发扩展 confirm：输入框上方出现等待栏，选择后 pi 继续。
7. 切换模型和思考级别：下一轮生效，重新打开会话后保持。
8. 在终端 `pi --resume` 中能看到控制台创建的会话，服务停止后可以继续。
9. 发送一条被 pi 以 `handled` 接收的扩展命令：不进入运行中，出现系统行。
10. 未登录访问任意页面/API：被重定向到登录页或被拒绝。
11. 输入 `/` 弹出命令面板，能用键盘和鼠标选择；`/model` 打开模型选择器。
12. 修改一个 prompt 模板后执行 `/reload`，新命令出现在面板；运行中 `/reload` 置灰。
13. 输入 `/settings`：提示 Web 端暂不支持，模型没有收到这条文本。
14. 删除 helper 扩展后重开会话：`/reload` 置灰，其他命令和聊天正常。
15. 输入 `@src/` 选择文件后插入相对路径；含空格路径自动加引号；搜索不到时仍可手写发送。

## 7. 风险

- **pi RPC 协议变化**：应用与 pi 包版本锁定；启动时检查版本，低于 1.6 提示升级；协议解析失败时给出明确错误而不是静默。
- **Helper 扩展与 pi 扩展 API 绑定**：`ctx.reload()` 和 `-e` 在 reload 时的重新解析依赖 pi 1.6；升级 pi 时先跑 `/reload` 冒烟，失败则回退为关闭并重开会话。
- **命令表来源漂移**：`get_commands` 不包含 TUI 内置命令，也不返回扩展的参数补全；应用维护自己的内置命令表，pi 升级时对照 `BUILTIN_SLASH_COMMANDS` 更新，扩展参数按自由文本处理。
- **命令表刷新时机**：扩展、模板、技能可能在会话中变化；V1 只在打开会话、重连、`/reload` 和手动刷新时更新，不监听资源变更事件。
- **SDK 与 RPC 混用**：同一会话不能双写；SDK 只适合非活动会话的辅助任务。需要 RPC 未暴露的能力时，优先扩展 helper 或上游 RPC，不要用 SDK 另开一个会话操作同一文件。
- **TUI 对等清单遗漏**：TUI 升级可能新增能力；每次升级 pi 时对照 `slash-commands.md`、keybindings 和 5.11 清单检查，避免总目标悄悄退步。
- **扩展 UI 覆盖不全（已接受）**：RPC 模式下扩展参数补全、`ctx.ui.custom()`、header/footer、working indicator、editor component、主题等是 no-op 或不可用；helper 扩展也补不齐。用户已明确接受：第三方扩展自定义 TUI 界面忽略，交互增强不做；依赖自定义界面的扩展按不支持处理，不影响内置功能对齐。
- **当前扩展兼容性**：已安装的 magpie 与 pi-web-access 未使用 `getArgumentCompletions` 或 `ctx.ui.custom()`；pi-web-access 只用 `setWidget` 的字符串行，RPC 支持。升级或新增扩展时按 6.4 的边界检查。
- **文件提及性能**：大仓库的 `fd` 搜索可能慢；客户端防抖、取消旧请求，服务端限制结果数和超时；`fd` 不可用时降级为手写路径。
- **进程内存**：每个活动会话一个 Node 进程。5 个会话可接受；后续可做空闲进程回收（保留会话文件，重新打开时恢复）。
- **会话文件并发**：pi 1.6 没有会话锁，应用与终端同时打开同一会话可能互相覆盖；V1 只做提示，不做锁协调。
- **服务账户权限**：pi 以服务账户运行；需要 sudo 的系统升级操作无法在 Web 端交互式输入密码，需要在服务器上配置免密 sudo 规则或改用终端。
- **浏览器安全上下文**：非 HTTPS 的 VPN 地址不是安全上下文，系统通知和部分剪贴板 API 不可用；V1 用未读标识兜底，需要系统通知时加反向代理 + TLS。
- **长会话快照体积**：订阅时发送完整视图，超长会话的首屏和重连传输会变大；V1 接受，后续可做分页或增量快照。
- **pi 的模型配置**：服务器上的 pi 必须已完成 provider/模型认证；应用只做检测和错误展示，不代管认证。
- **better-sqlite3 的原生模块**：它依赖 Node ABI，升级 Node 后需要重新安装或编译。服务器上优先使用预编译二进制；没有对应架构的包时需要 `python3`、`make`、`g++`。部署文档写明这一点。

## 8. 留给实现者的决定

- Fastify 的具体版本与 WebSocket 插件；若选 Express 等价替换。
- `better-sqlite3` 的具体版本、WAL 参数与迁移文件组织。
- 是否直接使用 pi 包导出的 `RpcClient`：默认使用；若与服务端构建方式冲突，再按文档自实现。
- 口令哈希参数、Cookie 有效期与限速窗口的具体数值。
- 虚拟滚动阈值、流式更新的批处理节奏。
- diff 生成的具体算法与"基于当前文件重建"的提示文案。
- 工具调用摘要的样式与折叠规则。
- 通知合并窗口与文案。
- 左栏宽度限制、列表行高、移动端窄屏的最低可用布局。
- 日志轮转方式与保留天数。
- 目录浏览器的交互细节（面包屑、快捷路径、隐藏目录是否显示）。
- 图标与最终产品名。

## 9. 已确认的产品决定

1. 以 pi 为内核，Web 端只提供交互，不重写 agent、模型和工具。
2. 每个会话一个 pi RPC 子进程；会话可同时运行，切换和关闭浏览器都不中断。
3. 左栏按项目分组的会话列表，右侧原生聊天；没有全局顶部栏。
4. 会话属于一个项目目录，不做跨目录混合上下文。
5. 只有三种可见状态；错误内联显示，不新增状态。
6. 运行中不允许排队或 steer，只允许停止。
7. 应用只管理自己创建/打开的会话；终端会话不接管。
8. 对话正文以 pi 的 JSONL 会话文件为唯一事实；应用只存元数据。
9. 单用户、单口令；以 VPN 为访问边界，不内置 TLS。
10. 界面语言为中文。
11. 不做文件树、编辑器、终端、git 面板；代码修改全部交给 pi。
12. 未读优先用左栏和页面标题表达；系统通知只在安全上下文下尝试。
13. 项目信任在添加项目时决定，通过 `--approve` / `--no-approve` 执行，不写 pi 的 `trust.json`。
14. 服务重启后不自动恢复运行中的会话，标记为中断并保留对话。
15. 控制台元数据存 SQLite；对话正文仍以 pi 的 JSONL 会话文件为唯一事实，数据库不复制消息内容。
16. 输入 `/` 打开命令面板；应用命令与 pi 资源命令合并展示，TUI 独有且 RPC 不可用的命令不展示，手动输入时拦截。
17. `/reload` 通过随应用发布的 helper 扩展在 pi 进程内调用 `ctx.reload()` 实现，不重启会话；运行中/压缩中禁用。
18. 活动会话只由 RPC 子进程拥有；SDK 不参与活动会话；进程内能力通过 helper 扩展补充。
19. 界面采用“紧凑指挥台”单方案：暗色使用 IntelliJ IDEA New UI 色板，亮色使用冷白蓝；默认跟随系统，侧栏底部可切换日/夜并持久化。
20. 扩展确认/选择/输入使用输入框上方的等待栏，不使用模态；有待回答请求的会话行显示“待确认”。
21. 左栏不显示 VPN 或网络状态；项目行使用文件夹图标、运行/未读计数和动画折叠，会话列表缩进并带引导线。

## 10. 评审后补充的决定（实现前可推翻）

以下是设计评审提出的问题，逐条定下的做法。这些是设计者的判断，不是使用者逐条确认过的；如果与实际使用习惯不符，可以在实现前改。

1. **扩展请求的发现方式**：不新增状态，只在会话行上加“待确认”子标记；请求在当前会话输入框上方以等待栏呈现，按到达顺序排队，不劫持另一个会话的界面；页面不可见或正在看别的会话时给一次提示。
2. **移除语义**：移除会话或项目都要求确认；运行中先 abort 并结束整个进程组；只删应用元数据，不删 pi 会话文件；V1 不提供"重新打开已有会话文件"的入口。
3. **连接模型**：V1 只允许一个活动的控制台连接；新连接接管，旧页面停止自动重连。不做多标签页/多设备的已读与弹窗同步。
4. **运行状态的事实来源**：`agent_start` / `agent_settled`，不是 prompt 的 disposition。`handled` 之后扩展可能自己启动工作，界面必须靠生命周期事件跟上。
5. **发送失败**：不做自动重发，也不承诺 prompt 幂等；断线后以服务端快照对账，由用户决定是否手动再发。
6. **并发弹窗**：按队列处理，不假设同一时刻只有一个。
7. **进程清理**：每个 pi 进程单独成组，关闭单个会话时按进程组结束，覆盖 bash 工具和扩展子进程；服务整体停止由 systemd 的 `KillMode=control-group` 兜底。
8. **`write` 的展示**：显示写入内容卡片，不做无法重建的旧内容 diff；`edit` 使用 pi 结果里的 `details.diff` / `details.patch`。
9. **元数据存储**：使用 SQLite（`better-sqlite3`），只存项目、会话、已读等元数据；pi 的 JSONL 仍是对话正文的唯一来源。
10. **命令补全与文件提及的边界**：`get_commands` 只给扩展命令、模板和技能，且不返回扩展的参数补全；V1 的应用命令参数补全由 Web 实现，扩展参数按自由文本处理。扩展参数补全属于交互增强，不做；`@` 文件提及和路径补全列为 V2，由服务端 `fd` 搜索 + 前端弹层实现，只插入相对路径、不读文件内容。扩展自定义 UI 不属于 helper 可补范围，明确忽略。
11. **RPC/SDK 组合边界**：同一条活动会话不做 RPC+SDK 双驱动；SDK 只用于非活动会话的辅助任务。功能对齐不需要 SDK worker；只有将来出现 RPC 未暴露且必须实现的功能时再评估。
12. **目标定义**：功能对齐，不要求交互形式与 TUI 一致；第三方扩展的自定义 TUI 界面忽略，依赖它的扩展按不支持处理。V1 用 RPC + helper + Web 自建，不需要方案 C 或终端回退。