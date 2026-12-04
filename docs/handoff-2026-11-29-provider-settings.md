# 交接文档：供应商设置页（2026-11-29）

给接手这个任务的 code agent。这份是**临时工作交接**，不是设计文档，也不是计划；正式 spec 还没写、没批准。
读完这份你应该能直接接上对话，不用重问一遍已经问过的事。

---

## 0. 一句话现状

用户要一个「设置页 → 供应商」Tab，用来手动配置自定义模型供应商（复刻 magpie 的添加自定义供应商体验）。
**目前只有可点原型 + 一批实测结论。m-pi 仓库里一行产品代码都没动。**

前一步是「头脑风暴」阶段，卡在：**等用户回答最后三个问题，然后写 design doc，再进 writing-plans**。
按仓库的 superpowers 规矩，design doc 没批准之前不要写产品代码、不要装依赖、不要建脚手架。

---

## 1. 谁做什么（角色）

- **用户**：单用户，Linux 服务器上跑 m-pi，用 pi 当内核。中文沟通，要求高保真 UI 原型先行。
- **Pi 1.7.0**：`/home/lwh/.pi/agent/bin/pi`，agent 目录 `~/.pi/agent`。
- **m-pi**：本仓库（`/home/lwh/agent-work/m-pi`）；线上部署在 `/opt/m-pi`（systemd `m-pi.service`，`0.0.0.0:8787`）。
- **CLIProxyAPI**：用户自建的中转，`http://127.0.0.1:8317`，配置 `/home/lwh/cliproxyapi/config.yaml`，pi 通过扩展包 `@router-for-me/pi-cliproxyapi-provider` 接它（`~/.pi/agent/cliproxyapi.json`）。**这是本次的主要测试对象。**

---

## 2. 已经定下来的（用户明确同意过）

### 2.1 外壳：整页设置，左侧竖 Tab，只有一个「供应商」
- 设置接管聊天区，**不要最左的会话列表**。
- 左侧竖排 Tab，现在只有「供应商」一个，以后加模型/会话/通知等。
- 结论来源：用户从三个方案（整页左竖 Tab / 整页顶横 Tab / 浮层对话框）里选了 A。

### 2.2 只有一个 Tab 的内容：列表 + 详情
- 列表：名称、协议、Base URL、模型数、连接状态；点进去是详情。
- 详情：名称 / 标识 / 接口协议 / Base URL / API Key / 模型勾选 / 每个模型的字段 / 高级。
- **不内置常用供应商预设**（阿里云 Token Plan、OpenRouter 等都不做）。只支持自定义。

### 2.3 「标识」字段必须有
用户同意在「名称」下面加一个「标识」（provider id）字段。
理由（三条都是真实的坑，不是虚构）：
1. 标识撞 pi 内置供应商（`openai`、`anthropic`…）会**改写内置那一条**，不是新增。pi 文档原话：*"A built-in provider ID changes that provider."*
2. 改标识会让已打开会话里存的 `旧id/模型` 失效。
3. 两个供应商同名会互相覆盖。

规则：`^[a-z0-9][a-z0-9._-]*$`，跟名称自动生成（中文名生成不出来，留空要求手填），撞内置/撞已有时变红，已是自己的 id 时只给黄色提示。

### 2.4 模型列表带「供应商标识/模型」前缀
用户要的是：会话里选模型时能看出是谁提供的，形如 `cliproxyapi/gpt-6.1-sol`。
**这不是我们造的花样**：pi 内部一直用 `(provider, id)` 当模型身份证，`set_model`、会话文件、models.json 存的全是这一对。我们只是把它显示出来。
- 前缀用 **provider id**（`cliproxyapi`），不是显示名——因为 `get_available_models` 不返回供应商显示名，只返回 id（已实测）。
- 供应商显示名要 m-pi 自己从 models.json 读回来。

### 2.5 models.dev 当「参考」，不当「事实」
用户同意用 models.dev 做参考值。三层优先级必须可见：
1. **供应商 `/models` 自己报的** ← 最可信
2. **models.dev 目录按 id 查的** ← 参考值，要标出来
3. **pi 默认 128000 / 16384** ← 都没有时兜底

UI 上每个数值都要有来源徽章（供应商 / 目录 / 默认 / 手填），因为同一个 id 两边能差 4 倍（见 §4.3）。

### 2.6 不做「思考档位合并」
用户明确否掉了。`deepseek-flash(high)`、`deepseek-flash(medium)` 是**那家代理自己在 CLIProxyAPI 里配的模型别名**，不是通用模式，原样当独立模型对待，不要解析成「模型 + 档位」再合并。
（早期原型里做过合并+档位勾选，v3 已删除，别再加回来。）

### 2.7 「接管」模型（用户提出的核心机制）
用户原话的意思，翻译成规则：

- 设置页有一个开关，决定 models.json 是否**由 m-pi 接管**。
- 接管时先判断这个文件是不是我们已经接管过的：
  - **已经是我们接管过的**（带标记 + 指纹一致）→ 直接写。
  - **不是我们写的**（无标记）→ 先备份到我们自己的备份目录，再接管。
  - **没有这个文件** → 直接新建（带标记）。
- 接管后新建/改写的文件里要有标记，标识「这个文件由 m-pi 写、由 m-pi 控制」。
- 备份放在 m-pi 服务自己的目录（原型用的是 `~/.local/state/m-pi/backups/models/`，可改）。
- 未接管时设置页**只读**。

---

## 3. 原型在哪、怎么看

```
m-pi/.superpowers/brainstorm/499841-1795910383/content/
├── settings-shell.html        # 第一轮：三种外壳方案（已过时，只作历史）
├── settings-providers.html    # 第二轮：单 Tab 设置页 + 编辑器（已被 v3 取代）
└── providers-v3.html          # ← 当前唯一有效原型
```

本地起一个静态服务即可（`file://` 也行）：

```bash
cd /home/lwh/agent-work/m-pi/.superpowers/brainstorm/499841-1795910383/content
python3 -m http.server 8080        # 然后打开 http://<host>:8080/providers-v3.html
```

原型是**单文件、无依赖、纯原生 JS**，所有数据写在页面里的 `state` 对象，网络动作是 `sleep()` 假装的。
接管流程是完整可点的：黄条 → 确认弹窗 → 绿条 → 备份列表 → 模拟被外部改过（红条）→ 覆盖/重载 → 还原 → 关闭接管。

**它只是视觉与交互参考，不是代码基础。** 真要落地请按 m-pi 现有 React + Tailwind 结构重写（见 §6）。

---

## 4. 实测结论（都跑过，可以直接当依据）

### 4.1 `get_available_models` 返回的是完整 Model 对象
对真实 pi 发 RPC：

```json
{"id":"gpt-6.1-sol","name":"gpt-6.1-sol","provider":"cliproxyapi",
 "api":"cliproxyapi-codex-responses","baseUrl":"http://127.0.0.1:8317/backend-api/",
 "reasoning":true,"input":["text","image"],"contextWindow":500000,"maxTokens":16384,
 "cost":{"input":2,"output":10,"cacheRead":0.1,"cacheWrite":2.5,"tiers":[…]},
 "thinkingLevelMap":{"off":null,"low":"low","high":"high","xhigh":"xhigh","max":"max","ultra":"ultra"},
 "compat":{"supportsMidConvoEffort":true},"lastSeenAt":…,"stale":true,"staleSince":…}
```

出现的字段：`api, baseUrl, compat, contextWindow, cost, id, input, lastSeenAt, maxTokens, name, provider, reasoning, stale, staleSince, thinkingLevelMap`。

**但 m-pi 现在把除 provider/id/name 之外的字段全丢了**——见 §6.1 的 `fetchModels`。

### 4.2 自定义供应商写的字段能原样往返
实验：临时 agent 目录里只写两个模型（一个只有 `id`，一个字段全填），pi 返回：

```json
{"id":"bare-model","contextWindow":128000,"maxTokens":16384,"reasoning":false,"input":["text"],
 "cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}

{"id":"full-model","name":"Full Model","reasoning":true,
 "thinkingLevelMap":{"low":"low","medium":"medium","high":"high"},
 "input":["text","image"],"contextWindow":300000,"maxTokens":32000,
 "cost":{"input":1,"output":2,"cacheRead":0.1,"cacheWrite":0.2}}
```

→ 上下文/输出/图片/推理/价格全部往返一致。
→ **只写 id 的模型，pi 会填成 128000 / 16384**（这就是「默认」层的实证）。
→ 但 **provider 的 `name`（显示名）读不回来**，返回里只有 `provider: "testrelay"`。

### 4.3 同一个 `/models` URL，三种问法三种答案（拿 CLIProxyAPI 实测）

| 请求方式 | 条目数 | 字段 | 有没有上下文 |
|---|---|---|---|
| `GET /v1/models` + `Authorization: Bearer` | 5 | `created, id, object, owned_by` | ❌ |
| `GET /v1/models` + `x-api-key` + `anthropic-version: 2023-06-01` | 5 | `created_at, display_name, id, max_input_tokens, max_tokens, object, owned_by, type` | ✅ `max_input_tokens` |
| `GET /v1/models?client_version=pi` | 5 | 56 个字段（`slug, display_name, context_window, input_modalities, supported_reasoning_levels, …`） | ✅ 最全 |

**结论：获取模型列表必须按用户在表单里选的那个协议去发，带对应的头。** 不能写死一种。

### 4.4 供应商值和 models.dev 会打架，差 4 倍
- CLIProxyAPI 自报 `deepseek-flash` 上下文 **272000**
- models.dev 里 `deepseek` 官方条目写 **1048576**

→ 供应商优先，目录只补空位，且必须标出来是参考值。
（models.dev 全量 `https://models.dev/api.json`，约 5.6MB，327 个 provider。同一个 `glm-5.3-flash` 在几十个 provider 下上下文从 327680 到 1048576 都有。）

### 4.5 pi 容忍 models.json 里的额外顶层键
往测试 models.json 塞 `"$m-pi": {"managed": true, "version": 1, …}`，pi 照常加载所有模型，不报错。
**⚠️ 注意**：`$` 开头不会被 JSON Schema 当成注释；实测能过，但这是**依赖 pi 的非严格校验**，落地时要在真实 pi 版本上再验一次，并考虑用更保守的键名（见 §7 问题 1）。

### 4.6 pi 不会写 models.json（只能读）
1.7.0 的 `dist/` 里，`/login`、`/logout` 的提示都明说 *"models.json config … unchanged"*。
→ 我们的标记不会被 pi 抹掉，接管方案成立。**但这条要随 pi 升级复查。**

### 4.7 写坏了 pi 会静默降级（重要）
故意删掉某个 provider 的 `baseUrl` 后，pi 只打一行：

```
Warning: models.json error: Provider "r1": Provider r1: "baseUrl" is required when defining custom models.
Warning: No models available. …
```

然后 `get_available_models` 返回 `{"models": []}` —— **所有模型消失，不崩**。
→ 保存前必须自己校验；保存后要做「回读确认」（重新 RPC 一次比对），否则用户以为配好了其实一个都没有。

### 4.8 改 models.json 后，跑着的 pi 进程看不到新模型
实验：进程起来 → 问模型列表 → 改文件加一个模型 → 再问 → **还是旧的**。新起一个进程就能看到。

→ **保存后必须提示「重开会话后生效」**，或者主动提供「重连受影响的会话」。这条直接影响「保存」按钮的文案。

---

## 5. 没做的（别以为已经做了）

- ❌ 没有任何产品代码。`client/`、`src/` 一行没动。
- ❌ 没有正式 design doc（`docs/superpowers/specs/`）。
- ❌ 没有 implementation plan。
- ❌ 没有数据库/持久化设计（供应商标识、备份索引、指纹存在哪还没定）。
- ❌ 没有 API 端点设计（`GET/POST /api/providers*`、备份、接管状态）。
- ❌ 没有「获取模型列表」的服务端代理（要防 SSRF：用户能填任意 URL，服务端代发请求前必须限制内网/回环策略）。
- ❌ 没有 API Key 的存储方案（现在模型里是明文 `apiKey`，但用户真实配置用的是 `$ENV` 或 `!command`）。
- ❌ 没有会话内模型选择器的改造（前缀显示还没实现，原型里只是「预览」页）。
- ❌ 没测过 Anthropic/Gemini/Responses 三种协议对真实第三方中转的兼容性（只测了 CLIProxyAPI）。

---

## 6. 现有代码的落点（动手前先看这几处）

### 6.1 模型字段被丢弃的地方
`src/server/sessions/commands.ts` → `fetchModels()`：只保留 `provider / modelId / label`，其余全扔。
`src/shared/session.ts` → `interface ModelOption { provider; modelId; label? }`
`src/server/sessions/manager.ts` → `normalizeModelState()` / `toModelOption()` 同理。

要显示上下文/价格/图片，就得把 `ModelOption` 加宽（`contextWindow`、`maxTokens`、`input`、`reasoning`、`cost`…），注意 `normalizeModelState` 是真实 pi 契约探测（`scripts/pi-contract.ts`）的回归基线，改的时候别把降级行为破坏掉。

### 6.2 模型选择器
`client/src/components/ModelPicker.tsx`：现在是原生 `<select>`，`modelLabel()` 逻辑是「有 label 用 label，否则 `provider/modelId`」——**前缀就是这样丢的**。
用户已经同意「模型多了换成可搜索列表」（这条算我替你定的，可以再确认）。

### 6.3 设置入口还没定
原型左下有「← 返回会话」。真实实现需要：
- `client/src/App.tsx` / `AppShell.tsx` 加路由或视图切换（现在没有 router，是单视图 + 条件渲染）。
- 侧栏底部或标题栏放齿轮。**用户还没定入口位置**（见 §7 问题 4）。

### 6.4 配置与路径
- `src/server/config.ts`、`src/server/paths.ts`：现有配置读 `~/.config/m-pi/config.json`，状态在 `~/.local/state/m-pi/`（SQLite、logs）。备份目录建议就放这里。
- `src/server/routes/*.ts`：现有路由都是 `auth` 保护的，新端点照抄。
- `src/server/db.ts` + `src/server/repositories/`：better-sqlite3，加表要写迁移。

### 6.5 环境坑
- **开发 checkout 里没有 `node_modules`**（`npm ls` 全是 UNMET）。跑测试前先 `npm ci`。
- Playwright 只在 `/opt/m-pi/node_modules` 里有，浏览器在 `~/.cache/ms-playwright`（chromium-1255）。
- 测试命令见仓库 `AGENTS.md`：`npm test` / `npm run test:e2e` / `npm run smoke:pi` / `npm run smoke:pi:model`。

---

## 7. 卡住的四个问题（先问用户，别自己拍）

### 问题 1（最重要）：接管时，不认识的字段怎么办
别人那份 models.json 里可能有 `compat`、`modelOverrides`、`oauth`、`cost.tiers`、`thinkingLevelMap`、`headers` 等我们不建模的字段。写回去时丢了就等于改坏了人家配置。

- **A（推荐）**：认识的字段自己管，**不认识的键原样保留**（读进来存原始片段，写回时拼回去）。代价：内存/持久化里要留原始 JSON 片段，合并逻辑要小心。
- **B**：接管即重写，只保留我们支持的字段，弹窗明确警告会丢字段、请自行核对备份。

已问用户，**还没回答**。

### 问题 2：「保存」的语义
- **A（推荐）**：点保存 = 立刻写 models.json，再提示「重开会话后生效」（§4.8）。
- **B**：先在 m-pi 存草稿，点「应用」才写文件。

已问用户，**还没回答**。

### 问题 3：接管开关默认开还是关
原型现在默认「未接管」，必须手动点一次「备份并接管」，之后才能编辑。
另一个选择是首次进设置页就引导接管（对全新机器更顺，对已有手工配置更吓人）。

### 问题 4：设置入口放哪
侧栏底部齿轮 / 会话标题栏 / 两处都放。**用户还没定。**

---

## 8. 建议的下一步（按顺序）

1. 把 §7 四个问题问完（问题 1、2 一定要有答案，否则数据模型会返工）。
2. 写 design doc：`docs/superpowers/specs/2026-11-29-m-pi-provider-settings-design.md`
   必需内容：intent/why、goals/non-goals/anti-goals、approaches（已比较过的三个外壳 + 选 A 的理由）、接管状态机、models.json 读写与备份契约、三层数值来源优先级、API 设计、服务端代发请求的 SSRF 边界、数据模型（供应商标识唯一性、指纹、备份索引）。
3. design doc 过 builder check（用一个干净 subagent 读一遍，把问题分三堆），然后交给用户批准。
4. 批准后才进 `superpowers:writing-plans`，写 plan，再动代码。
5. 实现建议顺序（供写 plan 参考）：
   a. `ModelOption` 加宽 + 契约测试回归（不动 UI，先把数据通上来）
   b. 只读的「供应商」页（读 models.json 渲染，未接管只读）
   c. 接管/备份/还原（写盘、指纹、备份索引）——**先做 dry-run 与回读确认**
   d. 编辑器（增删改、标识校验）
   e. 获取模型列表（服务端代发，按协议，三层来源）
   f. 会话内模型选择器加前缀 + 可搜索
   g. e2e（假 pi 服务里也要能跑通「接管 → 添加 → 会话里能看到」）

---

## 9. 硬约束（违反会返工）

1. **design doc 没批准不写产品代码**（仓库 superpowers 规矩）。
2. **pi 是内核**：不重写模型接入，只读写 pi 的配置文件 + 读 RPC 返回值。
3. **只动 `models.json`**：`auth.json`（登录凭证）、`settings.json` 一律不碰。
4. **接管必须可逆**：任何写入前都有备份，任何覆盖前都把当前内容再备份一次。
5. **供应商数值优先于目录猜测**，猜出来的值必须在 UI 上标出来。
6. **不做思考档位合并**（§2.6），不做内置供应商预设（§2.2）。
7. 不要在没有回读确认的情况下声称「保存成功」——§4.7 的静默降级是真的会发生。

---

## 10. 关键路径速查

| 东西 | 路径 |
|---|---|
| 当前原型 | `m-pi/.superpowers/brainstorm/499841-1795910383/content/providers-v3.html` |
| 原型服务状态 | 同目录上级 `state/server-info`（旧端口可能已失效，直接 `python3 -m http.server` 起新的更省事） |
| pi 二进制 | `/home/lwh/.pi/agent/bin/pi` |
| pi agent 目录 | `~/.pi/agent`（`models.json`、`auth.json`、`settings.json`、`cliproxyapi.json`） |
| pi 文档 | `/home/lwh/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/docs/`（重点：`models.md`、`models-configuration.md`、`rpc-commands.md`） |
| CLIProxyAPI 源码/配置 | `/home/lwh/cliproxyapi/`（`config.yaml`） |
| m-pi 部署 | `/opt/m-pi`（systemd `m-pi.service`，`0.0.0.0:8787`） |
| m-pi 项目约定 | `m-pi/AGENTS.md`、`docs/superpowers/specs/2026-11-22-m-pi-goals.md` |
