# 输入区模型选择器与上下文占用设计

状态：已实现（2026-12-01）。本文记录当时的设计。当前选择器采用[两级菜单](2026-12-02-m-pi-model-picker-menu-design.md)。

日期 2026-12-01。用户已确认三项方向：用户消息气泡的复制按钮不再占位；模型选择器改为“模型在上、思考强度在下”的竖向面板；模型列表平铺并带上 `provider/` 前缀；上下文占用由服务端缓存并随 V2 快照/补丁推送。视觉参考：[model-picker-b-flat.html](../../../.superpowers/brainstorm/2796637-1796134396/content/model-picker-b-flat.html)。

## 问题与目标

当前输入区和对话区有三处体验问题：

- 用户消息气泡右侧总有一块空白。原因是复制按钮只设了 `opacity-0`，仍参与布局，占着图标宽度和 `gap`。
- 模型选择器是 560px 双栏浮层：左边模型列表、右边思考级别；触发按钮只是输入框右下角一行小字。用户希望改成 Codex 风格：模型在上，思考强度在下，思考强度用左右拖动的滑杆选择。
- 输入区没有当前上下文占用量。pi 已经有 `contextUsage`，但只在 `/session` 命令里以 JSON 显示。

目标是让输入区更紧凑、模型切换更直接，并让上下文占用随时可见；桌面和手机浏览器都要可用。

## 非目标

- 不改 pi 内核、模型接入、思考级别来源、会话 JSONL 或命令表。
- 不做上下文明细面板、token 成本统计、上下文裁剪建议。
- 不把 `contextUsage` 写入 SQLite；它只属于当前运行时视图。
- 不新增 HTTP 轮询接口，也不新增 WebSocket 消息类型。
- 不改变单连接、单一写入者和 V2 的 Snapshot + Patch 模型。
- 不改变模型切换和思考级别切换的既有语义：只影响下一轮对话。
- 不支持“给未选中的模型预设思考级别”；先选模型，再调滑杆。这是本次为简化交互而收窄的旧行为。

## 约束

- 视觉沿用 `client/src/styles.css` 的 IDEA Dark 变量和现有字号层级。
- 手机窄屏必须可操作；软键盘弹出时输入区保持可用。
- 协议保持向后兼容：`contextUsage` 是可选字段，不提升 `PROTOCOL_VERSION`。旧客户端忽略它，新客户端连接旧服务端时隐藏环形。
- 上下文统计失败不能影响对话、模型切换或输入；环形只是信息展示。
- 模型列表的排序沿用现有 `buildModelGroups` 的顺序：接管的 provider 在前，外部 provider 按字母；组内顺序不变。平铺只去掉分组标题，不重排。

## 方案与取舍

### 模型选择器：竖向面板（采用）

现状是双栏浮层，模型和思考级别并排。备选：

- **方案 A：输入框下方常驻两行控件**（上一行模型下拉，下一行滑杆）。最像 Codex，但输入区多占一行，手机上更难安排。
- **方案 B：触发按钮保持一行，点开后是竖向面板**（上面模型列表，下面思考滑杆）。用户已选 B。
- **保留双栏**：改动最小，但不符合用户要的 Codex 布局，且滑杆没有横向空间。

采用 B。触发按钮仍显示当前 `provider/model · 思考 level`；面板在按钮上方展开，桌面宽度 430px 左右；手机改为底部面板，盖住输入区，点遮罩或关闭按钮退出。

模型列表改为平铺：

- 去掉 provider 分组标题。
- 每行主标题是 `provider/modelId`，provider 前缀用弱色，模型 ID 用强色；副标题保留 `label`。
- 右侧保留上下文窗口和“推理”标记。
- 当前项打勾；新会话默认项保留星标；当前模型不在可用列表时，列表顶部保留现有警告行。
- 搜索仍按 provider、provider 显示名、modelId 和 label 过滤。
- 长名称用省略号，`title` 或可访问名称保留完整 key。
- 点击模型行立即切换模型（沿用现有 `selectModel`）。悬停只做视觉高亮，不改变滑杆绑定；键盘 ↑↓ 移动游标，Enter 才切换。
- 滑杆始终编辑当前模型；本次不保留“选中思考级别时顺带切换模型”的旧路径。要给别的模型调级别，先选中它。

面板底部保留“设为新会话默认 / 跟随 pi 默认”和当前新会话默认摘要；这是现有能力，不因改版丢失。

### 思考强度：离散滑杆（采用）

不是连续滑杆：pi 的级别是离散字符串（`off`、`minimal`、`low`、`medium`、`high`，部分模型还有 `xhigh`、`max`、`ultra`）。滑杆按实际 `levels` 动态生成档位：

- 拖动、点击轨道、点击档位文字都能切换；档位吸附。
- 键盘：焦点在滑杆上时，← → 切换一档，Home/End 到首尾。
- 拖动过程中只更新本地视觉；`pointerup` 时提交一次 `setThinkingLevel`。
- 键盘连续按键用短去抖（建议 150ms）合并提交。
- 滑杆始终以当前模型的服务端 `currentThinkingLevel` 为准；模型切换后，pi 会把级别夹到新模型支持的最近档位（通常向上），滑杆显示 `modelState` 返回的值，不显示客户端猜的第一档。
- 切换模型本身不提交 `set_thinking_level`；用户不拖滑杆就不写入级别。
- 模型不支持思考时，只显示“该模型不支持思考”，不渲染滑杆。
- 高亮但未选中的模型不参与滑杆计算；因此不再需要为非当前模型推导级别列表。

### 上下文占用：服务端缓存 + 快照/补丁推送（采用）

备选：

- **客户端定时轮询 HTTP 接口**：实现简单，但多一个端点；压缩后和运行中容易滞后，切换会话还要重新拉；与 V2 推送模型不一致。
- **客户端从 entries/usage 自行累加**：会重复 pi 的上下文估算和压缩逻辑，容易算错，不采用。
- **服务端按会话缓存，随 Snapshot/Patch 推送**（采用）。pi 的 `get_session_stats` 已经返回 `contextUsage { tokens, contextWindow, percent }`，服务端只做缓存、校验和推送。

刷新时机：

| 时机 | 说明 |
| --- | --- |
| 订阅/打开会话 | 冷启动进程后取一次；进程已存在时也补一次，保证重连后恢复 |
| 每轮 `agent_settled` 后 | 一轮结束，上下文已定型；这是环形的主要更新点 |
| `compaction_end` 后 | 压缩后 `tokens` 可能为 null，显示等待态，下一轮再更新 |
| `set_model` 后 | `contextWindow` 可能变化，需要立即刷新 |
| `reload` 后 | 会话重载后上下文可能变化，刷新一次 |

实现要点：

- `RpcSession` 增加 `contextUsage?: ContextUsage | null`、`statsInFlight?: boolean`、`statsDirty?: boolean`。
- 同一个会话最多一个 `get_session_stats` 在飞。后台刷新在飞时再次触发置 `statsDirty` 补一次；`/session` 命令复用同一在途请求。
- 异步回包必须校验 `session.proc` 仍是发起请求的进程、会话未关闭且仍在 `sessions` 表中，避免把旧进程的统计写到新会话上。
- 解析失败、RPC 失败或没有 `contextWindow` 时不报错，保留上一次已知值；从未拿到过就隐藏环形。
- `get_session_stats` 在 pi 内部按 entryCount/leafId/model 缓存；每轮一次的成本可接受。若实测大会话首次统计明显变慢，再考虑降低刷新频率，不改协议。

## 界面与交互

### 用户消息气泡

现有结构是 `article` 内 `text + 复制按钮` 的 flex 行。改为：

- `article` 保持右对齐、`w-fit`、`max-w-[90%]`、现有背景和边框；去掉 `gap-2`。
- 复制按钮绝对定位到气泡左侧：`right: calc(100% + 6px)`，垂直居中；不再参与宽度计算。
- 桌面悬停气泡或键盘焦点进入时显示；触摸设备（`hover: none`）常显，保证可发现。
- 复制按钮保留现有 `CopyButton` 的复制成功/失败反馈、可访问名称和 28px 点击区域。
- 气泡宽度在悬停前后不变；长文本仍按 `max-w-[90%]` 换行。

### 模型面板

桌面：

- 触发按钮保持输入框右下角一行，显示 `provider/modelId · 思考 level`，不可用时保持琥珀色。
- 面板锚定触发按钮，向上展开；宽度约 430px，最大高度不超过视口；点外部、Esc、关闭按钮都关闭。
- 顶部搜索框；下面是平铺模型列表（可滚动）；分隔线；思考强度滑杆；分隔线；新会话默认按钮行。
- 关闭按钮位于标题行右侧，可访问名称为“关闭模型选择器”。
- 当前项、默认项、不可用警告沿用现有语义。

手机（`< 768px`）：

- 面板改为底部面板：遮罩 + 圆角顶边 + 拖动指示条语义的装饰条（不做手势依赖）。
- 关闭按钮位于标题行右侧，搜索框位于标题行下方；模型列表限高；思考滑杆固定在下方，保证不用滚到底就能拖。
- 点遮罩、关闭按钮或 Esc 关闭；打开时输入区被面板覆盖，关闭后恢复。
- 软键盘弹出时面板仍可用；搜索框和滑杆不被键盘遮挡。

### 上下文环

- 位置：输入区底部操作区，发送键左侧、模型触发按钮左侧；桌面和手机同一位置。
- 尺寸约 20–22px，细描边圆环；轨道弱色，进度用现有 focus 蓝。
- 阈值：`percent >= 90` 用红色，`>= 75` 用琥珀色，其余用 focus 蓝；阈值只改变进度颜色，不改变布局。
- 悬停或键盘聚焦显示 tooltip：`上下文 82.4K / 200K · 41%`，下一行 `剩余 117.6K`。
- `tokens === null`（刚压缩）：显示弱色/虚化的空环，tooltip 写“上下文将在下一轮更新”；不要显示 0%。
- 没有 `contextUsage` 或 `contextWindow <= 0`：不渲染环，也不留占位，避免误导。
- 环是一个可聚焦、可点击的按钮：桌面悬停或聚焦显示 tooltip；触摸设备点击切换显示，保证没有 hover 时也能看到数字。点击不展开明细面板。
- 可访问名称包含已用、上限和百分比。
- 不使用动画追逐每次 token；数值变化时只做很短的过渡，并尊重 `prefers-reduced-motion`。

## 数据与协议

共享类型（`src/shared/session.ts`）：

```ts
export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  /** pi 给出的百分比；缺失时服务端按 tokens/contextWindow 补齐。 */
  percent: number | null;
}

export interface SessionState {
  // 现有字段不变
  contextUsage?: ContextUsage | null;
}
```

服务端解析（建议 `src/server/sessions/context-usage.ts`）：

- `parseContextUsage(value: unknown): ContextUsage | null`
- `contextWindow` 必须是有限正数；`tokens` 和 `percent` 可以是 null 或有限非负数；`percent` 缺失且 tokens 存在时按比例补齐；超过 100 保留真实值，环形显示时再截断。
- 只接受 `get_session_stats` 返回对象上的 `contextUsage` 字段；字段缺失返回 null。

服务端会话：

- `snapshotState` 把 `session.contextUsage ?? null` 写进 `SessionState.contextUsage`；这样快照、`state.patch` 和重连都自然带上。
- 刷新只调用 `emitOps(session, true)`，不新增 PatchOp，不提升协议版本。
- `sessionUpdate` 侧栏摘要不带 `contextUsage`：`sendSummary` 只发送侧栏需要的字段，避免每次摘要多传一份统计。

客户端：

- `SessionView.state.contextUsage` 由现有 `applyPatch` 的 `state.patch` 合并，无需新 reducer。
- `AppShell` 把 `view.state.contextUsage` 传给 `ChatView`，再传给 `Composer`；组件保持可注入，便于测试。
- 新增 `ContextRing` 组件（建议放在 `client/src/components/composer/` 或 `Composer` 内部），只接收 `usage`，不直接读 store。
- 数值格式化：`>= 1000` 用 `K`，保留一位小数（如 `82.4K`）；`200000` 显示 `200K`。

## 测试与验收

1. 用户气泡：悬停前后气泡宽度和右侧留白不变；复制按钮可点击并有“已复制”反馈；触摸模拟下常显。
2. 模型列表：平铺、无分组标题；顺序与 `buildModelGroups` 一致；每行显示 `provider/modelId`；搜索能命中 provider、modelId 和 label；当前项打勾、默认项星标保留；点击行立即切换，悬停只高亮、不改变滑杆绑定。
3. 思考滑杆：动态档位；拖动只改变本地视觉，松手只发一次 `setThinkingLevel`；键盘 ← →、Home/End 可用；不支持思考的模型只显示提示，不渲染滑杆；切换模型后滑杆显示服务端 `currentThinkingLevel`（pi 夹取后的值），不自动提交；不为未选中的模型预设级别。
4. 上下文环：有 `contextUsage` 时显示正确环和 tooltip；75%/90% 颜色阈值；`tokens: null` 显示等待态；没有 `contextUsage` 时不渲染；桌面和手机位置一致；触摸点击能显示数字。
5. 服务端刷新：假 pi 的 `get_session_stats` 返回 `contextUsage`；订阅后快照/补丁带上；`agent_settled`、`compaction_end`、`set_model` 后刷新；并发请求只保留一个在飞；旧进程回包被丢弃；统计失败不产生错误 UI。
6. 现有测试更新：`tests/client/model-picker.test.tsx`、`tests/client/composer.test.tsx`、`tests/client/patch.test.ts`；`tests/session-manager.test.ts` 增加 contextUsage 用例；`e2e/commands.spec.ts` 的模型选择器选择器按新结构更新，并保留关闭按钮路径。
7. 真实 pi 冒烟：确认 1.7 的 `get_session_stats` 仍返回 `contextUsage`；字段缺失时 UI 隐藏环而不是报错。

## 留给实现者

- 环的精确尺寸、描边宽度、红/琥珀色值、tooltip 宽度与换行；只要符合 IDEA Dark 变量即可。
- 键盘提交的去抖间隔（建议 150ms）和滑杆的过渡时长。
- 默认星标放在名称后还是行尾；不遮挡 `provider/model` 主标题。
- 手机底部面板的高度分配和滚动策略；优先保证滑杆不用滚到底。
- `parseContextUsage` 放在独立文件还是 `commands.ts`；建议独立文件，便于单测。
- 是否在环内显示百分比文字；当前设计默认不显示，数字放 tooltip。

## 风险

- **统计开销**：`get_session_stats` 每轮首次调用会遍历会话条目；pi 有缓存。若大会话实测明显变慢，优先降低刷新频率或只在 settled 后取，不改协议。
- **压缩后的 null**：刚压缩完 `tokens` 为 null，环必须显示等待态，不能当 0%。
- **异步竞态**：进程重启或会话关闭后迟到的统计回包必须丢弃，否则会把旧值写到新视图。
- **摘要膨胀**：`SessionState` 进了侧栏摘要；实现时明确剥离 `contextUsage`，避免所有会话摘要变大。
- **协议兼容**：字段可选，不升版本；但客户端和服务端仍应同时发布，避免旧服务端缺少字段时出现空环。
