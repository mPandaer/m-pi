# 供应商设置 v2：自动填好的模型元数据、内置供应商、移动端与齿轮

- 日期：2026-12-02
- 状态：待批准
- 范围：`client/` 设置页、`src/server/providers/`、`src/shared/providers.ts`
- 前置阅读：`2026-11-29-m-pi-provider-settings-design.md`（v1，已实现）、`2026-11-29-m-pi-provider-settings-design.md` 的 §12/§11 在本文件 §6 被部分推翻
- 相关未落地设计：`2026-12-02-m-pi-mobile-shell-and-session-selection-design.md`（移动端固定壳，只写了文档）

## 1. 背景与动机

v1 的设置页已经能用：列表、详情、接管/备份/还原、拉模型、来源徽章、回读确认。用下来暴露了四件事。

### 1.1 拉回来的模型没有配置

用户原话：「我写完那个获取模型之后，它自己不能给我把模型的对应配置配置好」。

实测（本机 CLIProxyAPI，`http://127.0.0.1:8317`，key 可用）：

| 请求 | 结果 |
|---|---|
| `GET /v1/models` + `Authorization: Bearer` | 5 条，只有 `created/id/object/owned_by` |
| `GET /v1/models?client_version=pi` + 同样的头 | 5 条，每条 56 个字段：`context_window`、`max_context_window`、`input_modalities: ["text","image"]`、`supported_reasoning_levels: [low,medium,high]`、`display_name`、`slug` |

**上下文、图片输入、思考档位供应商本来就报，是 m-pi 没问。** v1 的 `buildModelsUrl()` 不带任何参数，`parseOpenAi()` 只取 `data[].id`。

第二层同样没用上：pi 自带 **43 个内置供应商的完整模型目录**（`@earendil-works/pi-ai/dist/providers/data/*.json`，`.manifest.json` 标 `schemaVersion: 6`），例如 zai 下的 `glm-5.3-flash` = 1M / 131072 / text+image / 7 个档位。v1 只用 models.dev，而且按**精确 id** 查：`deepseek-flash(high)`、`glm-5.3-flash` 这类中转站名字查不到，于是整条落到 pi 默认 128000 / 纯文本。

现状证据：用户机器的 `~/.pi/agent/models.json` 里三条供应商全是手填数值（`ds` 写 256000，pi 目录是 1M；`xt-deepseek` 写 `maxTokens: 4096000`），正是「获取完了还得自己猜」的痕迹。

### 1.2 内置供应商进不来

pi 有 43 个内置供应商。用户会用 **OpenCode Zen / Go 的订阅**。它们在 pi 里是 **API Key 型**（`OPENCODE_API_KEY`），不是 OAuth；而且 pi 的内置实现会给每个请求加 `x-opencode-session` 头（OpenCode 用它做会话路由），同一个供应商还分 4 个 baseUrl（anthropic / openai / google / responses）。**照自定义供应商抄一遍必然缺头、缺 URL**，所以内置供应商必须按 id 原样加。

### 1.3 设置页在手机上不可用

`SettingsShell` 是 `w-44` 竖 Tab + 内容；`ProviderSettings` 内部再 `w-64` 列表 + 详情；详情表单是 `grid-cols-[8rem_minmax(0,1fr)]`。390px 宽的手机上，没有进入表单就已经溢出 432px。

### 1.4 齿轮是 emoji

`client/src/components/Sidebar.tsx:93` 的 `⚙` 是文字字符，与项目其它图标（`Composer.tsx`、`CopyButton.tsx`、`DisclosureIcon.tsx` 的 16×16 `currentColor` 线性 SVG）不一致。

## 2. 目标

1. **一次「获取模型列表」把每条模型填到可用**：上下文、最大输出、输入模态、推理/思考档位、价格，且每个值都标来源。
2. **模型元数据按优先级合并**：供应商自报 > pi 内置目录（归一化匹配）> models.dev > pi 默认。
3. **内置供应商可添加**：选一个内置供应商、填 Key（或环境变量引用）即完成，模型目录只读。
4. **内置与自定义在数据与界面上明确区分**：列表分组、徽章、详情页能力不同。
5. **新建供应商改成三段式**（连接 → 模型 → 保存），手机与桌面同一套流程。
6. **设置页移动端两级页**：列表页 ⇄ 详情页，桌面仍是三栏。
7. 齿轮换成内联 SVG。

## 3. 非目标

- 不做 Magpie 式的列表缓存与后台刷新（每 45 分钟拉一次、记录首次出现、下线自动消失）。等真出现多供应商频繁切换时再议。
- 不做内置供应商的模型编辑（`modelOverrides`）、不做内置供应商增删模型。
- 不做 OAuth / 设备码登录（Copilot、ChatGPT 订阅仍要 `pi auth login`）。
- 不做"参考模型（Same as）"手填字段；v1 用模型行手改作为逃生口。
- 不做协议自动探测的 N 次试探；只按 URL 形态推断 + `/models` 变体请求（§10.3）。
- 不改会话内的模型选择器（`ModelPicker` 已在上一个设计里定稿）。
- 不碰 `auth.json`、`settings.json`、扩展配置。

## 4. 反目标

- 「获取模型列表」回来了 20 条，其中 15 条填的是 128000（默认值冒充事实）且没有徽章说明。
- 内置供应商被当成自定义供应商写进 `models.json`（丢 `x-opencode-session`、丢多协议 baseUrl）。
- 添加内置供应商时用户以为配好了，实际 pi 里该供应商不可用，而界面说成功。
- 手机上仍然要横向滚动才能看到保存按钮。
- 保存时把内置供应商条目的 `models` 写进文件，覆盖掉 pi 目录（等于冻结元数据）。

## 5. 约束

1. `pi` 是内核：只读写 `models.json`，不重写模型接入。
2. 接管必须可逆：写前备份，覆盖前再备份。
3. 没有回读确认就不能说「保存成功」。
4. 供应商自报的数值优先于任何目录推断；推断值必须可辨。
5. 不新增运行时依赖（读 pi 目录只用 `node:fs`）。
6. 所有新端点走现有 `auth` 与 Origin/Referer 校验；服务端代发请求的 SSRF 边界沿用 v1 §12.3（允许回环/私网、不跟随重定向、10s 超时、2 MiB 上限）。
7. 内置目录读取失败不得让设置页整体报错：只降级掉「内置供应商」分组并说明原因。

## 6. 已定决策

| # | 决策 | 来源 |
|---|---|---|
| 1 | 元数据来源顺序：供应商 > pi 目录 > models.dev > pi 默认 | 本次对话（①甲） |
| 2 | 拉取时先按协议问「最富」的那一份，失败回退标准契约 | 本次对话（①甲） |
| 3 | 不做列表缓存/后台刷新 | 本次对话（①甲 选甲弃乙） |
| 4 | 添加流程改三段式：连接 → 模型 → 保存 | 本次对话（②甲） |
| 5 | 手机两级页，桌面三栏 | 本次对话（③甲） |
| 6 | 内置供应商按 id 添加，只写 `apiKey`（可选 `baseUrl`/`name`），不写 `models` | 本次对话 |
| 7 | 内置供应商只支持 API Key 型；OAuth 型只展示不可配 | 本次对话（OpenCode 是 Key 型） |
| 8 | 内置与自定义在 `models.json` 里同表，在 m-pi 状态文件里记 `kind` | 本次对话 |
| 9 | **推翻 v1 决策 12.2**：允许发送厂商特化参数（如 `client_version`），并作为首选 | 本次对话 |
| 10 | **推翻 v1 决策 2/非目标**：内置供应商从「只读展示」变为「可按 Key 添加」 | 本次对话 |
| 11 | reviewer 后补：内置认证分三形态（可配 / 半自动 / 只读），不把多秘密供应商当可配 | 本次修订 |
| 12 | reviewer 后补：内置目录 = bundled 数据 + `models-store.json` 叠加（store 优先） | 本次修订 |
| 13 | reviewer 后补：`kind` 存文件级 `kinds` 映射，不受指纹信任窗口影响；目录不可用时内置只读 | 本次修订 |
| 14 | reviewer 后补：`GET /api/providers` 只带内置**摘要**，模型清单走 `/api/providers/builtin*` | 本次修订 |
| 15 | reviewer 后补：内置条目已有未建模字段在 PUT 时 pass-through，接管时丢弃（dry-run 列出） | 本次修订 |
| 16 | reviewer 后补：档位从目录只取集合，写盘用恒等映射，不照搬厂商的 `thinkingLevelMap` | 本次修订 |

## 7. 方案比较

### 7.1 元数据怎么填

- A（选中）：拉取时问最富的一份（`?client_version=pi` 优先、宽容解析 20+ 字段名、归一化匹配 pi 目录），不新增持久化。
- B：A + 列表缓存与后台刷新（Magpie 式）。
- C：只放宽 models.dev 匹配，不问供应商要更多。

选 A。C 治不了根（供应商报的才是事实）；B 的代价是新的持久化状态、后台并发、以及「列表变了但用户勾选的模型没变」的一致性问题，而用户的痛点是「第一次就填对」，不是「列表常新」。

### 7.2 添加流程

- A（选中）：三段式单屏（连接 → 模型 → 保存），模型行收起时只显示关键事实，展开才改。
- B：保留 v1 字段顺序，只修移动端布局与校验。

选 A。用户明确说「感觉不舒服」，v1 的顺序是先填名称、标识、协议、高级 JSON，再点一个不知道会发生什么的按钮。

### 7.3 手机布局

- A（选中）：两级页，列表 ⇄ 详情，详情整页带固定底部操作条。
- B：单页竖排，列表折叠成顶部一段。

选 A。与 `AppShell` 已有的宽度断点（768）和会话侧栏抽屉一致，且详情页字段足够多，折叠列表省不出空间。

### 7.4 内置供应商目录从哪读

- A（选中）：读 pi 安装目录里 `pi-ai` 的 provider 数据文件（纯 JSON，离线，与 pi 同版本），失败降级。
- B：用 models.dev 当供应商目录。
- C：m-pi 自带一份静态供应商清单。

选 A。B 联网且可能与 pi 版本不一致（列出 pi 不认识的 provider/api）；C 会与 pi 升级脱节。A 的数据就是 pi 自己要用的那份，且是数据不是代码（不把 agent 目录里的 JS 引入服务端进程执行）。

## 8. 模型元数据管线

### 8.1 请求形态

| 协议 | 首选请求 | 回退 |
|---|---|---|
| `openai-completions` / `openai-responses` / `azure-openai-responses` | `GET {base}/models` + `Authorization: Bearer`（Azure 用 `api-key`），再带 `?client_version=pi`（保留 Base URL 原有查询串） | 首选失败（非 2xx / 非 JSON / 形状不认识）时用不带参数的 `GET {base}/models` |
| `anthropic-messages` | `GET {base}/models` + `x-api-key` + `anthropic-version: 2023-06-01` | 同上（不带 `anthropic-version` 再试一次） |
| `google-generative-ai` | `GET {base}/models?key=<key>` | — |

- 只发一次首选请求；只有它失败才发回退请求。两次都失败才报错。
- **「失败」的定义**：非 2xx、响应不是 JSON、形状不认识（没有数组）、**或解析出 0 条模型**。最后一条是必须的——忽略 `client_version` 的中转会回 `{"data":[]}`，200 但它不是答案。
- 记一条 warning 说明实际用了哪一种、回退原因。
- 仍不跟随重定向、10s 超时、2 MiB 上限、超限取消。
- **探测模式**（§10.3）不走首选+回退这一对：每个协议只发一次标准请求（不带 `client_version`），最多 3 次，总预算 15 秒。

### 8.2 宽容解析

同一条记录里按**字段名并集**取值，不按协议分支（中转站会混用各家命名）：

| 目标字段 | 接受的来源 |
|---|---|
| 上下文 | `context_window`、`context_length`、`max_context_window`、`max_input_tokens`、`inputTokenLimit` |
| 最大输出 | `max_output_tokens`、`max_tokens`、`max_completion_tokens`、`top_provider.max_completion_tokens`、`outputTokenLimit` |
| 输入模态 | `input_modalities`、`architecture.input_modalities`、`modalities.input`（字符串或数组；含 `image` 即图片） |
| 推理 | `reasoning`、`capabilities.reasoning`、`supported_reasoning_levels[]` 非空、`supports_reasoning` |
| 思考档位 | `supported_reasoning_levels[].effort`（只保留 off/minimal/low/medium/high/xhigh/max）、`reasoning_levels` |
| 价格 | `pricing.{prompt,completion,input_cache_read,input_cache_write}`（单位转换见下）、`cost.{input,output,cacheRead,cacheWrite}` |
| 显示名 | `display_name`、`displayName`、`name`（`name === id` 时不算） |
| 类型 | `type`、`kind`、`object`、`output_modalities`；非 chat（`embedding`/`rerank`/`image`/`video`/`audio`）默认不勾选 |

- 认不出的记录仍保留，只带 id（用户仍可手填）。
- 模型 id 取 `id` / `slug` / `name`（`models/xxx` 去掉前缀）。
- `pricing` 支持数字和字符串。OpenRouter 的 `prompt`、`completion`、`input_cache_read`、`input_cache_write` 按单 token 报价，乘以 1 000 000；`request`/`image` 不算 token 价格。已有每百万 token 报价保持原值。

### 8.3 归一化匹配（目录层）

pi 目录与 models.dev 都按「同一个模型」查，而不是精确 id。归一化函数：

1. 转小写、去首尾空白；取最后一个 `/` 之后的部分（`anthropic/claude-sonnet-5` → `claude-sonnet-5`）。
2. 连续空白 / `_` / `-` 折叠成一个 `-`。
3. 版本点号：两侧都是数字的 `.` 或 `p` 变 `-`（`deepseek-v4.1` → `deepseek-v4-1`）。
4. 去快照日期：尾部 `-YYYYMMDD`（20xx）或 `-YYMMDD`（23–39 年、合法月日）、`@YYYYMMDD`。
5. 去思考档位后缀：尾部 `(off|minimal|low|medium|high|xhigh|max|ultra)`。
6. 去窗口标签并**读取**它：尾部 `[1m]`、`[200k]`、`[1M]` → 上下文取 1_000_000 / 200_000；标签优先于目录值，低于供应商自报值。
7. 再次 trim `-`。

查找顺序（两份目录均按归一化 id 查找）：

1. **供应商自报**（含 `[..]` 标签）。
2. **pi 内置目录**（§9.1 的数据，按全局归一化 id 索引；不按 `api` 分组计票）。
3. **models.dev**（沿用 v1 缓存，TTL 7 天）。
4. **pi 默认**：`contextWindow 128000`、`maxTokens 16384`，`input` 不填。

同一目录按归一化 id 逐字段投票，每个供应商每字段一票。输入模态比较 `text` 和 `image` 的成员关系，不比较顺序；价格独立按单项投票及逐来源补齐，缺值不投票；档位也作为集合比较。重复值只算一票；同一供应商的值自相矛盾时，该字段留空并记 warning。否则采用唯一最高票，不要求过半；最高票并列时也留空并记 warning（不猜）。缺失字段继续尝试下一个来源。

**档位（`thinkingLevelMap`）不从目录照搬。** pi 目录里的 map 带具体厂商语义（如 anthropic 的 `{"off": null, "xhigh": "xhigh", "max": "max"}`，`off: null` 是 Claude 的 `forceAdaptiveThinking` 行为）。照搬到中转站会隐藏 `off`、并可能发出对方不接受的 effort 值。规则：

- pi 目录加载器保留原始 map，并提供映射值为非 `null` 的档位集合（`thinkingLevels`）。填充中转站档位时只使用该集合，`reasoning = 集合非空`，不照搬原始 map。
- 写进 `models.json` 的 map 由 m-pi 按恒等映射生成：`low/medium/high` 一定给（集合里有才给），`xhigh`/`max` 仅在集合里有时给；`off` 不写（交给 pi 默认）。
- 供应商自己报的档位优先，同样按恒等映射写。

### 8.4 来源与展现

- 来源枚举从 `provider | catalog | default | manual` 扩为 `provider | pi-catalog | models-dev | default | manual`。主来源优先取上下文字段的来源；无上下文字段时按来源优先级取第一个存在的。旧状态文件中的目录来源在读取时映射为 `models-dev`，不触发写盘。
- 列表/详情仍在数值旁显示小徽章；`provider` 绿、`pi-catalog` 中性、`models-dev` 淡且带「参考」、`default` 灰、`manual` 蓝。
- 折叠行只显示事实：`名字 · 上下文 · text/image · 档位`。展开才编辑。
- 缺失价格项在拉取、计票、合并及表单中保持缺失。pi 的自定义模型 `cost` 要求四项齐全，因此仅写 `models.json` 时补零，并在 m-pi `sources` 中仅将合成项记录为 `default`；管理状态下重新打开仍显示为空，实报的零保留原来源。来源混合的价格不显示整组来源徽章。
- 一条 warning 汇总：几张模型用了目录值、几张只有默认值。

### 8.5 冲突处理

v1 的「字段冲突就留空」在真实中转站上等于不填。改为：

- 不同来源之间不冲突（顺序决定）。
- 同一来源内取值不一致（models.dev 多厂商、pi 目录同 id 多 api）：多数票；平票留空 + warning。

## 9. 内置供应商

### 9.1 目录来源

- 解析 pi 安装目录，按顺序尝试：
  1. 配置项 `piInstallDir`（新增，可选）。
  2. 先检查 `dirname(piAgentDir)/install`，再检查 `piAgentDir/install`；每处优先尝试 `managed-install.json` 的 `entrypoint.path`，否则读取 `current-version`。本机 `piPath` 默认 `pi` 指向 `~/.pi/agent/bin/pi` 的 shell shim，由 `~/.pi/agent/install/current-version` 选择发行目录；shim 里导出的 `PI_MANAGED_INSTALL_ROOT` 只在 pi 自己的进程中可见。
  3. `realpath(piPath)` 的祖先里含 `install/current-version` 时，读该版本目录。
  4. 以 `realpath(piPath)` 为起点解析 `@earendil-works/pi-ai/package.json`；包未导出 `package.json` 时，按同一 Node 模块搜索路径查找包目录。
- 读 `<pi-ai>/dist/providers/data/.manifest.json` 校验 `schemaVersion`（当前 6，支持 6–7，其余报不支持），再读同目录 `*.json`。
- 每个 provider 文件形状：`{ [api]: { "chat:<id>": Model, ... } }`。只取 `type === "chat"`（或 `type` 缺省）的条目。
- **再叠一层 `models-store.json`**：pi 会把 pi.dev 下发的较新目录持久化到 `<agent-dir>/models-store.json`（如 `opencode-go` 带 `checkedAt`/`etag`）。先按供应商和原始模型 id 整条替换 bundled 条目，再按归一化 id 跨供应商计票；store 独有的供应商也算内置（标「来自更新目录」）。只读该文件，不写。
- 内存缓存：复用成功解析的结果前，核对解析后的安装目录、更新目录文件的路径与 mtime、manifest mtime，以及内置供应商文件名集合与各文件的 mtime。失败结果不缓存，下次读取重试。
- 失败（目录不存在、版本不支持、解析失败或应载入的聊天条目结构损坏）：`ProvidersResponse.builtinCatalog` 返回 `{ available: false, reason }`，损坏的条目在原因中标明文件名。前端显示内置目录不可用的原因，隐藏目录搜索及添加入口，仍列出已有内置覆盖但禁用行按钮，不影响自定义供应商；此时**内置条目一律只读**（§9.3）。

### 9.2 供应商名与认证方式

pi 的目录数据里没有显示名与认证方式，m-pi 自带一张小表（`src/server/providers/builtin-meta.ts`）。认证方式不是二值——pi 里有的供应商同时支持 Key 与订阅登录，有的要**第二个秘密**（账号 id、gateway id），有的完全靠云端凭据：

```ts
export interface BuiltinMeta {
  name: string;
  /** 这个供应商支持哪几种凭据；空数组=只能靠 pi 自己的登录/云端凭据 */
  auth: Array<"apiKey" | "subscription">;
  /** 主 Key 的环境变量名 */
  env?: string;
  /** 除 Key 外还必须在服务环境里有的变量（cloudflare 的 ACCOUNT_ID 等） */
  requires?: string[];
}

export const BUILTIN_META: Record<string, BuiltinMeta> = {
  opencode:      { name: "OpenCode Zen", auth: ["apiKey"], env: "OPENCODE_API_KEY" },
  "opencode-go": { name: "OpenCode Go", auth: ["apiKey"], env: "OPENCODE_API_KEY" },
  deepseek:      { name: "DeepSeek", auth: ["apiKey"], env: "DEEPSEEK_API_KEY" },
  anthropic:     { name: "Anthropic", auth: ["apiKey", "subscription"], env: "ANTHROPIC_API_KEY" },
  "cloudflare-workers-ai": { name: "Cloudflare Workers AI", auth: ["apiKey"], env: "CLOUDFLARE_API_KEY", requires: ["CLOUDFLARE_ACCOUNT_ID"] },
  azure:         { name: "Azure OpenAI", auth: ["apiKey"], env: "AZURE_OPENAI_API_KEY", requires: ["AZURE_OPENAI_ENDPOINT"] },
  "github-copilot": { name: "GitHub Copilot", auth: ["subscription"] },
  // …43 条
};
```

派生出三种界面形态：

| 形态 | 条件 | 详情页 |
|---|---|---|
| **可配** | `auth` 含 `apiKey` 且无 `requires` | Key 输入框（支持 `$ENV`/`!command`）；若也含 `subscription`，另加一行「也可在 pi 里登录」 |
| **半自动** | `auth` 含 `apiKey` 但有 `requires` | 只给 Key 输入框 + 说明「还需在服务环境设置 X、Y」；保存后回读失败按 §9.4 分类，不承诺成功 |
| **只读** | `auth` 只有 `subscription`，或表里没有 | 只显示 `pi auth login <id>` 与「由 pi 管理」状态 |

- 表里没有的 id 按 `{ name: id, auth: [], requires: [] }`（只读）兜底：宁可不给配，也不给配错。
- 单元测试：拿本机 pi 目录的 provider id 集合与表比对，缺一条就失败（pi 升级会立刻暴露）；本机没有 pi 时 skip。

### 9.3 区分内置与自定义

| | 自定义 | 内置 |
|---|---|---|
| 列表分组 | 「由 m-pi 管理」 | 「内置供应商（{n}/{m}）」，默认折叠；按显示名或 ID 搜索 |
| 行徽章 | 无 | `内置` |
| 标识/协议/Base URL | 可编辑 | 内置详情只编辑 Key；接口另支持 Base URL 和名称覆盖 |
| 模型 | 可增删改 | 只读，来自 pi 目录 |
| 高级 JSON | 可编辑 | 仅显示已有的未建模字段，只读 |
| 删除 | 删除整条供应商 | 删除 m-pi 写的覆盖条目（退回 pi 默认/未配置） |
| 写盘 | 完整条目（含 `models`） | 只写 `apiKey`/`baseUrl`/`name` |

判定顺序：m-pi 状态文件里 `kind` 记录 → 否则该 id 在 pi 目录里存在则内置 → 否则自定义。

**`kind` 不受指纹信任窗口影响。** v1 的 `sources` 只在 `state === "managed"`（哈希一致）时可信；`kind` 不能这样——一旦 drift、外部手改或还原旧备份，「内置」被重新判成「自定义」，随后的覆盖写就会往里塞 `models`/`api`，直接踩 §4 反目标。因此状态文件里 `kind` 存在**文件级**的 `kinds: { [providerId]: "builtin" }` 映射，与 `files[].sources` 分开，不随哈希失效：

```json
{
  "version": 1,
  "kinds": { "opencode": "builtin", "xt-codex": "custom" },
  "files": { "/home/lwh/.pi/agent/models.json": { "lastWrittenHash": "…", "sources": { … } } }
}
```

- 目录不可用（§9.1 失败）时：已有内置条目**只读**，不允许改 Key、不允许删除，列表行显示「目录不可用，暂时只读」；新加内置供应商的入口关闭。
- 目录可用但某 id 已从 pi 升级后的目录里消失：仍按 `kinds` 里的记录当内置，只读并提示「pi 已不再内置该供应商，可从备份恢复」。

### 9.4 写盘形状

内置供应商条目：

```json
{
  "providers": {
    "opencode": { "apiKey": "$OPENCODE_API_KEY" }
  }
}
```

- 不写 `models`、不写 `api`（写了会替换/约束 pi 的内置目录）。
- `baseUrl` 只在用户显式填写时写（用于走代理）。
- `name` 只在用户改过显示名时写。
- **已有条目里的未建模字段（`models`、`compat`、`headers`、`modelOverrides`）在 PUT 时原样保留**（pass-through，不让 m-pi 的 Key 编辑顺手毁掉别人的配置，例如 pi 文档里 `providers.azure.models` 就是 Azure Foundry 部署的正规写法）。详情页据此显示一行「此条目含 m-pi 不管理的字段（models、compat）」，并提供「在高级 JSON 里查看」的只读视图。
- 接管前按候选文件执行与实际写入相同的内置校验。确认须提交试运行的 `revision` 和 `planHash`；如果候选字节或丢弃清单变了，返回 `409 takeover-preview-changed` 和新预览，不写盘。无文件时可直接初始化。接管仍先备份。由目录或 `kinds` 确认的内置条目保留已写的 `apiKey`、`baseUrl`、`name`，其余字段在 dry-run 的 `dropped` 里逐条列出。没有 `kinds` 记录且不在目录中的条目，如果 id 属于 `CORE_PROVIDER_IDS` 或 `BUILTIN_META`，仍按 v1 整条丢弃，在 `overrides` 里列出。此保留 id 判定仅用于接管丢弃，不参与读视图的身份识别或写入守卫。
- 接管和还原可以保留没有 `apiKey` 的内置覆盖（例如 pi 从环境读取凭据）；仍存在的条目不能把显式 Key 改成缺失或空值。已识别的内置条目必须是对象：接管（含试运行）检查接管前的条目，还原检查选中的备份，不因当前文件损坏而拒绝有效备份。整条移除另行校验。
- 回读：新增或实际改动的内置条目须在 `get_available_models` 中出现同供应商的任一模型（例如 `opencode/*`）。缺失一律返回 `422 readback-failed` 并回滚，包括使用 `$ENV` / `!` 引用的条目。已有文件逐字节恢复，即使 `providers` 为空；仅写入前确实没有文件时才删除。状态写入失败也回滚配置并保留备份；若检测到其他写入者已修改文件则报告冲突，不覆盖外部内容。回读失败恢复原指纹、来源与身份。未改动的内置条目不参与回读；自定义条目沿用 v1 回读规则。

### 9.5 认证方式限制

- 三种形态见 §9.2 的表；只有「可配」与「半自动」两种给输入框。
- `subscription`-only：只显示 `pi auth login <id>`，不写文件；已通过 `auth.json` 登录时状态显示「已登录（由 pi 管理）」，只读。
- 同时支持 Key 与订阅的（如 anthropic）：给 Key 输入框，并在下面一行注明「也可以在 pi 里登录；两者都配时以 pi 的解析顺序为准」。
- 判断「已登录/可用」用探针的 `get_available_models`（`external` 列表已有该 id 即视为可用），不用我们自己的判断。
- 「半自动」形态同样按 §9.4 回读；未解析的 Key 或缺少其他必需变量导致不可见时，返回 `422 readback-failed`，不报告保存成功。

## 10. 添加流程

### 10.1 三段式（桌面）

```
┌─ 添加供应商 ──────────────────────────────────────────────┐
│ ① 连接                                                    │
│   搜索/粘贴：[ https://relay.example.com/v1 | sk-… ]       │
│   ▸ 内置供应商：OpenCode Zen · OpenCode Go · DeepSeek …    │
│   协议：● openai-completions ○ anthropic ○ responses …    │
│   Base URL：[ … ]   API Key：[ … ]（可填 $ENV）            │
│                          [检测并获取模型]                  │
│ ② 模型（拉取后出现）                                       │
│   ☑ glm-5.3-flash   1M · text/image · low/med/high  [展开] │
│   ☑ deepseek-flash  272K · text/image · high …             │
│   ☐ some-embedding  （非聊天，未勾选）                     │
│   [全选] [只选聊天] [按 ID 添加…]                          │
│ ③ 保存                                                    │
│   名称/标识（从 URL 与首个模型推导，可改，撞内置变红）      │
│                                        [保存] [取消]       │
└───────────────────────────────────────────────────────────┘
```

- 顶部一个输入框同时接受：整条 curl、`BASE_URL` + `KEY` 两行、纯 URL。解析出 URL/Key/协议，填进表单；解析不出就只当 URL。
- 内置供应商入口：搜索框输入时同时列出 43 个内置供应商（按名字/ id 匹配）；选中即跳到内置添加形态（只需 Key）。
- 「名称/标识」不再要求先填：拉取成功后按 `baseUrl` 的主机名 + 首个模型名推导（如 `relay-example-com`），用户可改。
- 每一步的失败就地显示：连接失败给 HTTP 状态与脱敏原因；模型 0 条给「供应商没返回模型」+ 「按 ID 添加」；保存失败沿用 v1 的 drift/回读分类。
- 「取消」在脏表单时二次确认。

### 10.2 手机

同一套三段，一个页面纵向滚动，段标题吸顶；底部固定 `[检测并获取模型]` / `[保存]`（按当前段切换）。模型行卡片式，收起两行、展开整屏。

### 10.3 协议探测

只做两种低成本推断，不做 N 次端点探测：

1. **URL 形态**：以 `/v1` 结尾 → `openai-completions`；含 `anthropic` 或以 `/v1/messages` 结尾 → `anthropic-messages`；含 `:generateContent` 或 `/v1beta` → `google-generative-ai`。
2. **拉取重试**：第一种协议**标准请求**（不带 `client_version`）失败（非 2xx / 非 JSON / 形状不认识 / 0 条）时，依次用其余协议各试一次。**每个协议只发一次请求，最多 3 次，总预算 15 秒**（不叠加 §8.1 的首选+回退对，避免最坏 6 次 × 10 秒）；每次仍走同一 SSRF 守卫。第一个成功的作为协议，并在 UI 注明「自动识别为 ××，可改」。探测拿到模型后，正式保存前的拉取再按 §8.1 走首选请求。

## 11. 移动端布局

断点沿用 `NARROW_BREAKPOINT = 768`（`AppShell` 现有）。

```
窄屏 · 列表页                     窄屏 · 详情页
┌───────────────────────┐        ┌───────────────────────┐
│ ← 返回会话   设置      │        │ ← 供应商名      [保存] │
├───────────────────────┤        ├───────────────────────┤
│ 状态条                 │        │ 状态条                 │
│ 自定义供应商           │        │ 基本（Key / URL）      │
│  · relay-a   5 个模型  │        │ 模型 3 个 ▾            │
│  · relay-b   2 个模型  │        │  [折叠卡片]            │
│ 内置供应商（2/43）  ▸  │        │                        │
│              [＋ 添加] │        │                        │
└───────────────────────┘        └───────────────────────┘
```

- 窄屏不渲染左侧竖 Tab（只有一个 Tab，改为页标题）；Tab 变多时改为顶部下拉。
- 详情页整页替换列表页，用组件状态切换（不引入 router），浏览器后退不参与。
- 详情页底部固定操作条：`保存`、`删除`（内置为「移除配置」），避开 `env(safe-area-inset-bottom)`。
- 表单标签网格：`grid-cols-1`（窄）→ `sm:grid-cols-[8rem_minmax(0,1fr)]`（≥640px）。
- 模型行：窄屏卡片化（不再横向并排四个价格框），价格改 2×2。
- 壳高：`SettingsShell` 用 `100dvh` 并读写 `--mpi-app-height`（与未落地的移动端固定壳设计同一机制）。若那份设计先落地，这里只复用不重复实现。

## 12. 齿轮图标

- `Sidebar.tsx` 的 `⚙` 换成内联 SVG：`viewBox="0 0 16 16"`、`fill="none"`、`stroke="currentColor"`、`strokeWidth="1.5"`、`className="size-4"`、`data-icon="settings"`、`aria-hidden="true"`，按钮保留 `aria-label="设置"`。
- 不引入图标库。

## 13. 服务端设计

### 13.1 模块变化

```
src/server/providers/fetch.ts          + 首选/回退请求、宽容解析、模态与档位提取
src/server/providers/normalize.ts      + 归一化 id（纯函数，单测覆盖）
src/server/providers/catalog.ts        models.dev 查询改用归一化；来源标签改 models-dev
src/server/providers/pi-catalog.ts     + 读 pi 内置目录（解析、缓存、降级）
src/server/providers/builtin-meta.ts   + 43 条显示名与认证方式
src/server/providers/service.ts        + kind 记录、内置条目读写、内置添加/移除
src/server/providers/schema.ts         + 内置条目的校验分支（不写 models/api）
```

### 13.2 类型变化（`src/shared/providers.ts`）

```ts
export type SourceKind = "provider" | "pi-catalog" | "models-dev" | "default" | "manual";
export type ProviderKind = "builtin" | "custom";

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;          // 新增
  name?: string;
  api: ProviderApi;            // 读视图：内置条目缺失值用 pi 目录补齐
  baseUrl: string;              // 同上，补齐的值不是磁盘覆盖项
  apiKey?: string;
  models: ProviderModel[];     // 内置条目恒为空数组（UI 用 builtinCatalog 填）
  advanced?: Record<string, unknown>;
}

export interface BuiltinProviderWrite {
  id: string;
  kind: "builtin";
  apiKey?: string;              // 新建/编辑时校验非空
  baseUrl?: string;
  name?: string;
}

export interface BuiltinCatalogSummary {
  id: string;
  name: string;
  auth: Array<"apiKey" | "subscription">;
  env?: string;
  requires?: string[];
  configured: boolean;         // models.json 里有条目
  available: boolean;          // 探针里出现
  modelCount: number;
  fromStore?: boolean;         // 这只来自 models-store.json 的较新目录
}

/** 完整模型清单只在打开内置供应商详情时拉。 */
export interface BuiltinCatalogDetail {
  id: string;
  models: Array<{ id: string; name?: string; api: string; contextWindow?: number;
                  maxTokens?: number; input?: Array<"text" | "image">;
                  reasoning?: boolean; thinkingLevels?: string[]; cost?: ModelCost }>;
}

export type BuiltinCatalogState =
  | { available: true; generatedAt?: string; storeCheckedAt?: string; providers: BuiltinCatalogSummary[] }
  | { available: false; reason: string };

export interface ProvidersResponse {
  // …v1 字段
  builtinCatalog: BuiltinCatalogState;   // 只有摘要，不含模型清单
}
```

仅 `builtinCatalog` 受「只含摘要」约束；自定义供应商的模型清单通常很小，沿用 V1 内联 `providers[].models`，详情视图无需另发请求即可渲染。

### 13.3 API 变化

| 方法 | 路径 | 变化 |
|---|---|---|
| GET | `/api/providers` | 响应加 `builtinCatalog`（**只含摘要**：id/名字/认证/已配置/可用/模型数） |
| POST | `/api/providers` | body 支持 `kind: "builtin"`（校验：id 必须在目录里、体只允许 `apiKey`/`baseUrl`/`name`） |
| PUT | `/api/providers/:id` | 内置条目只提交 `id`/`kind` 和要改的 `apiKey`/`baseUrl`/`name`，拒绝所有非白名单字段；省略 `baseUrl`/`name` 保留原覆盖，传空字符串清除；已有其他字段原样保留（§9.4）；可省略已有 Key，清除 Key 请用「移除配置」 |
| POST | `/api/providers/overwrite` | 列表中内置条目用 `{ id, kind: "builtin" }` 表示保留，可显式附带 `apiKey`/`baseUrl`/`name` 覆盖；不接收从概览补齐的完整内置条目 |
| DELETE | `/api/providers/:id` | 内置条目删除即移除覆盖条目，语义同自定义删除（备份 + 回读）；请求只带 `revision`，由服务端判定类型 |
| POST | `/api/providers/fetch-models` | 请求体加可选 `probeProtocols?: boolean`（§10.3 重试） |
| GET | `/api/providers/builtin` | 同 `ProvidersResponse.builtinCatalog` 的目录摘要，供单独刷新 |
| GET | `/api/providers/builtin/:id` | 单个内置供应商的模型清单（详情页用）；目录不可用或未找到 id 时返回 `404 builtin-unknown-provider` |

内置详情新增覆盖用 POST，已有覆盖用 PUT；两者提交 Key 时都只带 `id`／`kind`／`apiKey` 和 `revision`。保存、移除或覆盖后重读 `GET /api/providers` 更新配置状态；该接口只附带内置目录摘要（一个 provider 数据文件几十 KB，约 44 个），客户端打开内置供应商详情时才按 id 拉取并缓存模型清单。

错误码新增：`builtin-catalog-unavailable`、`builtin-unsupported-auth`、`builtin-unknown-provider`。详情请求收到 `404 builtin-unknown-provider` 后，暂停写入并重读概览，直到最新概览重新确认可写。后台重读失败时保留已打开的详情和原写入错误，单独显示可重试的刷新错误；概览未更新前暂停所有写入（包括已打开的新建表单和 drift 覆盖）；刷新不清空新建草稿，成功后按最新文件状态恢复可用操作。

### 13.4 状态文件

`~/.local/state/m-pi/models-state.json` 增加**文件级** `kinds` 映射（§9.3），与 `files[].sources` 分开存：

```json
{
  "version": 1,
  "kinds": { "opencode": "builtin", "xt-codex": "custom" },
  "files": {
    "/home/lwh/.pi/agent/models.json": {
      "lastWrittenHash": "sha256:…",
      "lastWrittenAt": "…",
      "sources": { … }
    }
  }
}
```

- `kinds` 不随文件哈希失效；每次写盘成功时根据当前条目与目录补全/更新。
- 缺失（老状态文件）时按 §9.3 推导，并在下次写盘时回填。
- `sources` 的信任规则不变（只在 `managed` 时可信）。

## 14. 校验

- 自定义：沿用 v1 §10（标识规则、URL、档位键、高级 JSON 冲突）；价格允许只填部分项，写盘规则见 §8.4。
- 内置：`id` 必须在目录里（目录不可用时拒绝新建）；`apiKey` 非空或可解析；只接受白名单字段 `id`/`kind`/`apiKey`/`baseUrl`/`name`，拒绝其他请求字段；更新时磁盘原有的额外字段原样保留（§9.4 pass-through）。
- 内置供应商的 model 级字段一律不可写（模型来自目录）。
- 标识唯一性：新增供应商时，自定义 id 不能撞已有条目，也不能撞内置目录里的任何 id（鸣错时提示「这是内置供应商，用内置方式添加」，而不是只报红）。已在状态中记录为 `custom` 且未改标识的条目不受后续目录新增同名内置的影响；新建和改名仍检查冲突。内置添加时 id 由目录决定（同 id 已存在则视为编辑）。
- 保留标识：`/api/providers/builtin` 已用于内置目录接口，新建自定义供应商或将自定义供应商改名为 `builtin` 时拒绝该标识。`models.json` 中已有的同名条目仍正常加载和显示，读路径不受影响。
- 拉取返回 0 条：不报错，提示「供应商没返回模型」+ 手填入口。
- 模型数量上限：单次拉取最多 2000 条，超出截断 + warning（防恶意上游）。

## 15. 测试与验收

### 15.1 单元（Vitest）

- `normalize.ts`：表驱动，覆盖 `/` 前缀、`_`/空格、版本点号、`-YYYYMMDD`、`@YYYYMMDD`、`(high)`、`[1M]`、`[200k]`、Ark 六位日期。
- 宽容解析：五份 fixture（CLIProxyAPI 普通、CLIProxyAPI `client_version=pi`、OpenRouter 风格 `pricing`/`architecture`、Anthropic 风格、Gemini 风格）→ 断言字段与来源。
- 回退谓词：200 + `{"data":[]}` 算失败并走回退；两次都空则报「没返回模型」而不是默默 0 条。
- 优先级：供应商值覆盖目录值；`[1M]` 标签覆盖目录但被供应商自报覆盖；全部缺失落默认。
- 档位：目录只贡献集合，写出的 map 不含 `off`，`xhigh`/`max` 仅在集合里有时出现（拿 anthropic 的真实 map 当反例）。
- 多数票与平票留空。
- `pi-catalog.ts`：临时目录造 manifest + 两个 provider 文件；`models-store.json` 覆盖 bundled 同 id 条目、store 独有 provider 也算内置；schemaVersion 不支持/文件缺失时降级；缓存按 mtime 失效。
- `builtin-meta.ts`：本机有 pi 目录时比对 id 集合（无则 skip）；三种认证形态派生正确（含 `requires` 的半自动）。
- service：内置条目写入形状（不含 `models`/`api`）；PUT 保留已有 `models`/`compat`；`kinds` 在 drift 后仍为 `builtin`、此时仍不写 `models`；目录不可用时内置条目只读且不可新建；删除 + 回读失败分类。

### 15.2 客户端（RTL）

- 窄屏（`matchMedia` 注入）：渲染列表页；点行切详情页；返回回到列表；底部操作条固定。
- 桌面：三栏仍在。
- 添加流程：粘贴 URL+Key → 点检测 → 候选出现且默认勾选聊天模型 → 保存回调收到完整 provider。
- 内置添加：搜索到 OpenCode Zen → 只出现 Key 输入框；订阅型（Copilot）只出现说明；半自动型（Cloudflare）给 Key 框同时显示「还需 X」。
- 徽章：五种来源各自渲染；`default` 在折叠行有提示。
- 内置条目含未建模字段时，详情页显示「含 m-pi 不管理的字段」一行。

### 15.3 Playwright

- 假上游返回 `client_version=pi` 富清单：添加自定义供应商后，详情里上下文/图片/档位来自「供应商」徽章。
- 假上游只返回 `{data:[{id}]}`：字段来自 pi 目录（用 e2e agent 目录挂一份最小 pi-ai 数据）或默认。
- 内置供应商：e2e agent 目录里造 `install/current-version` + 最小 provider 数据（并一份 `models-store.json` 作为叠加），添加 `opencode` → 写出的条目只有 `apiKey`。
- 目录缺失（删掉夹具目录）：内置分组显示不可用说明，自定义供应商流程仍能跑通；已有内置条目只读。
- 390px 视口：从列表进详情、保存按钮始终可点、页面无横向滚动。
- 齿轮：`data-icon="settings"` 存在且按钮 `aria-label="设置"`。

### 15.4 验收（用户在真机/真实中转上确认）

1. 用 CLIProxyAPI 添加一个供应商，获取后每张模型的上下文/图片/档位全部填好，且徽章显示「供应商」。
2. 添加 `opencode`（Key），保存后新开会话能在模型选择器里看到 OpenCode 的模型。
3. 手机（iOS Safari + Android Chrome）上完成一次「添加 → 获取 → 保存」全流程，不需要横向滚动。

## 16. 风险与未决

1. **pi 目录内部布局耦合**：`dist/providers/data/*.json` 与 `models-store.json` 都不是文档化 API。缓解：manifest schemaVersion 校验、文件缺失即降级、`builtin-meta.ts` 的契约测试、pi 升级后跑一次冒烟。
2. **`?client_version=pi` 的副作用**：某些中转会 400、返回不同形状，或回 200 但空列表。缓解：三种「失败」都回退（§8.1），warning 说明实际用了哪一种。
3. **pi 目录与 models.dev 对同一模型给出相差 4 倍的窗口**：顺序已定（pi 目录优先），但两边都可能错。缓解：徽章 + 手改 + `[1M]` 标签规则。
4. **内置条目的未建模字段**：接管会重写文件，内置条目只保留 `apiKey`/`baseUrl`/`name`，其余丢弃（dry-run 里列出、有备份）；日常 PUT 保留（§9.4）。Azure Foundry 这类靠 `providers.azure.models` 工作的配置会在接管时被重写。
5. **订阅型供应商的期待管理**：UI 只能给命令提示，用户在网页里点不到登录。需要在验收时确认可接受。
6. **多秘密供应商（Cloudflare / Azure / Bedrock / Vertex）**：只能半自动，成功与否靠回读说话；界面不能因为写了 `apiKey` 就说成了（§9.5）。
7. **目录不可用时的降级**：内置条目只读、入口关闭，但已配置的仍能工作（pi 不依赖 m-pi）。需要一条测试确认降级下自定义供应商完全不受影响。

## 17. 实施顺序（供写 plan 参考）

1. `normalize.ts` + 宽容解析 + 来源枚举扩展（纯服务端，先让 `fetch-models` 输出变对）。
2. `pi-catalog.ts`（bundled + `models-store.json` 叠加）+ `builtin-meta.ts`（三形态）+ 摘要/详情两个端点。
3. service/schema 的 `kinds`（文件级）、内置条目读写与 pass-through、目录不可用降级。
4. 客户端三段式添加流程（桌面）。
5. 移动端两级页与壳高。
6. 齿轮 SVG。
7. e2e 与真机验收。
