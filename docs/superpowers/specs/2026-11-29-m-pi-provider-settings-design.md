# m-pi 供应商设置与模型选择器设计

- 日期：2026-11-29
- 状态：待批准
- 范围：V2 能力版图中的「设置 / provider 管理」第一块
- 前置阅读：`docs/superpowers/specs/2026-11-22-m-pi-goals.md`、`docs/superpowers/specs/2026-11-22-m-pi-v1-spec.md`、`docs/handoff-2026-11-29-provider-settings.md`

## 1. 背景与动机

m-pi 以 pi 为内核，模型供应商由 pi 的配置决定。现在要新增/修改一个自定义供应商，只能手工编辑 `~/.pi/agent/models.json`：要知道 pi 的字段、自己找模型列表、自己算上下文和价格、改完还要重开会话，而且写坏了 pi 只打一行警告、模型直接消失（实测，见交接文档 §4.7）。

用户要一个设置页：在浏览器里列出、添加、编辑、删除自定义供应商，能拉取供应商的模型列表，数值有来源标记，并且安全地接管 `models.json`——有备份、有指纹、可还原。

这台机器的现状（实测）：

- `~/.pi/agent/models.json` **不存在**。
- 在用的 `cliproxyapi` 供应商由 pi 扩展包 `@router-for-me/pi-cliproxyapi-provider` 注册，配置在 `~/.pi/agent/cliproxyapi.json`，模型目录缓存在 `cliproxyapi-models.json`，协议是扩展自定义的 `cliproxyapi-codex-responses`。
- 用户计划后期卸载这个扩展，改用 `models.json` 的 `openai-completions` 走 CLIProxyAPI 的 `/v1`。卸载后扩展特有的 codex-responses 与 fast 模式会消失，这是已知代价。

因此本设计的第一条范围决定：**设置页只管理 `models.json` 里的自定义供应商；扩展/内置提供的供应商只读展示。** 不碰 `auth.json`、`settings.json`、扩展配置文件。

## 2. 目标

1. 设置外壳：整页设置，左侧竖排 Tab（当前只有「供应商」）；从侧栏底部齿轮进入，左下角「← 返回会话」。
2. 供应商列表：名称、标识、协议、Base URL、模型数、状态（由 m-pi 管理 / 只读 / 由扩展提供 / 文件被外部修改）。
3. 供应商详情：名称、标识、协议、Base URL、API Key、模型勾选、每个模型的字段、高级 JSON。
4. 接管机制：标记、指纹、dry-run、备份、还原、外部修改检测；接管前只读。
5. 保存即写文件，写后做回读确认；失败自动还原。
6. 从供应商的 `/models` 拉取模型，按协议发对应请求；数值按「供应商 → models.dev → pi 默认」三层来源并标徽章。
7. 会话内模型选择器改为锚定浮层（两栏：模型 + 思考级别），显示 `provider/modelId`，可搜索；列表由 pi 运行时可用性与本页配置的显示名/分组合并。
8. 新会话默认：m-pi 自己存的默认优先，未设置时跟随 pi；不写 pi 的 `settings.json`。
9. 在供应商详情里对单个模型做一次最小真实调用（固定提示「请回复你好」），确认它会响应。

## 3. 非目标

- 不做内置供应商预设（阿里云 Token Plan、OpenRouter 等都不做）。
- 不做「思考档位合并」：`deepseek-flash(high)` 这类是代理自己配的模型别名，原样当独立模型。
- 不管理扩展提供的供应商（如 cliproxyapi 扩展）；只读展示。
- 不写 `auth.json`、`settings.json`、`cliproxyapi.json` 或任何扩展配置。
- 不做多用户、按用户隔离的供应商配置。
- 不做运行中 pi 进程的热加载（pi 不支持，见交接文档 §4.8）。
- 不做供应商级「模型覆盖」界面（`modelOverrides` 不建模，接管时按 B 丢弃，可在 dry-run 里看到）。
- 不做基准测试、性能评测或多轮对话测试；只做单条固定提示「请回复你好」的连通性测试。
- 不写 pi 的 `settings.json`；新会话默认只存在 m-pi 自己的配置里。
- v1 不做按项目的默认模型（先做全局默认）。

## 4. 反目标

以下情况即使功能「看起来能用」也算失败：

- 保存后模型悄悄消失，而界面说保存成功。
- 创建/编辑时用供应商标识改写掉 pi 内置/扩展供应商（接管时显式丢弃旧覆盖并备份，不在此列）。
- 接管或保存时静默丢掉用户手写的字段，且没有备份、没有提示。
- 写坏 `models.json` 导致 pi 降级为空模型列表。
- 服务端代发请求被用来探测用户内网里与配置无关的服务。

## 5. 约束

来自仓库与交接文档，不可退让：

1. **pi 是内核。** 只读写 pi 的 `models.json`，不重写模型接入、协议实现、会话格式。
2. **design doc 批准前不写产品代码。**
3. **接管必须可逆。** 任何写入前都备份；覆盖外部修改前再备份。
4. **供应商数值优先于目录猜测**，猜出来的值必须在 UI 标出来。
5. **不做思考档位合并、不做内置预设。**
6. **没有回读确认就不能声称保存成功。**
7. **RPC 契约回归基线不能被破坏**：`normalizeModelState` 的降级行为、`scripts/pi-contract.ts` 的探测都要继续通过。
8. 单用户、所有新端点走现有 `auth` 保护与 Origin/Referer 校验。

## 6. 已定决策

| # | 决策 | 来源 |
|---|---|---|
| 1 | 外壳：整页设置、左侧竖 Tab、不要最左会话列表 | 前序对话 |
| 2 | 只做自定义供应商，不做预设 | 前序对话 |
| 3 | 必须有「标识」（provider id）字段，规则 `^[a-z0-9][a-z0-9._-]*$` | 前序对话 |
| 4 | 模型显示 `provider/modelId` 前缀 | 前序对话 |
| 5 | models.dev 只作参考，三层来源可见 | 前序对话 |
| 6 | 不做思考档位合并 | 前序对话 |
| 7 | 接管：标记 + 备份 + 指纹 + 可还原；未接管只读 | 前序对话 |
| 8 | **范围 A**：只管理 `models.json`；扩展/内置供应商只读；扩展 id 也算占用 | 本次对话 |
| 9 | **接管即重写**：结果等于一份全新的 `models.json`，只保留 m-pi 建模的字段与自定义供应商；旧字段/旧条目不复用，只进备份；dry-run 列出将丢弃的内容 | 本次对话 |
| 10 | **高级 = 受控 JSON 输入框**，按供应商/模型挂原始片段，由 m-pi 保存和校验 | 本次对话 |
| 11 | **保存即写**：立刻写文件 → 回读确认 → 提示新会话生效；失败自动还原 | 本次对话 |
| 12 | **接管开关默认关**：未接管只读，手动「备份并接管」；没有文件时按钮为「创建配置」 | 本次对话 |
| 13 | **入口**：侧栏底部齿轮 | 本次对话 |
| 14 | **加「测试模型」**：固定提示「请回复你好」，由 m-pi 服务直接调供应商 API 做一次真实调用 | 本次对话 |
| 15 | **选择器逻辑**：pi 运行时可用性为准，models.json 只提供显示名/分组/元数据；只显示 pi 返回的模型 | 本次对话 |
| 16 | **交互 A**：锚在输入框 chip 上的两栏浮层（模型 + 思考级别） | 本次对话 |
| 17 | **新会话默认 A+C**：m-pi 配置优先，未设置跟随 pi；不写 `settings.json` | 本次对话 |

## 7. 方案比较（已发生过的选择）

### 7.1 设置外壳

- A（选中）：整页设置 + 左侧竖 Tab，接管聊天区。
- B：整页 + 顶部横 Tab。
- C：浮层对话框。

选 A：以后会加模型、会话、通知等 Tab；竖排能容纳更多项，浮层太挤。

### 7.2 范围

- A（选中）：只管 `models.json` 的自定义供应商；扩展/内置只读。
- B：A + `modelOverrides`，能改扩展模型的元数据。
- C：连扩展配置文件一起管。

选 A：符合「pi 是内核、只动 models.json」；扩展供应商用的是自定义协议，`models.json` 承载不了；用户计划卸载扩展。

### 7.3 接管时的未知字段

- A：保留未知键（读原始片段、写回拼回）。
- B（选中）：接管即重写，只保留建模字段和自定义供应商；内置/扩展供应商的覆盖条目不保留；dry-run 警告 + 备份。用户明确：结果就是一份全新的 `models.json`，旧内容需要时从备份恢复。

选 B：用户要的是「接管后由 m-pi 全权配置」，不是复用旧文件。安全由 dry-run、备份、还原兜底。

### 7.4 高级字段

- A（选中）：详情页「高级」是一个 JSON 输入框，按供应商/模型挂原始片段，m-pi 校验并保存。
- B：只放几个固定开关，不支持 `compat` 等。

选 A：第三方中转经常需要 `compat`（如 `thinkingFormat: "deepseek"`、`supportsReasoningEffort`），pi 按 URL 猜不准；固定开关覆盖不到。

### 7.5 保存语义

- A（选中）：保存即写 + 回读确认。
- B：先存草稿，再点「应用」。

选 A：文件是唯一事实，少一层草稿状态；回读确认能兜住 pi 的静默降级。

### 7.6 接管默认与入口

- 接管默认关（选中）：可控，尤其因为接管会重写。
- 入口放侧栏底部齿轮（选中）：设置是应用级的，不依赖会话存在。

## 8. 用户可见行为

### 8.1 进入与外壳

```
┌──────────────────────────────────────────────┐
│ [供应商]   供应商                    ← 返回会话 │
│             ┌──────────────────────────────┐ │
│             │ 状态条（未接管/已接管/被外部改） │ │
│             │ 供应商列表                    │ │
│             │  ...                         │ │
│             └──────────────────────────────┘ │
└──────────────────────────────────────────────┘
```

- 正常会话视图侧栏底部有齿轮按钮（`aria-label="设置"`）。
- 点击后 `AppShell` 切到设置视图；不引入 router，用组件状态 + `#settings/providers` 可选 hash。
- 设置视图左侧竖 Tab 当前只有「供应商」；左下角「← 返回会话」。
- 设置视图不显示会话列表。

### 8.2 供应商列表

每行显示：显示名、标识（等宽字体）、协议徽章、Base URL、模型数、状态点。

状态：

| 状态 | 含义 | 可编辑 |
|---|---|---|
| 未接管（文件存在） | 有 `models.json` 但没有 m-pi 标记 | 否 |
| 未创建 | 没有 `models.json` | 否（可「创建配置」） |
| 已接管 | 有标记且指纹一致 | 是 |
| 外部已修改 | 有标记但指纹不一致 | 否，先处理 |
| 由扩展/内置提供 | 来自 `get_available_models`，不在 `models.json` | 否 |

顶部按钮：

- 未接管：「备份并接管」。
- 未创建：「创建配置」。
- 已接管：「添加供应商」。
- 外部已修改：不显示添加入口，显示处理条。

扩展/内置供应商放在单独分组，折叠显示，标「由扩展提供 / 由 pi 内置提供」，只读。文件里若存在「内置/扩展供应商的覆盖条目」（如 `providers.anthropic.baseUrl`），接管时按决策 9 丢弃，只在 dry-run 与备份里可见；页面不把它们当供应商展示。

### 8.3 接管流程

1. 点「备份并接管」（或「创建配置」）。
2. 服务端 dry-run：
   - 解析文件；解析失败 → 弹窗显示错误位置，禁止接管。
   - 计算将丢弃的字段路径，例如：
     - `providers.relay.compat`
     - `providers.relay.models[0].inputLimits`
     - `providers.relay.modelOverrides`
     - 顶层未知键
3. 弹窗列出这些路径和整条被丢弃的供应商条目（例如内置/扩展供应商覆盖），只有一个动作：「接管并丢弃这些内容」。用户明确：接管结果就是一份全新的 `models.json`；旧内容只在备份里，需要时可还原，不做字段搬运。
4. 确认后：先备份当前文件（reason=`takeover`），再写规范化文件（含 `$m-pi` 标记），更新指纹，回读确认。
5. 回读失败 → 自动还原备份，报错。
6. 成功后状态变为「已接管」。

没有 `models.json` 时：「创建配置」直接写 `{ "$schema": ..., "$m-pi": {...}, "providers": {} }`，备份步骤跳过（没有原文件），回读确认仍要做。

### 8.4 供应商详情

表单分区：

1. **基本**
   - 名称（显示名，必填，默认同标识）
   - 标识（provider id，必填；从名称自动生成；中文名生成不出时留空并要求手填）
   - 接口协议（下拉）：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`、`azure-openai-responses`
   - Base URL（必填，http/https 绝对 URL；提示通常以 `/v1` 结尾）
   - API Key（密码框，可显示；提示支持 `$ENV`、`${ENV}`、`!command`，原样写入）
   - 服务端解析规则：拉取模型时只解析 `$ENV`/`${ENV}`（从 m-pi 服务环境读取）；**不执行 `!command`**（不在 Web 服务里新增命令执行面）。命令型凭据可以正常保存，但拉取模型时需在弹窗里临时填一个明文 key（不保存）。
2. **模型**
   - 「获取模型列表」按钮 → 拉取并展示候选（复选框）。若供应商的 key 是 `!command`，弹窗要求临时明文 key，且不保存。
   - 已配置的模型默认勾选；取消勾选会在保存时删除。
   - 可手动「按 ID 添加」。
   - 每个模型一行，可展开编辑：显示名、上下文、最大输出、输入类型（text/image）、推理开关、价格四项、思考档位映射、高级 JSON。
   - 每个数值旁边有来源徽章：`供应商` / `目录` / `默认` / `手填`。
3. **高级**
   - 供应商级 JSON 输入框 + 每个模型的高级 JSON。
   - 实时 JSON 语法校验；键冲突校验（见 §10.4）。

只读状态下所有输入禁用，顶部条说明原因和下一步。

底部固定操作条：`保存`、`删除供应商`（详情页）、`取消`。保存中显示「写入并校验…」。

### 8.5 保存流程

1. 客户端带 `revision`（打开详情时的文件哈希）提交。
2. 服务端校验 revision；不一致 → `409 drift`，客户端显示「文件已被外部修改」条，提供：
   - 「重新加载」（丢弃本地编辑）
   - 「覆盖（先备份）」
3. 校验通过 → 备份（reason=`save`）→ 原子写 → 更新指纹。
4. 回读：起一个短生命周期的 pi RPC 进程，调 `get_available_models`，比对写入的 `provider/modelId` 集合。
5. 回读结果分三类：
   - 写入的供应商出现且模型齐全 → 成功。
   - 供应商缺失，且它的 `apiKey` 是字面量 → 视为配置错误，还原保存前备份，返回 `422 readback-failed`。
   - 供应商缺失，且没有 `apiKey` → 可能来自 `auth.json`/环境凭据，保留文件，给警告。
   - 供应商缺失，但 `apiKey` 是 `$ENV`/`!command` 引用 → 视为「凭据未在服务环境解析」，保留文件，返回成功 + 警告「已保存，但当前环境看不到该供应商的模型；请检查 systemd 环境变量」。
   - 原本没有 `models.json` 的首次创建失败：删除新文件，把尝试写入的内容存到备份目录（reason=`failed-save`），再返回错误。
   - 还原操作的回读失败：用刚做的 `before-restore` 备份把文件再还原回去，返回错误。
6. 成功 → 返回新 revision、警告、受影响的运行中会话列表。
7. UI 显示「已保存。新会话生效」；若有运行中会话，列出并提供「重连空闲会话」。**不自动杀掉正在流式输出的会话**；运行中的只提示「本轮结束后重开」。

### 8.6 外部修改处理

- 打开设置页时比较当前文件哈希与状态文件里的 `lastWrittenHash`。
- 不一致 → 红色状态条：
  - 「重新加载」：重新解析文件，丢弃未保存编辑。
  - 「覆盖」：先备份（reason=`overwrite-external`），再用当前编辑内容重写。
  - 「查看备份并还原」。
- 如果文件里的 `$m-pi.version` 高于本版支持的版本 → 只读 + 提示升级 m-pi。

### 8.7 删除与还原

- 删除供应商：确认弹窗（说明会先备份），保存流程同 §8.5。
- 备份列表：按时间倒序，显示时间、原因、文件大小、模型数。可「还原」。
- 还原：先备份当前文件（reason=`before-restore`），再原子覆盖，更新指纹，回读确认。
- 还原到接管前的文件后，标记消失，状态回到「未接管」，符合可逆语义。

### 8.8 测试模型

- 每个已保存的模型行有「测试」按钮；供应商详情顶部也有「测试连接」（测第一个已选模型）。
- 有未保存改动时按钮禁用，提示「先保存再测试」。
- 点击后先显示一行确认：「将发送『请回复你好』，可能产生少量费用」，确认后执行。
- 过程：由 m-pi 服务按协议直接发一次最小请求（不经过 pi、不起临时会话、不写盘），等响应；超时 30 秒就报「超时」。
- 结果：显示模型回复（截断显示）、耗时、成功/失败；失败显示脱敏后的错误原因。
- 这是连通性测试：验证 endpoint、key、model 能响应；不覆盖 pi 的 `compat`、思考级别等完整路径。
- 测试只读已保存的 `models.json`，不写文件、不备份、不改变当前会话的模型。
- 「由扩展提供」的供应商不显示测试按钮（不在本页管理）。
- 同一供应商同一时间只允许一个测试。

## 9. `models.json` 读写契约

### 9.1 文件位置

- agent 目录：`PI_CODING_AGENT_DIR` 环境变量优先，否则 `~/.pi/agent`。
- 文件：`<agent-dir>/models.json`。
- m-pi 新增可选配置 `piAgentDir`（支持 `~` 展开），默认取上述值；测试可指向临时目录。
- 该配置全局生效：`spawnPi` 启动所有 pi 子进程（会话、回读探针、契约脚本）时都注入 `PI_CODING_AGENT_DIR`，避免设置页读写一个文件、会话读另一个文件。
- 状态与备份目录：`~/.local/state/m-pi/`（沿用现有 state 根）。

### 9.2 文件形状

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "$m-pi": { "managed": true, "version": 1 },
  "providers": {
    "myrelay": {
      "name": "My Relay",
      "baseUrl": "http://127.0.0.1:8317/v1",
      "api": "openai-completions",
      "apiKey": "$MY_RELAY_KEY",
      "models": [
        {
          "id": "gpt-6.1-sol",
          "name": "GPT 6.1 Sol",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 500000,
          "maxTokens": 16384,
          "cost": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 },
          "thinkingLevelMap": { "off": null, "low": "low", "high": "high" }
        }
      ]
    }
  }
}
```

- `$m-pi` 是顶层标记。交接文档 §4.5 已在 pi 1.7.0 实测：额外顶层键不影响加载。**每次升级 pi 都要复查**；若未来 pi 变严格，状态文件是权威，标记只作提示，可去掉。
- `$schema` 已知键，接管时保留原值；没有则补默认。
- 只写建模字段；空的可选字段省略。
- 高级 JSON 深合并进对应 provider/model 对象。
- 顶层只允许 `$schema`、`$m-pi`、`providers`；其他顶层键按 B 丢弃，dry-run 列出。
- `providers` 里 id 属于内置/扩展供应商的条目（覆盖项）不是自定义供应商，接管时整条丢弃，dry-run 列出；需要时从备份恢复。
- JSON 2 空格缩进，末尾换行。
- 原子写：同目录临时文件 → `fsync` → `rename`。写前再次读取并比对哈希，防止读改写窗口内被外部改动。

### 9.3 标记与指纹

- 文件内标记只表示「这个文件由 m-pi 管理」，不随每次写入变化（避免自我引用）。
- 指纹 = 写入完成后文件内容的 SHA-256，存在状态文件里：

```json
{
  "version": 1,
  "files": {
    "/home/lwh/.pi/agent/models.json": {
      "lastWrittenHash": "sha256:...",
      "lastWrittenAt": "2026-11-29T12:00:00.000Z",
      "sources": {
        "myrelay": {
          "models": {
            "gpt-6.1-sol": {
              "contextWindow": "provider",
              "maxTokens": "catalog",
              "cost": "catalog"
            }
          }
        }
      }
    }
  }
}
```

- 来源值：`provider` / `catalog` / `default` / `manual`。只用于 UI 徽章，不写进 `models.json`。
- 文件被外部修改或状态丢失时清空该文件的 `sources`；徽章显示「已配置」，下次拉取/保存时重建。
- 状态文件：`~/.local/state/m-pi/models-state.json`，原子写。
- 状态文件丢了：若文件有标记 → 视为已接管，指纹未知（显示「无法判断是否被外部修改」，下次保存时重建基线）；若没有标记 → 未接管。
- 不使用数据库表：备份与状态自描述，便于手工恢复；后续要迁移到 SQLite 不影响契约。

### 9.4 备份

- 目录：`~/.local/state/m-pi/backups/models/`。
- 文件名：`models-YYYYMMDD-HHmmss-SSS-<reason>.json`，reason ∈ `takeover`、`save`、`overwrite-external`、`before-restore`。
- 内容是原文件字节拷贝；不自动清理（文件很小；后续可加保留策略）。
- 备份列表直接读目录；模型数按需解析，解析失败显示「无法解析」。

### 9.5 接管状态机

```
absent ──创建配置──▶ managed
unmanaged ──备份并接管──▶ managed
managed ──外部修改──▶ drift ──重载/覆盖──▶ managed
managed ──还原接管前备份──▶ unmanaged
drift ──还原──▶ managed / unmanaged（取决于备份内容）
```

- `absent`：没有文件。
- `unmanaged`：文件存在、JSON 合法、无标记。
- `managed`：有标记、指纹一致。
- `drift`：有标记、指纹不一致（状态文件还在）；状态文件整体丢失时算 `managed` + 指纹未知，不算 drift。
- 文件 JSON 非法：单独状态 `invalid`，禁止接管/保存，只读显示错误。

## 10. 数据模型与校验

### 10.1 规范化供应商

```ts
export type ProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai"
  | "azure-openai-responses";

export interface ProviderModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  thinkingLevelMap?: Record<string, string | null>;
  advanced?: Record<string, unknown>;
}

export interface ProviderConfig {
  id: string;
  name?: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey?: string;
  models: ProviderModel[];
  advanced?: Record<string, unknown>;
}
```

### 10.2 标识规则

- 正则 `^[a-z0-9][a-z0-9._-]*$`，最长 64。
- 从显示名自动生成：转小写、非 `[a-z0-9._-]` 变 `-`、去首尾 `-`；结果为空（如纯中文）则留空要求手填。
- 冲突检查，红色错误：
  - 与另一个 `models.json` 供应商重复。
  - 与 `get_available_models` 里的 provider id 重复（内置或扩展）。
  - 与保守内置清单重复：`openai`、`anthropic`、`google`、`google-vertex`、`xai`、`groq`、`mistral`、`openrouter`、`deepseek`、`zai`、`qwen`、`moonshot`、`together`、`fireworks`、`cerebras`。
- 改自己的标识：黄色提示「已打开会话里保存的旧模型选择会失效」。
- 标识一旦创建，编辑时默认锁定；解锁需确认。

### 10.3 字段校验

- 名称：1–100 字符。
- Base URL：`http:`/`https:` 绝对 URL；禁止用户名密码内嵌；禁止片段。
- API Key：任意字符串；不校验内容；日志与错误信息一律脱敏。
- 模型 id：非空、≤200 字符；同一个供应商内唯一。
- `contextWindow`、`maxTokens`：正整数；`maxTokens ≤ contextWindow` 仅警告。
- 价格：非负数；四项要么全空（不写 `cost`），要么全有（缺的补 0）。
- `input`：只允许 `text`、`image`，至少一项。
- `thinkingLevelMap`：键只允许 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`；值为字符串或 `null`。
- 保存前跑一遍与 pi 必填项一致的本地校验：供应商必须有 `baseUrl` 和 `api`（provider 或 model 级；我们统一要求 provider 级），模型必须有 `id`，`cost` 若存在必须有四项。

### 10.4 高级 JSON 校验

- 必须是 JSON 对象。
- 按作用域禁止表单已管理的键：
  - 供应商级：`name`、`api`、`baseUrl`、`apiKey`、`models`。
  - 模型级：`id`、`name`、`reasoning`、`input`、`contextWindow`、`maxTokens`、`cost`、`thinkingLevelMap`。
  - 冲突时报错并列出键名，避免两处写同一个值。
- 作用域外的键可以放：例如模型级 `api`、`baseUrl`、`headers`、`compat`，供应商级 `modelOverrides`、`headers`、`compat`。
- 高级 JSON 只用于用户显式配置，不承担接管时的字段搬运（决策 9）。
- 供应商级禁止 `providers`（结构性键）。
- 合并顺序：先写表单字段，再把高级 JSON 的键并入；因为已禁止冲突，结果确定。
- 高级 JSON 不参与「未知字段」判断：它是 m-pi 管理的字段。

## 11. 三层数值来源

每个数值字段记录来源：

1. **供应商**：`/models` 返回的值（最可信）。
2. **目录**：models.dev 按模型 id 查到的值（参考）。
3. **默认**：pi 默认 `contextWindow=128000`、`maxTokens=16384`。
4. **手填**：用户改过。

规则：

- 供应商给了值就用供应商；目录只补空位；都没有才用默认。
- UI 徽章显示来源；目录值旁加「参考」样式。
- models.dev 查询按精确模型 id 全局查找：
  - 所有匹配项数值一致 → 采用。
  - 匹配项数值不一致 → 不自动填，显示「目录值不一致（A–B）」，让用户手填。
  - 无匹配 → 不填。
- models.dev 缓存：`~/.local/state/m-pi/cache/models-dev.json`，TTL 7 天；拉取失败用旧缓存；无缓存则跳过目录层。
- 目录字段映射（实现时用一次 spike 确认）：上下文、最大输出、输入类型、推理、价格。

## 12. 获取模型列表

### 12.1 端点

`POST /api/providers/fetch-models`：

```json
{ "api": "openai-completions", "baseUrl": "http://127.0.0.1:8317/v1", "apiKey": "$KEY" }
```

已保存的供应商也可以只传 `{ "providerId": "myrelay" }`，服务端从当前文件读连接信息。`apiKey` 支持 `$ENV`/`${ENV}`，从 m-pi 服务环境解析；`!command` 不执行，请求里改为要求临时明文 key（不保存）。

返回：

```json
{
  "models": [
    { "id": "gpt-6.1-sol", "name": "gpt-6.1-sol", "contextWindow": 500000,
      "maxTokens": 16384, "input": ["text","image"], "reasoning": true,
      "cost": { ... }, "source": "provider" }
  ],
  "warnings": ["供应商未返回上下文，已用目录值"]
}
```

### 12.2 协议适配

| 协议 | 请求 | 解析 |
|---|---|---|
| `openai-completions` / `openai-responses` | `GET {baseUrl}/models`，`Authorization: Bearer <key>`（key 非空时） | `data[].id` |
| `anthropic-messages` | `GET {baseUrl}/models`，`x-api-key: <key>`，`anthropic-version: 2023-06-01` | `data[]`：`id`、`display_name`、`max_input_tokens`、`max_tokens` |
| `google-generative-ai` | `GET {baseUrl}/models?key=<key>` | `models[]`：`name`（去掉 `models/`）、`displayName`、`inputTokenLimit`、`outputTokenLimit`、`supportedGenerationMethods` |
| `azure-openai-responses` | 同 openai-responses，`api-key` 头 + `api-version` 由 Base URL 查询串提供 | `data[].id` |

- Base URL 拼接：确保尾部 `/`，再拼 `models`；用户填 `http://host:8317` 时得到 `/models`，填 `http://host:8317/v1` 时得到 `/v1/models`。表单提示「通常以 /v1 结尾」。
- 不发送 `client_version=pi` 等厂商特化参数；保持标准契约。
- 未在真实第三方中转上验证过的协议（Anthropic/Gemini/Responses）标为「实验」，实现后补手工冒烟。

### 12.3 SSRF 边界

单用户、所有端点已认证、写操作有 Origin/Referer 校验；但服务端代发请求仍要收敛：

- 只允许 `http:`/`https:`。
- **允许回环与私网**：用户的主要场景就是本机 `127.0.0.1:8317` 的中转，不能一刀切封内网。
- 禁止自动跟随重定向；如需跟随，最多 3 次且每次重新校验协议与主机。
- 超时 10 秒；响应体上限 2 MiB；只读不写。
- 不把上游原始响应或 `apiKey` 回传给前端；错误信息脱敏。
- 残余风险：已登录用户可借它探测自己服务器的内网——这是单用户自有服务器的可接受风险，写进文档。
- 若未来做多用户，必须重新设计（默认拒绝私网 + 白名单）。

## 13. 回读与真实调用测试

### 13.1 回读确认

保存后必须确认 pi 真的看到了新模型：

- 用现有 `spawnPi` 起一个短生命周期 `--mode rpc` 进程，cwd 用 state 下的临时空目录（避免加载项目配置），`get_available_models`，然后关闭。
- 比对与分类（见 §8.5）：字面量 key 的供应商缺失 → 失败；无 key 或引用型 key 的供应商缺失 → 警告；多出来的模型不算失败。
- 探针 cwd 用空临时目录，只加载全局扩展；项目级 `.pi/extensions` 注册的供应商不在检查范围内（记为限制）。
- 超时 10 秒；失败按回读失败处理。
- 不使用 `pi --list-models` 文本输出（解析脆弱）。
- 运行中的会话进程不会看到新模型（交接文档 §4.8），所以回读必须用新进程；UI 另行提示重开。

### 13.2 测试模型

- 由 m-pi 服务端直接向供应商 API 发一次最小请求；不经过 pi，不起临时会话，不写盘。
- 复用 §12 的协议适配、SSRF 守卫与凭据解析规则（`$ENV`/`${ENV}`；`!command` 需临时明文 key）。
- 每种协议的最小请求：
  - `openai-completions`：`POST {baseUrl}/chat/completions`，`{ model, messages:[{role:"user",content:"请回复你好"}], max_tokens:32, stream:false }`。
  - `openai-responses` / `azure-openai-responses`：`POST {baseUrl}/responses`，`{ model, input:"请回复你好", max_output_tokens:32 }`；Azure 用 `api-key` 头。
  - `anthropic-messages`：`POST {baseUrl}/messages`，`{ model, max_tokens:32, messages:[{role:"user",content:"请回复你好"}] }`，带头 `x-api-key`、`anthropic-version: 2023-06-01`。
  - `google-generative-ai`：`POST {baseUrl}/models/{model}:generateContent?key=...`，`{ contents:[{parts:[{text:"请回复你好"}]}], generationConfig:{maxOutputTokens:32} }`。
- 从响应里取第一段文本（字段按协议），返回 `{ ok, reply, latencyMs, model, error? }`；错误脱敏，不含 key。
- 超时 30 秒；输出上限 32 token，避免产生明显费用。
- 这是连通性测试：验证 endpoint、key、model 能响应；不覆盖 pi 的 `compat`、思考级别、工具调用等完整路径。需要验证 pi 实际路径时，仍以真实会话为准。
- 不引入 pi SDK 依赖：直接 HTTP 最小实现，避免 m-pi 与 pi-ai 版本耦合。
- 同一供应商同一时间只跑一个测试；服务端用互斥锁排队或直接返回「正在测试」。

## 14. 服务端设计

### 14.1 模块

```
src/shared/providers.ts            共享类型（ProviderConfig、状态、API 响应）
src/server/providers/models-file.ts 解析/校验/序列化/原子写/备份/哈希
src/server/providers/schema.ts      规范化、标识校验、未知字段 diff、高级 JSON 冲突
src/server/providers/service.ts     状态机、接管、保存、还原、drift、互斥锁
src/server/providers/fetch.ts       协议适配、SSRF 守卫、归一化（模型列表 + 测试请求）
src/server/providers/catalog.ts     models.dev 缓存与查询
src/server/providers/probe.ts       短生命周期 pi RPC 回读
src/server/routes/providers.ts      HTTP 端点
```

### 14.2 API

所有端点走现有 `auth` 保护；写操作沿用现有 Origin/Referer 校验。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/providers` | 文件状态、供应商列表、外部供应商、备份列表 |
| GET | `/api/providers/:id` | 单个供应商详情（含高级 JSON） |
| POST | `/api/providers/takeover` | `{ dryRun?: true }`；返回将丢弃字段；非 dry-run 执行接管 |
| POST | `/api/providers` | 新建供应商；body 含 `revision` |
| PUT | `/api/providers/:id` | 更新；body 含 `revision` |
| DELETE | `/api/providers/:id` | 删除；body 含 `revision` |
| POST | `/api/providers/fetch-models` | 拉取模型列表 |
| POST | `/api/providers/:id/test` | 对指定模型发一次固定提示，返回回复/耗时/错误 |
| GET | `/api/providers/backups` | 备份列表 |
| POST | `/api/providers/backups/:name/restore` | 还原备份 |
| POST | `/api/providers/reconnect-sessions` | 重连空闲会话（可选，P1） |
| GET | `/api/settings/new-session-default` | 读取 m-pi 新会话默认 |
| PUT | `/api/settings/new-session-default` | 设置或清除默认；body 为 `{ provider, modelId, thinkingLevel? }` 或 `null` |

`GET /api/sessions/:id/model-state` 扩展返回 `providers` 与每个模型的 `thinkingLevelMap`；`setModel`/`setThinkingLevel` 的 WS 回执见 §15.3.3。

统一错误形状：

```json
{ "error": { "code": "drift", "message": "文件已被外部修改", "details": { ... } } }
```

错误码：`invalid-body`、`validation-failed`、`drift`、`readback-failed`、`upstream-error`、`file-unreadable`、`file-invalid`、`not-managed`、`conflict`。

### 14.3 并发

- 进程内 promise 链互斥，所有写操作串行。
- `revision` 防止多标签页覆盖。
- 写前二次哈希，防外部进程在读写窗口改文件。
- 回读进程失败不影响已写入文件，但会触发还原（保存路径）。

### 14.4 路径与权限

- `realpath` 解析；文件是符号链接时写真实目标。
- 目录不可写、文件不可读 → 明确错误，不尝试创建目录（agent 目录必须已存在）。
- 备份目录启动时惰性创建。

## 15. 前端设计

### 15.1 视图与状态

- `AppShell` 增加 `view: "sessions" | "settings"`；设置视图替换聊天区，不渲染会话列表。
- 侧栏底部齿轮按钮。
- 设置页局部状态：`fileStatus`、`providers`、`externalProviders`、`selectedId`、`draft`、`dirty`、`saving`、`error`。
- 数据用 `fetch` 调 `/api/providers*`；不放进会话 WebSocket 协议。
- 可选：`location.hash = "#settings/providers"`，刷新后仍停在设置页；不实现浏览器后退。

### 15.2 组件

```
client/src/components/settings/SettingsShell.tsx
client/src/components/settings/ProviderList.tsx
client/src/components/settings/ProviderDetail.tsx
client/src/components/settings/ProviderForm.tsx
client/src/components/settings/ModelRow.tsx
client/src/components/settings/AdvancedJson.tsx
client/src/components/settings/TakeoverDialog.tsx
client/src/components/settings/SourceBadge.tsx
client/src/components/settings/BackupList.tsx
```

模型选择器：

```
client/src/components/ModelPicker.tsx         重写为锚定浮层
client/src/components/model-picker/ModelList.tsx
client/src/components/model-picker/ThinkingLevelList.tsx
```

风格沿用现有 Tailwind 暗色（`neutral-900/950`、`border-neutral-800`）。

### 15.3 模型选择器

去掉居中弹窗，改成锚在输入框底部 chip 上的浮层。

#### 15.3.1 数据来源与合并

- **定义层**：设置页写 `models.json`（供应商、模型、显示名、上下文/价格、思考映射）。
- **可用层**：`GET /api/sessions/:id/model-state` 内部走 pi RPC：
  - `get_available_models`：本会话真正可用的模型（已按凭据过滤）。
  - `get_available_thinking_levels`：当前模型的思考级别。
  - `get_state`：当前模型与思考级别。
- **展示层**：服务端把 `models.json` 的供应商显示名与 `managed` 标记贴到可用列表上；只展示可用层里有的模型。
- **身份**：`(provider, modelId)`。显示 `${provider}/${modelId}`，显示名只做副标题。
- **元数据**：上下文、最大输出、价格、推理、输入类型直接用 pi 返回的 Model 对象，不再重算。
- **分组**：自定义供应商按 `models.json` 顺序在前；内置/扩展按 provider id 排序。组标题用显示名，副标题用 id（不同时）。
- 配置里有、但 `get_available_models` 没返回的模型不显示；设置页负责解释原因（凭据、URL、加载错误）。
- 当前模型不在可用列表时，选择器顶部显示一行「当前模型不可用」，允许换模型；chip 保留原值并标警告。

#### 15.3.2 交互

- 入口：输入框底部 chip（`provider/modelId · 思考 high`）和标题栏「模型」按钮，打开同一个锚定浮层。
- 浮层两栏：
  - 左栏：搜索框 + 按供应商分组的模型列表；当前项打勾。
  - 右栏：高亮模型的思考级别；当前项打勾；非推理模型显示「不支持思考」。
- 点模型：立即切换；右栏换成该模型的级别。
- 点级别：立即切换级别；如果该模型尚未选中，先切模型再切级别。
- 键盘：↑/↓ 选模型，←/→ 在栏之间移动，Enter 应用，Esc 关闭；输入即搜索。
- 搜索匹配 provider id、供应商显示名、model id、模型显示名。
- 浮层不遮挡输入框；移动端退化为单栏（先模型后级别）。
- 切换提示：「下一轮对话生效」。运行中允许切换，排队语义由 pi 决定。

#### 15.3.3 切换与回执

现在 `setModel` / `setThinkingLevel` 是发完就算，弹窗乐观更新；pi 拒绝时 chip 与实际不一致。改为：

- WS 命令增加可选 `requestId`。
- 服务端成功返回 `{ type: "modelState", sessionId, requestId, state: ModelState }`；失败返回现有 `error` 事件（带 `requestId`）。
- 客户端用一个共享的 `modelStates[sessionId]` store：Composer chip、ModelPicker、标题栏读同一份。
- 只有收到回执才更新；失败保留原状态并提示。
- 切模型后 pi 可能夹紧思考级别，以回执里的 `currentThinkingLevel` 为准。
- 兼容旧客户端：不带 `requestId` 时行为不变。

#### 15.3.4 思考级别推导

- 当前模型：以 `get_available_thinking_levels` 为准。
- 其他模型：从模型对象的 `thinkingLevelMap` 推导——值为 `null` 的级别隐藏；`off`–`high` 未列出时按 pi 默认可用；`xhigh`/`max` 只有映射为字符串才出现。
- `reasoning: false`：右栏显示「不支持思考」。
- 切换后重新读取当前模型的级别，校正推导结果。

#### 15.3.5 新会话默认

- 默认链：m-pi 默认（若设置）→ pi 的 `defaultProvider` / `defaultModel` / `defaultThinkingLevel`。
- 模型列表末尾的「新会话默认」提供「设为新会话默认」和「跟随 pi 默认」。见[模型选择器两级菜单](2026-12-02-m-pi-model-picker-menu-design.md)。
- 存储：m-pi 自己的配置 `~/.config/m-pi/config.json` 新增 `newSessionDefaults: { provider, modelId, thinkingLevel? }`；**不写 pi 的 `settings.json`**。
- 创建会话时，若设置了 m-pi 默认，pi 启动参数追加 `--provider <id> --model <modelId> [--thinking <level>]`。
- 默认模型不可用（被删、凭据失效）时：创建会话自动退回 pi 默认，并给一条提示，不阻止建会话。
- v1 是全局默认，不做按项目默认；以后可加。
- 设置默认只影响 m-pi 新建的会话；已有会话不变，TUI 新建的会话仍按 pi 默认。

## 16. 共享类型加宽

`src/shared/session.ts`：

```ts
export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelOption {
  provider: string;
  modelId: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  cost?: ModelCost;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ModelProviderInfo {
  id: string;
  name?: string;
  managed: boolean;
}
```

- `ModelState` 增加 `providers?: ModelProviderInfo[]`：服务端用 `models.json` 补齐供应商显示名与 `managed` 标记，外部供应商 `managed=false`、`name` 省略。
- `fetchModels()` 与 `toModelOption()` 只在字段类型合法时拷贝，缺失即省略；新增 `thinkingLevelMap` 透传。
- `normalizeModelState()` 保持「缺失/非法降级为 null/[]」的现有行为；`scripts/pi-contract.ts` 与 `tests/session-model-state.test.ts` 作为回归基线。
- `pi-contract` 增加断言：真实 pi 返回的完整 Model 对象字段能被透传（不要求全部，至少 `contextWindow`、`maxTokens`、`reasoning`、`input`、`cost`）。

## 17. 测试策略

### 17.1 单元

- 标识生成与校验；内置/扩展/重复冲突。
- 未知字段 diff（provider/model/顶层）。
- 高级 JSON：语法、作用域、冲突键。
- 序列化往返：规范化对象 → JSON → 解析 → 相同。
- 价格四项补齐规则；默认值层。
- 三层来源合并与「目录值不一致」。
- 协议适配（mock fetch）：四种协议的模型列表与测试请求（URL、头、请求体、响应解析）。
- SSRF 守卫：协议、重定向、超时、大小。
- 状态文件读写与哈希；备份命名。
- 模型目录合并：只保留可用模型；供应商显示名/`managed`；分组顺序。
- 思考级别推导：`null` 隐藏、`off`–`high` 默认、`xhigh`/`max` 仅映射、`reasoning=false`。
- 选择器搜索匹配 provider id/显示名、model id/显示名。
- 新会话默认的 config 读写与清除。

### 17.2 集成

临时 agent 目录 + 临时 state 目录 + 假 pi：

- absent / unmanaged / managed / drift / invalid 五种状态。
- 接管 dry-run 字段列表；接管后标记与指纹。
- 接管丢弃内置/扩展供应商覆盖条目，备份可还原。
- 保存成功 + 回读成功。
- 回读失败：字面量 key 自动还原；无 key 或引用型 key 保留并给警告。
- 首次创建回读失败：删除新文件，留下 `failed-save` 备份。
- 外部修改冲突 `409`。
- 状态文件丢失但文件有标记：`managed` + 指纹未知。
- 备份与还原（含还原到未接管）；还原后回读失败会回滚到 `before-restore`。
- 并发两次保存，第二次 `409`。
- `setModel` / `setThinkingLevel` 回执：成功返回 `ModelState`；失败返回 `error` 且客户端 store 不变。
- 新会话默认：创建会话带上 `--provider`/`--model`/`--thinking`；默认不可用时回退 pi 默认并给提示。

### 17.3 契约与冒烟

- `scripts/pi-contract.ts` 扩展：标记容忍、ModelOption 透传。
- 新增 `npm run smoke:pi:providers`（可选）：真实 pi + 临时 agent 目录，写一个模型 → 回读 → 清理。
- 真实 CLIProxyAPI 手工冒烟：拉取 `/v1/models`、保存、回读、点一次「测试模型」、模型选择器前缀。

### 17.4 端到端

假 pi 服务增加：

- `get_available_models` 返回带完整字段的模型。
- 假上游 `/v1/models` 与 `/v1/chat/completions`（返回固定回复）。

流程：

1. 齿轮 → 设置 → 供应商。
2. 创建配置 → 添加供应商 → 拉取模型 → 勾选 → 保存。
3. 回读成功提示。
4. 返回会话 → 点 chip → 浮层 → 选模型 → 右栏选思考 → chip 立即更新。
5. 接管未管理文件 → dry-run 列表 → 丢弃 → 保存。
6. 外部修改 → 红条 → 重载/覆盖。
7. 保存后点「测试」→ 看到固定回复和耗时。
8. 设为新会话默认 → 新建会话 → 模型是该默认。
9. `setModel` 被 pi 拒绝 → chip 不变并提示。

## 18. 实施顺序

1. `ModelOption` 加宽 + `fetchModels`/`normalizeModelState` 透传 + 契约测试回归（不动 UI）。
2. 配置 `piAgentDir`、状态/备份目录；`models-file` 解析/校验/序列化/原子写 + 单元测试。
3. 只读供应商页：`GET /api/providers`、设置外壳、列表、详情（未接管只读）。
4. 接管/备份/还原/指纹/drift + dry-run + 回读探针。
5. 编辑器：新建/更新/删除、标识校验、高级 JSON。
6. 获取模型列表：协议适配、SSRF、models.dev 缓存、三层来源徽章。
7. 测试模型：服务端直连供应商 API（固定提示、32 token 上限、30 秒超时）+ 结果展示。
8. 模型选择器数据层：共享 `modelStates[sessionId]` store、`setModel`/`setThinkingLevel` 回执、合并目录（显示名/分组/`thinkingLevelMap`）。
9. 两栏浮层：搜索、键盘、思考级别推导与切换后校正。
10. 新会话默认：m-pi 配置读写、创建会话参数、不可用回退。
11. e2e、文档回写（goals 能力版图、AGENTS 命令）、真实 pi 冒烟。

## 19. 风险与待确认（留给实现者）

- `$m-pi` 顶层键只在 pi 1.7.0 验证过；升级 pi 要复查。状态文件是权威，标记可降级为提示。
- models.dev 的字段名与结构需一次 spike 确认（缓存文件、provider/model 层级、价格单位）。
- Anthropic/Gemini/Responses 三种协议对第三方中转的兼容性未实测；先按标准实现，标「实验」。
- 卸载扩展后，CLIProxyAPI 的 `/v1` 是否完整支持 chat completions 与 reasoning，需要一次真实调用验证；扩展的 codex-responses/fast 功能会丢失。
- 测试模型是直连最小请求：成功不代表 pi 的完整请求路径（compat/思考/工具）一定成功；失败通常说明 endpoint、key 或模型名有问题。
- 回读要起一个新 pi 进程，保存会多 1–3 秒；若太慢，后续评估缓存或 `--list-models` JSON 输出（目前没有）。
- 选择器打开时会 `ensureRunning`；会话没在跑时要先起 pi，有 1–3 秒延迟，需要加载态。
- `setModel`/`setThinkingLevel` 的 `requestId` 回执是 WS 协议新增字段；不带 `requestId` 时保持旧行为。
- 新会话默认不可用时按「先带默认创建，失败再回退 pi 默认」处理，避免每次建会话都做一次探测。
- `$ENV`/`!command` 凭据：服务端只解析环境变量，不执行命令；命令型凭据拉取模型时需临时明文 key。若以后要让服务端也执行，需要单独的安全评审。
- 运行中会话的重连只对空闲会话自动执行；正在流式输出的会话不杀，只提示。
- 备份不自动清理，长期会累积；后续可加保留策略。
- 设置页目前不覆盖 `modelOverrides`（内置/扩展模型的元数据覆盖）；未来若需要，另开设计。

## 20. 明确留给实现者的决定

- 状态文件用 JSON（已定，理由：自描述、易恢复；不阻塞后续迁移）。
- 来源徽章的持久化放 state 文件、不写进 `models.json`（已定）。
- models.dev 缓存的具体解析与字段映射。
- 两栏浮层的响应式、键盘与搜索排序细节。
- 新会话默认不可用时的回退判定与提示文案。
- 备份保留策略。
- 回读探针的进程复用/超时细节。
- 测试请求的协议字段、响应取文本与超时细节。
- 设置页 hash 路由是否实现。
