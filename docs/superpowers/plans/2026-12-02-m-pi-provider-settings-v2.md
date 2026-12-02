# 供应商设置 v2 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让「获取模型列表」一次把上下文/输出/模态/档位/价格填对，把 pi 的内置供应商按 Key 加进来，并把设置页做成桌面三栏 + 手机两级页。

**Architecture:** 服务端在 `fetch.ts` 里改「问最富的一份 + 宽容解析」，新增 `normalize.ts`（id 归一化）与 `pi-catalog.ts`（读 pi 安装目录 + `models-store.json`，实现与 models.dev 相同的 `ModelCatalog` 接口），来源顺序为 供应商 > pi 目录 > models.dev > 默认。内置供应商只写 `apiKey`/`baseUrl`/`name`，身份记在状态文件的文件级 `kinds` 里。客户端把设置页拆成列表页与详情页两个视图，添加流程拆成 连接 → 模型 → 保存 三段。

**Tech Stack:** TypeScript、Fastify、React 19 + Tailwind、Vitest（`NODE_ENV=test`）、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-02-m-pi-provider-settings-v2-design.md`

## Global Constraints

- 测试命令一律带环境变量：`NODE_ENV=test npx vitest run <file>`。缺这个变量时 React 会加载 production 构建，`act` 缺失，全量红。
- 不新增运行时依赖；不引入图标库。
- 只读写 `models.json`；不碰 `auth.json`、`settings.json`、扩展配置。
- 服务端代发请求：只允许 `http:`/`https:`，允许回环与私网，不跟随重定向，10s 超时，2 MiB 上限。
- 供应商自报值优先于目录值；推断值必须能被 UI 标出来。
- 没有回读确认就不能声称保存成功。
- 内置条目写盘只允许 `apiKey`、`baseUrl`、`name`；永不写 `models`、`api`。
- 客户端断点沿用 `NARROW_BREAKPOINT = 768`（`client/src/components/AppShell.tsx`）。
- 所有新端点走现有 `auth` 与 Origin/Referer 校验。
- UI 文案中文；代码注释中文，与仓库现有风格一致。

## Review Focus

1. **上游返回 `200 {"data":[]}`**（中转忽略 `client_version`）：必须回退到普通 `/models`，不能报「供应商没有模型」。→ Task 2 的 `parseModelRows`/回退测试。
2. **带后缀的中转 id**（`deepseek-flash(high)`、`claude-opus-5[1m]`）：归一化后要能查到目录，且 `[1m]` 的窗口覆盖目录值。→ Task 1 表驱动测试 + Task 3 优先级测试。
3. **OpenAI 风格的 dashed 日期**（`gpt-4o-2024-08-06`）与四位发布号（`qwen3-coder-2507`）：不能被当成快照日期剥掉。→ Task 1。
4. **pi 目录不可用**（缺 `install/current-version`、schemaVersion 不支持）：自定义供应商照常工作，内置分组只降级、不崩，内置条目只读。→ Task 4 降级测试 + Task 7 端点测试。
5. **用户在自定义里填了内置 id**（如 `opencode`）：必须拒绝并提示「用内置方式添加」，否则会改坏 pi 的内置供应商。→ Task 6 校验测试。

---

### Task 1: id 归一化

**Files:**
- Create: `src/server/providers/normalize.ts`
- Test: `tests/providers-normalize.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const THINKING_LEVEL_TAGS: readonly ["off","minimal","low","medium","high","xhigh","max","ultra"];
  export interface NormalizedModelId {
    /** 归一化后的模型 id：小写、去厂商前缀、统一分隔、去快照日期、去档位后缀与窗口标签 */
    key: string;
    /** 从 `[1m]` / `[200k]` 这类标签读出的上下文窗口 */
    windowFromTag?: number;
    /** 从 `(high)` 这类后缀读出的档位 */
    levelFromTag?: string;
  }
  export function normalizeModelId(id: string): NormalizedModelId;
  ```

- [ ] **Step 1: Write the failing test**

`tests/providers-normalize.test.ts`，表驱动，逐条断言 `key`/`windowFromTag`/`levelFromTag`：

| 输入 | key | 其它 |
|---|---|---|
| `anthropic/claude-sonnet-5` | `claude-sonnet-5` | — |
| `DeepSeek V4.1 Flash` | `deepseek-v4-1-flash` | — |
| `glm-5.3-flash` | `glm-5-3-flash` | — |
| `deepseek-v4p1` | `deepseek-v4-1` | — |
| `claude-opus-5-5-20260801` | `claude-opus-5-5` | — |
| `glm-5-3-flash-260910` | `glm-5-3-flash` | — |
| `glm-5.3-flash@20260801` | `glm-5-3-flash` | — |
| `deepseek-flash(high)` | `deepseek-flash` | `levelFromTag: "high"` |
| `claude-opus-5[1m]` | `claude-opus-5` | `windowFromTag: 1_000_000` |
| `glm-4.6[200K]` | `glm-4-6` | `windowFromTag: 200_000` |
| `gpt-4o-2024-08-06` | `gpt-4o-2024-08-06` | — |
| `qwen3-coder-2507` | `qwen3-coder-2507` | — |
| `__proto__` / `""` | 原样小写 / `""` | 不抛错 |

断言示例：

```ts
expect(normalizeModelId("claude-opus-5[1m]")).toEqual({ key: "claude-opus-5", windowFromTag: 1_000_000 });
expect(normalizeModelId("gpt-4o-2024-08-06").key).toBe("gpt-4o-2024-08-06");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/providers-normalize.test.ts`
Expected: FAIL —— 找不到 `../src/server/providers/normalize.js`

- [ ] **Step 3: Implement `normalizeModelId`**

顺序固定：小写去空白 → 取最后一个 `/` 之后 → 折叠 `[\s_-]+` 为 `-` → 数字间的 `.`/`p` 变 `-` → 去尾部 `(level)` 并记 `levelFromTag` → 去尾部 `[size]` 并记 `windowFromTag`（`k`=1e3、`m`=1e6，支持小数）→ 去尾部 `-YYYYMMDD`/`-YYMMDD`（`yy` 限 23–39、月日合法）/`@YYYYMMDD` → trim `-`。

不去 dashed 日期（`-2024-08-06`）与四位发布号（`-2507`）：它们是不同的模型。

- [ ] **Step 4: Run test to verify it passes**

Run: `NODE_ENV=test npx vitest run tests/providers-normalize.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/normalize.ts tests/providers-normalize.test.ts
git commit -m "feat(providers): 模型 id 归一化（前缀/分隔/快照日期/档位与窗口标签）"
```

---

### Task 2: 问最富的一份 + 宽容解析

**Files:**
- Modify: `src/server/providers/fetch.ts`
- Test: `tests/providers-fetch.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ParsedModelRow {
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: Array<"text" | "image">;
    reasoning?: boolean;
    thinkingLevels?: string[];
    cost?: ModelCost;
    /** false 表示 embed/rerank/图像/视频/音频，UI 默认不勾选 */
    chat: boolean;
  }
  export function parseModelRows(data: unknown): ParsedModelRow[];
  export function buildModelsUrl(
    api: ProviderApi,
    baseUrl: string,
    key: string | null,
    options?: { clientVersion?: boolean },
  ): URL;
  ```
- 内部新增 `readModelsList(api, baseUrl, key, fetchImpl): Promise<{ rows: ParsedModelRow[]; variant: "client-version" | "plain" }>`；`fetchModelsFromProvider` 先试富清单，失败（非 2xx / 非 JSON / 形状不认识 / **0 条**）再试普通清单；两者都空则返回 `models: []` 并带 warning。

- [ ] **Step 1: Write the failing tests**

在 `tests/providers-fetch.test.ts` 追加（沿用文件里已有的 `json()` 与 `fetchImpl` 注入方式）：

1. `GET /v1/models?client_version=pi` 返回富清单（`{"models":[{"slug":"glm-5.3-flash","display_name":"GLM 5.3 Flash","context_window":272000,"max_output_tokens":16384,"input_modalities":["text","image"],"supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]}]}`）→ 解析出 `contextWindow: 272000`、`maxTokens: 16384`、`input: ["text","image"]`、`reasoning: true`、`thinkingLevels: ["low","high"]`、`name: "GLM 5.3 Flash"`。
2. 同一个 fetch stub 记录请求 URL：断言第一次带 `client_version=pi`，且 Base URL 原有查询串保留（`?api-version=2024-10-21` 仍在）。
3. 富清单回 `200 {"data":[]}` → 必须再发一次**不带** `client_version` 的请求，并用第二次的结果；完全没发起第二次时测试失败。
4. OpenRouter 风格普通清单（`pricing` 字符串 + `architecture.input_modalities` + `context_length`）→ 价格与模态都能取到。
5. 非 chat 条目（`{"id":"text-embedding-3-large","type":"embedding"}`）→ `chat: false`。
6. 两次都失败（404）→ 抛 `HttpError` 502（沿用现有行为）。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/providers-fetch.test.ts`
Expected: FAIL —— `parseModelRows` 未导出 / 请求不带 `client_version`

- [ ] **Step 3: Implement**

- `buildModelsUrl` 增加 `clientVersion` 选项：`openai-*` 与 `azure-*` 时 `url.searchParams.set("client_version", "pi")`；`google-*` 仍只加 `key`。
- `parseModelRows`：按 spec §8.2 的字段并集取值（`context_window|context_length|max_context_window|max_input_tokens|inputTokenLimit`；`max_output_tokens|max_tokens|max_completion_tokens|top_provider.max_completion_tokens|outputTokenLimit`；`input_modalities|architecture.input_modalities|modalities.input`；`reasoning|capabilities.reasoning|supports_reasoning`；`supported_reasoning_levels[].effort|reasoning_levels`；`pricing.*|cost.*`；`display_name|displayName|name`；`type|kind|output_modalities`）。`chat=false` 判据：`type`/`kind` 命中 `embedding|embeddings|rerank|image|video|audio|transcription`，或 `output_modalities` 只有非 `text` 的值。
- 富清单请求失败（含 0 条）时打一条 warning：`完整清单不可用（{原因}），已改用标准 /models`。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/providers-fetch.test.ts`
Expected: PASS（含原有用例）

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/fetch.ts tests/providers-fetch.test.ts
git commit -m "feat(providers): 拉取时先问 client_version 富清单，宽容解析各家字段"
```

---

### Task 3: 四层来源与多数票

**Files:**
- Modify: `src/shared/providers.ts`（`SourceKind`）
- Modify: `src/server/providers/fetch.ts`（`FetchModelsOptions`、`applySources`）
- Modify: `src/server/providers/catalog.ts`（多数票）
- Modify: `client/src/components/settings/SourceBadge.tsx`
- Modify: `src/server/routes/providers.ts`（`catalog` → `modelsDevCatalog`）
- Test: `tests/providers-fetch.test.ts`、`tests/providers-catalog.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type SourceKind = "provider" | "pi-catalog" | "models-dev" | "default" | "manual";
  export interface FetchModelsOptions {
    piCatalog?: ModelCatalog;
    modelsDevCatalog?: ModelCatalog;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }
  ```
- `applySources(raw, pi, dev, warnings)` 内部顺序：`provider` → `pi-catalog` → `models-dev` → `default`；`[..]` 标签的窗口在 `provider` 之后、`pi-catalog` 之前生效（标签来自供应商的 id，但值是我们自己解析的，来源记为 `provider`）。

- [ ] **Step 1: Write the failing tests**

`tests/providers-fetch.test.ts`：

1. 两份目录都注入时：供应商没报上下文 → 用 `piCatalog` 的值且 `sources.contextWindow === "pi-catalog"`；pi 目录也没有 → 用 models.dev 且来源 `"models-dev"`；都没有 → `128000` + `"default"`。
2. `piCatalog` 给 1_000_000、id 带 `[272k]`、供应商没报 → 取 272000，来源 `"provider"`。
3. 供应商报 272000、pi 目录 1_000_000 → 取 272000。

`tests/providers-catalog.test.ts`：同一 id 在三个供应商下分别 `1_000_000 / 1_000_000 / 272_000` → `values.contextWindow === 1_000_000` 且 `ambiguous === false`；`1_000_000 / 272_000` 各一票 → 字段留空、`ambiguousFields` 含 `contextWindow`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `NODE_ENV=test npx vitest run tests/providers-fetch.test.ts tests/providers-catalog.test.ts`
Expected: FAIL —— `"pi-catalog"`/`"models-dev"` 不在 `SourceKind`，`modelsDevCatalog` 选项不存在

- [ ] **Step 3: Implement**

- 共享类型改 `SourceKind`（旧值 `"catalog"` 删除；`rg '"catalog"' src client tests` 全量替换为 `"models-dev"`）。
- `catalog.ts`：`mergeEntry` 改为计数投票；`finishingLookup` 取票数最高且唯一的值，平票才进 `ambiguousFields`。
- `applySources` 按上面的顺序填值并写 `sources`；`model.source` 取 `contextWindow` 的来源，缺失时按 `provider > pi-catalog > models-dev > default` 取第一个存在的。
- 把投票逻辑抽成 `catalog.ts` 的导出：`export function voteLookup(models: CatalogModel[]): (id: string) => CatalogLookup`。Task 4 直接复用它，不另写一份。
- `SourceBadge.tsx` 文案：`provider→供应商`、`pi-catalog→pi 目录`、`models-dev→目录`、`default→默认`、`manual→手填`；`models-dev` 带「参考」后缀。
- `routes/providers.ts` 的 `fetchModels` 调用改成 `{ piCatalog, modelsDevCatalog: catalog }`。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/providers-fetch.test.ts tests/providers-catalog.test.ts tests/providers-routes.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A src/shared src/server client/src/components/settings tests
git commit -m "feat(providers): 四层数值来源与目录多数票"
```

---

### Task 4: 读 pi 内置目录

**Files:**
- Create: `src/server/providers/pi-catalog.ts`
- Modify: `src/server/config.ts`（`piInstallDir?: string`）
- Test: `tests/providers-pi-catalog.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PiCatalogModel {
    id: string; name?: string; api: string; contextWindow?: number; maxTokens?: number;
    input?: Array<"text" | "image">; reasoning?: boolean; thinkingLevels?: string[]; cost?: ModelCost;
  }
  export interface PiCatalogProvider { id: string; fromStore: boolean; models: PiCatalogModel[] }
  export type PiCatalogLoad =
    | { available: true; generatedAt?: string; storeCheckedAt?: string;
        providers: PiCatalogProvider[]; lookup(modelId: string): CatalogLookup }
    | { available: false; reason: string };
  export interface PiCatalogOptions { piAgentDir: string; piInstallDir?: string; piPath?: string }
  export function resolvePiInstallDir(options: PiCatalogOptions): string | null;
  export function loadPiCatalog(options: PiCatalogOptions): PiCatalogLoad;
  ```
- `lookup` 内部用 Task 1 的 `normalizeModelId().key` 建索引；同 key 多条目时按 api 无关取多数票，平票留空（复用 Task 3 的语义，实现上可抽一个 `voteCatalogEntries`）。
- 缓存：模块级 `Map`，键为 `installDir`，值为 `{ manifestMtimeMs, storeMtimeMs, load }`。

- [ ] **Step 1: Write the failing test**

`tests/providers-pi-catalog.test.ts` 用 `mkdtempSync` 造目录：

```
<tmp>/agent/install/current-version            → "1.7.0"
<tmp>/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-ai/dist/providers/data/.manifest.json
<tmp>/agent/install/releases/1.7.0/…/data/zai.json
<tmp>/agent/models-store.json
```

用例：
1. `resolvePiInstallDir({ piAgentDir: "<tmp>/agent" })` 返回 release 目录（走 `install/current-version`）。
2. `loadPiCatalog(...).available === true`；`providers` 含 `zai`；`glm-5.3-flash` 的 `contextWindow === 1_000_000`、`thinkingLevels` 含 `high` 且不含 `null` 值。
3. `models-store.json` 里同 id 条目把窗口改成 `200_000` → `lookup("glm-5.3-flash").values.contextWindow === 200_000`，且该 provider `fromStore === true`。
4. `lookup("glm-5.3-flash(high)")` 命中同一条（走归一化）；`lookup("GLM-5.3-Flash")` 也命中。
5. manifest `schemaVersion: 99` → `available: false` 且 `reason` 提到版本。
6. 没有 `current-version` → `available: false`，不抛错。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/providers-pi-catalog.test.ts`
Expected: FAIL —— 模块不存在

- [ ] **Step 3: Implement**

- 解析顺序按 spec §9.1：`options.piInstallDir` → `<piAgentDir>/../install`（读 `managed-install.json` 的 `entrypoint.path`，否则 `current-version`）→ `realpath(piPath)` 祖先 → `createRequire(...).resolve('@earendil-works/pi-ai/package.json')`。
- 校验 `.manifest.json` 的 `schemaVersion ∈ {6, 7}`，否则 `{ available: false, reason }`。
- provider 文件形状 `{ [api]: { "chat:<id>": Model } }`，只取 `type` 缺失或等于 `"chat"`；`api` 记原字符串（不做 `ProviderApi` 收窄）。
- `models-store.json` 形状见本机 `~/.pi/agent/models-store.json`（`{ [providerId]: { models: [...] } }`），同 provider/id 覆盖 bundled；只读。
- `config.ts` 增加可选 `piInstallDir`（字符串，允许 `~`），默认 `undefined`；非法类型抛 `ConfigError("invalid")`。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/providers-pi-catalog.test.ts tests/config.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/pi-catalog.ts src/server/config.ts tests/providers-pi-catalog.test.ts tests/config.test.ts
git commit -m "feat(providers): 读取 pi 内置目录与 models-store 叠加"
```

---

### Task 5: 内置供应商的显示名与认证形态

**Files:**
- Create: `src/server/providers/builtin-meta.ts`
- Test: `tests/providers-builtin-meta.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type BuiltinAuth = "apiKey" | "subscription";
  export interface BuiltinMeta { name: string; auth: BuiltinAuth[]; env?: string; requires?: string[]; note?: string }
  export type BuiltinForm = "configurable" | "semi-auto" | "read-only";
  export const BUILTIN_META: Readonly<Record<string, BuiltinMeta>>;
  export function builtinMeta(id: string): BuiltinMeta;
  export function builtinForm(meta: BuiltinMeta): BuiltinForm;
  ```
- 规则：`auth` 含 `apiKey` 且无 `requires` → `configurable`；含 `apiKey` 但有 `requires` → `semi-auto`；否则 `read-only`。未知 id → `{ name: id, auth: [] }` → `read-only`。

- [ ] **Step 1: Write the failing test**

```ts
expect(builtinForm(builtinMeta("opencode"))).toBe("configurable");
expect(builtinForm(builtinMeta("cloudflare-workers-ai"))).toBe("semi-auto");
expect(builtinForm(builtinMeta("github-copilot"))).toBe("read-only");
expect(builtinMeta("nope")).toEqual({ name: "nope", auth: [] });
expect(builtinMeta("opencode").env).toBe("OPENCODE_API_KEY");
```

再加一条契约测试：若 `<agentDir>/install/current-version` 与对应 `…/providers/data` 存在，则 `data/*.json` 里的每个 id 必须在 `BUILTIN_META` 里；否则 `it.skip`。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/providers-builtin-meta.test.ts`
Expected: FAIL —— 模块不存在

- [ ] **Step 3: Implement —— 表内容逐行照抄**

`auth` 的 `subscription` 只在 pi 的 provider 实现带 `oauth` 时给。`requires` 只给确实需要第二个秘密的。以下是完整的 43 行（照抄，不要改写名字）：

```
amazon-bedrock            | Amazon Bedrock            | apiKey       | —                            | requires: ["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY"]
ant-ling                  | Ant Ling                  | apiKey       | ANT_LING_API_KEY             |
anthropic                 | Anthropic                 | apiKey+sub   | ANTHROPIC_API_KEY            |
azure                     | Azure                     | apiKey       | AZURE_OPENAI_API_KEY         | requires: ["AZURE_OPENAI_ENDPOINT"]
baseten                   | Baseten                   | apiKey       | BASETEN_API_KEY              |
cerebras                  | Cerebras                  | apiKey       | CEREBRAS_API_KEY             |
cloudflare-ai-gateway     | Cloudflare AI Gateway     | apiKey       | CLOUDFLARE_API_KEY           | requires: ["CLOUDFLARE_ACCOUNT_ID"]
cloudflare-workers-ai     | Cloudflare Workers AI     | apiKey       | CLOUDFLARE_API_KEY           | requires: ["CLOUDFLARE_ACCOUNT_ID"]
deepseek                  | DeepSeek                  | apiKey       | DEEPSEEK_API_KEY             |
fireworks                 | Fireworks                 | apiKey       | FIREWORKS_API_KEY            |
github-copilot            | GitHub Copilot            | apiKey+sub   | —                            | note: "订阅登录请在 pi 里完成"
google                    | Google                    | apiKey       | GEMINI_API_KEY               |
google-vertex             | Google Vertex AI          | apiKey       | GOOGLE_CLOUD_API_KEY         | requires: ["GOOGLE_CLOUD_PROJECT"]
groq                      | Groq                      | apiKey       | GROQ_API_KEY                 |
huggingface               | Hugging Face              | apiKey       | HF_TOKEN                     |
kimi-coding               | Kimi For Coding           | apiKey+sub   | KIMI_API_KEY                 |
meta                      | Meta                      | apiKey+sub   | META_API_KEY                 |
minimax                   | MiniMax                   | apiKey       | MINIMAX_API_KEY              |
minimax-cn                | MiniMax CN                | apiKey       | MINIMAX_CN_API_KEY           |
mistral                   | Mistral                   | apiKey       | MISTRAL_API_KEY              |
moonshotai                | Moonshot AI               | apiKey       | MOONSHOT_API_KEY             |
moonshotai-cn             | Moonshot AI CN            | apiKey       | MOONSHOT_API_KEY             |
nvidia                    | NVIDIA                    | apiKey       | NVIDIA_API_KEY               |
openai                    | OpenAI                    | apiKey+sub   | OPENAI_API_KEY               |
openai-codex              | OpenAI Codex              | sub          | —                            |
opencode                  | OpenCode Zen              | apiKey       | OPENCODE_API_KEY             |
opencode-go               | OpenCode Go               | apiKey       | OPENCODE_API_KEY             |
openrouter                | OpenRouter                | apiKey+sub   | OPENROUTER_API_KEY           |
qwen-token-plan           | Qwen Token Plan Team      | apiKey       | —                            | requires: ["QWEN_TOKEN_PLAN_WORKSPACE"]
qwen-token-plan-cn        | Qwen Token Plan Team CN   | apiKey       | —                            | requires: ["QWEN_TOKEN_PLAN_WORKSPACE"]
qwen-token-plan-individual| Qwen Token Plan Individual| apiKey       | —                            | requires: ["QWEN_TOKEN_PLAN_WORKSPACE"]
qwen-token-plan-individual-cn | Qwen Token Plan Individual CN | apiKey | —                          | requires: ["QWEN_TOKEN_PLAN_WORKSPACE"]
radius                    | Radius                    | apiKey+sub   | RADIUS_API_KEY               |
together                  | Together                  | apiKey       | TOGETHER_API_KEY             |
typesafe                  | TypeSafe                  | apiKey       | TYPESAFE_API_KEY             |
vercel-ai-gateway         | Vercel AI Gateway         | apiKey       | AI_GATEWAY_API_KEY           |
xai                       | xAI                       | apiKey+sub   | XAI_API_KEY                  |
xiaomi                    | Xiaomi                    | apiKey       | XIAOMI_API_KEY               |
xiaomi-token-plan-ams     | Xiaomi Token Plan AMS     | apiKey       | XIAOMI_TOKEN_PLAN_AMS_API_KEY|
xiaomi-token-plan-cn      | Xiaomi Token Plan CN      | apiKey       | XIAOMI_TOKEN_PLAN_CN_API_KEY |
xiaomi-token-plan-sgp     | Xiaomi Token Plan SGP     | apiKey       | XIAOMI_TOKEN_PLAN_SGP_API_KEY|
zai                       | Z.AI                      | apiKey       | ZAI_API_KEY                  |
zai-coding-cn             | Z.AI Coding CN            | apiKey       | ZAI_CODING_CN_API_KEY        |
```

- [ ] **Step 4: Run test to verify it passes**

Run: `NODE_ENV=test npx vitest run tests/providers-builtin-meta.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/builtin-meta.ts tests/providers-builtin-meta.test.ts
git commit -m "feat(providers): 内置供应商显示名与三种认证形态"
```

---

### Task 6: 内置/自定义的身份与写盘边界

**Files:**
- Modify: `src/shared/providers.ts`（`ProviderKind`、`ProviderConfig.kind`）
- Modify: `src/server/providers/state.ts`（文件级 `kinds`）
- Modify: `src/server/providers/service.ts`
- Modify: `src/server/providers/schema.ts`
- Test: `tests/providers-service.test.ts`、`tests/providers-schema.test.ts`、`tests/providers-state.test.ts`（无则新建）

**Interfaces:**
- Consumes: Task 4 `PiCatalogLoad`、Task 5 `builtinMeta`/`builtinForm`。
- Produces:
  ```ts
  export type ProviderKind = "builtin" | "custom";
  // ProviderConfig 增加必填字段 kind: ProviderKind
  export interface ProviderServiceOptions {
    config: Pick<Config, "piAgentDir" | "dbPath" | "piInstallDir">;
    manager: ProviderSessionManager;
    probe: ProviderProbe;
    /** 惰性读取的内置目录；缺省视为不可用 */
    builtinCatalog?: () => PiCatalogLoad;
    now?: () => Date;
    testModel?: TestProviderModelFn;
  }
  // state.ts
  export function getProviderKinds(state: ProviderStateFile): Record<string, ProviderKind>;
  export function setProviderKind(state: ProviderStateFile, id: string, kind: ProviderKind): void;
  ```
- 行为：`getOverview()` 给每个 provider 打 `kind`（`kinds` → 目录里有该 id → 否则 `custom`）；内置条目的 `api`/`baseUrl`/`name` 缺失时用目录里该 provider 第一个 chat api 的 `api`/`baseUrl` 与 `builtinMeta(id).name` 补；内置条目 `models: []`。
- 写盘：`kind: "builtin"` 的条目只序列化 `apiKey`/`baseUrl`/`name`，并把原文件条目里的其它键原样保留（pass-through）。
- 校验：`kind: "custom"` 时 id 撞 `BUILTIN_META` 里的任何 id → `ValidationIssue{ level: "error", path: "id", message: "该标识属于 pi 内置供应商，请用「添加内置供应商」" }`；`kind: "builtin"` 时 id 必须在目录里（目录不可用 → error），且不允许携带 `models`/`api`/`advanced`（`create` 时拒绝；`update` 时保留原值）。

- [ ] **Step 1: Write the failing tests**

`tests/providers-state.test.ts`（新建）：
1. 状态文件没有 `kinds` → `getProviderKinds` 返回空对象，不抛错。
2. 写入 `builtin` 后重读仍在；`kinds` 与 `files[].sources` 互不影响。
3. 文件里出现 `__proto__` 键 → 忽略。

`tests/providers-service.test.ts`（追加）：
4. `builtinCatalog` 提供 `opencode` 时，`create({ id:"opencode", kind:"builtin", apiKey:"$K" }, rev)` 写出的文件里该条目**只有** `apiKey`（`expect(Object.keys(entry))` 长度为 1），且 `getOverview().providers` 里它 `kind === "builtin"`、`models` 为空、`api`/`baseUrl` 来自目录。
5. 手工在文件里预置 `{ opencode: { apiKey: "old", models: [{ id: "m1" }] } }`，`update` 只改 `apiKey` → 写回文件仍带 `models`。
6. 状态文件里 `kinds.opencode = "builtin"`，再把文件改成外部手写、制造 drift → `getOverview` 仍判 `builtin`（不因哈希失效回落成 custom）。
7. `builtinCatalog` 返回 `{ available: false }` → 内置条目只读：`update` 抛 `HttpError` 409（`code: "builtin-catalog-unavailable"`），`create` 同。

`tests/providers-schema.test.ts`（追加）：
8. 自定义 id `opencode` → `validateProviderConfig` 返回 error，`message` 含「内置」。

- [ ] **Step 2: Run tests to verify they fail**

Run: `NODE_ENV=test npx vitest run tests/providers-state.test.ts tests/providers-service.test.ts tests/providers-schema.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement**

- `ProviderStateFile` 加 `kinds: Record<string, ProviderKind>`（读时缺省 `{}`，写时保留未知字段的既有行为不变）。
- `normalizeModelsFile` 给每个 provider 填 `kind`（默认 `custom`）；`serializeModelsFile` 按 `kind` 决定是否写 `models`/`api`。
- `service` 里所有「写文件」的路径统一走一个 `assembleProvidersForWrite()`，在其中做 pass-through 与 `kinds` 回填；写盘成功后 `setProviderKind` 并落盘状态文件。
- `remove()` 对内置条目同样先备份再删覆盖条目，并从 `kinds` 里删掉该 id。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/providers-state.test.ts tests/providers-service.test.ts tests/providers-schema.test.ts tests/providers-file.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/shared/providers.ts src/server/providers tests
git commit -m "feat(providers): 内置/自定义身份、kinds 持久化与内置条目写盘边界"
```

---

### Task 7: 目录端点与降级

**Files:**
- Modify: `src/server/providers/service.ts`（`getBuiltinCatalog()`、`getBuiltinDetail(id)`）
- Modify: `src/server/routes/providers.ts`
- Modify: `src/server/app.ts`（装配 `builtinCatalog`）
- Modify: `src/shared/providers.ts`（`BuiltinCatalogState`、`BuiltinCatalogSummary`、`BuiltinCatalogDetail`、`ProvidersResponse.builtinCatalog`）
- Test: `tests/providers-routes.test.ts`

**Interfaces:**
- Produces（与 spec §13.2 一致）：
  ```ts
  export interface BuiltinCatalogSummary {
    id: string; name: string; auth: Array<"apiKey" | "subscription">;
    env?: string; requires?: string[]; configured: boolean; available: boolean;
    modelCount: number; fromStore?: boolean;
  }
  export interface BuiltinCatalogDetail {
    id: string;
    models: Array<{ id: string; name?: string; api: string; contextWindow?: number;
                    maxTokens?: number; input?: Array<"text" | "image">;
                    reasoning?: boolean; thinkingLevels?: string[]; cost?: ModelCost }>;
  }
  export type BuiltinCatalogState =
    | { available: true; generatedAt?: string; storeCheckedAt?: string; providers: BuiltinCatalogSummary[] }
    | { available: false; reason: string };
  ```
- 端点：`GET /api/providers` 带摘要；`GET /api/providers/builtin` 返回摘要全量（同摘要，供单独刷新）；`GET /api/providers/builtin/:id` 返回 `BuiltinCatalogDetail`，未知 id → 404 `builtin-unknown-provider`。

- [ ] **Step 1: Write the failing tests**

`tests/providers-routes.test.ts` 追加（沿用现有 `makeTestContext`/`login`）：
1. `GET /api/providers` 的 `builtinCatalog` 不含 `models` 数组（`JSON.stringify` 里没有 `"models":[{`）。
2. `GET /api/providers/builtin` 有 `opencode`，`configured` 与 `available` 分别来自文件与探针。
3. `GET /api/providers/builtin/opencode` 返回模型清单，至少一条带 `contextWindow`。
4. `GET /api/providers/builtin/nope` → 404 且 `error.code === "builtin-unknown-provider"`。
5. 目录不可用（注入 `builtinCatalog: () => ({ available: false, reason: "no-install" })`）→ `builtinCatalog.available === false` 且 `reason` 原样透出，`/builtin/nope` 仍 404 而不是 500。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/providers-routes.test.ts`
Expected: FAIL —— 端点不存在

- [ ] **Step 3: Implement**

- `service.getBuiltinCatalog()`：读 `builtinCatalog()`，对每个 provider 组一条摘要（`configured` = 文件里有该 id；`available` = 探针集合里出现过 `id/`）。
- `service.getBuiltinDetail(id)`：找不到 → `null`（路由转 404）。
- `app.ts` 装配：`builtinCatalog: () => loadPiCatalog({ piAgentDir: config.piAgentDir, piInstallDir: config.piInstallDir, piPath: config.piPath })`；`routes/providers.ts` 里 `GET /api/providers/builtin*` 注册在 `:id` 之前。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/providers-routes.test.ts tests/app-auth.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server src/shared/providers.ts tests/providers-routes.test.ts
git commit -m "feat(providers): 内置目录摘要与详情端点"
```

---

### Task 8: 设置页两级视图与移动端

**Files:**
- Modify: `client/src/components/settings/SettingsShell.tsx`
- Modify: `client/src/components/settings/ProviderSettings.tsx`
- Modify: `client/src/components/settings/ProviderList.tsx`
- Modify: `client/src/components/settings/ProviderForm.tsx`（标签网格响应式）
- Test: `tests/client/settings-mobile.test.tsx`（新建）

**Interfaces:**
- `SettingsShell` 不再固定 `w-44` 侧栏在窄屏：`narrow = window.innerWidth < 768`（沿用 `AppShell` 的判定方式，加 `resize` 监听）。
- `ProviderSettings` 内部视图：`view: { kind: "list" } | { kind: "provider"; key: string } | { kind: "create" }`；窄屏时列表与详情互斥渲染，桌面时并排。
- 详情页在窄屏有固定底部操作条（`保存`/`取消`，内置为 `保存`/`移除配置`）。

- [ ] **Step 1: Write the failing tests**

`tests/client/settings-mobile.test.tsx`：
1. 注入 `window.innerWidth = 390` 并触发 `resize`：只渲染列表（`data-testid="provider-list"`），不渲染表单。
2. 点击一个供应商行 → 列表消失、出现 `data-testid="provider-detail"`，且有「← 返回」按钮。
3. 「← 返回」→ 回到列表。
4. 桌面（1280）：列表与详情同时存在。
5. 窄屏详情页的保存按钮所在的 `data-testid="provider-actions"` 带 `sticky`/`fixed` 类（断言 className 含 `sticky` 或 `fixed`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/client/settings-mobile.test.tsx`
Expected: FAIL —— 没有 `provider-detail`/`provider-actions` 测试标记

- [ ] **Step 3: Implement**

- `SettingsShell` 用 `data-testid="settings-shell"`；窄屏隐藏竖 Tab，标题行左边放「← 返回会话」。
- `ProviderSettings` 引入 `narrow` 与 `view` 状态；桌面沿用三栏（`w-64` 列表 + 详情）；窄屏整页切换。
- 给列表、详情、操作条加 `data-testid`，便于测试与后续 e2e。
- `ProviderForm` 的 `grid-cols-[8rem_minmax(0,1fr)]` 改成 `grid-cols-1 sm:grid-cols-[8rem_minmax(0,1fr)]`；模型行价格区窄屏 2×2。
- 壳高：`SettingsShell` 根节点用 `h-[100dvh]`（不引入 `visualViewport` 逻辑，留给移动端固定壳设计统一实现）。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/client/settings-mobile.test.tsx tests/client/layout.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add client/src/components/settings tests/client/settings-mobile.test.tsx
git commit -m "feat(settings): 桌面三栏/手机两级页与响应式表单"
```

---

### Task 9: 三段式新建供应商

**Files:**
- Create: `client/src/components/settings/AddProviderFlow.tsx`
- Create: `client/src/components/settings/ModelCandidates.tsx`
- Modify: `client/src/components/settings/ProviderForm.tsx`（提供 `useProviderDraft` 或保留表单字段组件供复用）
- Modify: `client/src/components/settings/ProviderSettings.tsx`（`view.kind === "create"` 渲染新流程）
- Test: `tests/client/settings-add-flow.test.tsx`（新建）

**Interfaces:**
- `AddProviderFlow` props：
  ```ts
  export interface AddProviderFlowProps {
    reservedIds: ReadonlySet<string>;
    existingIds: ReadonlySet<string>;
    onSave(provider: ProviderConfig, sources: ProviderSources): Promise<SaveResult | void>;
    onCancel(): void;
    /** 测试注入 */
    parseConnection?(text: string): { baseUrl?: string; apiKey?: string; api?: ProviderApi };
    fetchModels?(request: FetchModelsRequest): Promise<{ models: FetchedModel[]; warnings: string[] }>;
  }
  ```
- 连接段：一个多行输入框（贴 curl / `URL` + `KEY` 两行 / 纯 URL）+ 协议分段控件 + Base URL + API Key；「检测并获取模型」按钮。
- 模型段：候选列表（`ModelCandidates`），默认勾选 `chat !== false` 的条目；每行收起显示 `id · 上下文 · text/image · 档位`，展开复用 `ModelRow`。
- 保存段：名称/标识自动推导（`slugifyProviderName(hostname)`），可改，撞 `reservedIds`/`existingIds` 变红。

- [ ] **Step 1: Write the failing tests**

`tests/client/settings-add-flow.test.tsx`：
1. 粘贴 `https://relay.example.com/v1\nsk-abc` → Base URL 与 Key 被填入（断言两个 input 的 value）。
2. 点「检测并获取模型」→ `fetchModels` 收到 `{ api: "openai-completions", baseUrl: "https://relay.example.com/v1", apiKey: "sk-abc" }`。
3. 候选里 `embedding` 条目默认不勾选、chat 条目默认勾选。
4. 保存 → `onSave` 收到 `id: "relay-example-com"`（无手改时）且 `models` 只含勾选项。
5. 标识手改成 `openai` → 保存按钮 disabled 且有红色提示。
6. 粘贴整条 curl（`curl https://x/v1/chat/completions -H 'Authorization: Bearer sk-1'`）→ URL 去掉 `/chat/completions`，Key 为 `sk-1`。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/client/settings-add-flow.test.tsx`
Expected: FAIL —— 组件不存在

- [ ] **Step 3: Implement**

- `parseConnection` 作为纯函数导出（便于单测）：优先 curl（抓 `Authorization: Bearer` / `x-api-key` / URL 里的 `/v1`），否则按「URL 行 + 其它非空行当 key」解析；`chat/completions`、`/messages`、`/responses` 从 URL 尾部去掉以还原 Base URL。
- 协议默认 `openai-completions`；URL 以 `/messages` 结尾或含 `anthropic` → `anthropic-messages`；含 `/v1beta` → `google-generative-ai`（spec §10.3 第 1 条）。
- 复用现有 `ProviderForm` 的字段组件（把 `ModelRow` 直接用在展开态）；不再保留旧的「先填名称再获取」顺序。
- 保存时构造 `ProviderConfig` 必须带 `kind: "custom"`（Task 6 引入的必填字段）。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/client/settings-add-flow.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add client/src/components/settings tests/client/settings-add-flow.test.tsx
git commit -m "feat(settings): 三段式新建供应商（连接/模型/保存）"
```

---

### Task 10: 内置供应商分组与详情

**Files:**
- Create: `client/src/components/settings/BuiltinProviders.tsx`
- Modify: `client/src/components/settings/ProviderList.tsx`
- Modify: `client/src/components/settings/ProviderSettings.tsx`
- Modify: `client/src/lib/api.ts`（`fetchBuiltinCatalog`、`fetchBuiltinDetail`）
- Test: `tests/client/settings-builtin.test.tsx`（新建）

**Interfaces:**
- `lib/api.ts`：
  ```ts
  export function fetchBuiltinCatalog(): Promise<BuiltinCatalogState>;
  export function fetchBuiltinDetail(id: string): Promise<BuiltinCatalogDetail>;
  ```
- `BuiltinProviders` props：`{ catalog: BuiltinCatalogState; configuredIds: ReadonlySet<string>; onAdd(id: string): void; onOpen(id: string): void }`。
- 详情：`configurable` → Key 输入框 + 保存（`PUT /api/providers/:id`，body 只含 `apiKey`/`baseUrl`/`name`，带 `revision`）；`semi-auto` 同 Key 但显示 `requires` 提示；`read-only` 只显示 `pi auth login <id>`。

- [ ] **Step 1: Write the failing tests**

`tests/client/settings-builtin.test.tsx`：
1. 折叠分组标题显示「内置供应商（1/2）」（`configuredIds` 有 1 个）。
2. 展开后搜索「OpenCode」→ 出现 `OpenCode Zen`；点击 → 详情只出现 Key 输入框（`aria-label="API Key"`），没有「添加模型」按钮。
3. 目录不可用（`{ available: false, reason: "no-install" }`）→ 显示原因文案，`configuredIds` 里的行仍可见且禁止编辑（按钮 `disabled`）。
4. `semi-auto`（Cloudflare）→ 显示 `CLOUDFLARE_ACCOUNT_ID` 提示。
5. `read-only`（GitHub Copilot）→ 出现 `pi auth login github-copilot` 文案，没有 Key 输入框。
6. 保存内置 Key → `updateProvider` 被调用，body 的 `provider` 只有 `apiKey`（`Object.keys` 长度 1，除 `id`/`kind`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/client/settings-builtin.test.tsx`
Expected: FAIL

- [ ] **Step 3: Implement**

- `ProviderList` 加内置分组（默认折叠、带计数与搜索框）。
- `ProviderSettings` 在 `view` 里加 `{ kind: "builtin"; id: string }`，窄屏整页、桌面右栏。
- 内置详情的模型列表按需 `fetchBuiltinDetail`，带 loading/错误态；模型行只读，显示上下文/模态/档位。
- 内置条目含未建模字段时（`provider.advanced` 非空）加一行「此条目含 m-pi 不管理的字段」，并给只读 JSON 折叠视图。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npx vitest run tests/client/settings-builtin.test.tsx tests/client/settings-mobile.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add client/src/components/settings client/src/lib/api.ts tests/client/settings-builtin.test.tsx
git commit -m "feat(settings): 内置供应商分组、搜索与三种认证形态详情"
```

---

### Task 11: 齿轮图标

**Files:**
- Modify: `client/src/components/Sidebar.tsx`
- Test: `tests/client/layout.test.tsx`

**Interfaces:** 无新导出；按钮保留 `aria-label="设置"`、`title="设置"`。

- [ ] **Step 1: Write the failing test**

`tests/client/layout.test.tsx` 追加：渲染后 `screen.getByRole("button", { name: "设置" }).querySelector("svg")` 非空，且 `svg.getAttribute("data-icon") === "settings"`，按钮 `textContent` 不含 `⚙`。

- [ ] **Step 2: Run test to verify it fails**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx`
Expected: FAIL —— 按钮里是 `⚙`

- [ ] **Step 3: Implement**

内联 SVG 齿轮：`viewBox="0 0 16 16"`、`fill="none"`、`stroke="currentColor"`、`strokeWidth="1.5"`、`className="size-4"`、`aria-hidden="true"`、`data-icon="settings"`，与 `Composer.tsx` 的图标风格一致。

- [ ] **Step 4: Run test to verify it passes**

Run: `NODE_ENV=test npx vitest run tests/client/layout.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add client/src/components/Sidebar.tsx tests/client/layout.test.tsx
git commit -m "fix(ui): 设置入口改用内联 SVG 齿轮"
```

---

### Task 12: 端到端

**Files:**
- Modify: `e2e/server.ts`（富清单上游 + 内置目录夹具）
- Modify: `e2e/providers.spec.ts`
- Test: 同上

**Interfaces:** 上游 `GET /v1/models` 在带 `client_version=pi` 时回 `{"models":[…]}` 富条目，不带时回 `{"data":[{"id":"e2e-model"}]}`；e2e agent 目录下按 Task 4 的形状造 `install/current-version` 与最小 `providers/data`（含 `opencode.json`）+ `models-store.json`。

- [ ] **Step 1: Write the failing tests**

`e2e/providers.spec.ts` 追加：
1. 添加自定义供应商（贴 URL+Key → 检测 → 保存）→ 详情里 `contextWindow` 值是上游报的值，且来源徽章文案为「供应商」。
2. 同一上游改成不带 `client_version` 也返回 `{"data":[{"id":"e2e-model"}]}` → 模型仍出现，徽章为「默认」或「pi 目录」。
3. 内置 `opencode`：展开分组 → 搜到 → 填 Key → 保存 → 读 e2e 的 `models.json`（`readFileSync`）断言该条目只有 `apiKey`。
4. 390×844 视口：进设置 → 看到列表 → 点行 → 保存按钮可点且 `document.documentElement.scrollWidth === clientWidth`（无横向滚动）。
5. 目录缺失（删掉夹具的 `current-version` 后重启 e2e 服务→单独一个 `test.describe`）：内置分组显示不可用文案，自定义流程仍通过。

- [ ] **Step 2: Run tests to verify they fail**

Run: `NODE_ENV=test npm run test:e2e -- --grep "内置|富清单|390"`
Expected: FAIL

- [ ] **Step 3: Implement 夹具与用例**

同上 Files；`e2e/server.ts` 的上游按 query 分支返回两种形状，并在 `PI_AGENT_DIR` 初始化时写内置目录夹具。

- [ ] **Step 4: Run tests**

Run: `NODE_ENV=test npm run test:e2e`
Expected: PASS（含原有 providers/chat 用例）

- [ ] **Step 5: Commit**

```bash
git add e2e
git commit -m "test(e2e): 富清单填值、内置供应商与 390px 设置页"
```

---

## 收尾

- 全部任务后跑一次全量：`NODE_ENV=test npx vitest run` 与 `NODE_ENV=test npm run test:e2e`。
- 真机验收（spec §15.4）由用户在手机上做：CLIProxyAPI 一条供应商全部填好、`opencode` 加 Key 后新会话可见、手机完整走一遍添加流程。
