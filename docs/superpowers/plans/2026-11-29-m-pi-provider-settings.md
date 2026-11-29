# m-pi 供应商设置与模型选择器实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 m-pi 里实现「设置 → 供应商」页和新的模型选择器：安全接管并编辑 `~/.pi/agent/models.json`，拉取/测试模型，按 pi 运行时可用性展示模型，并支持 m-pi 自己的新会话默认模型。

**Architecture:** 服务端新增 `src/server/providers/` 子系统，负责 `models.json` 的解析、校验、原子写、备份、指纹、接管状态机、回读确认，以及供应商 `/models` 拉取与最小测试请求。前端新增整页设置视图；模型选择器改为锚定两栏浮层，消费「pi RPC 可用模型 + models.json 显示名/分组」的合并视图。所有写操作先备份，保存后回读确认，失败自动还原。

**Tech Stack:** Node ≥ 22.19 + TypeScript、Fastify + `@fastify/websocket`、better-sqlite3、React 19 + Vite + Tailwind + Zustand、Vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-11-29-m-pi-provider-settings-design.md`

## Global Constraints

- pi ≥ 1.6；Node ≥ 22.19；服务端 TypeScript strict。
- **只写 `models.json`**；不写 `auth.json`、`settings.json`、扩展配置文件。
- 所有新 API 走现有 `auth` 保护；`POST`/`PUT`/`DELETE` 沿用现有 Origin/Referer 校验。
- 每次写 `models.json` 前先备份；写后必须回读确认，失败自动还原；不能让界面在未确认时显示成功。
- 供应商标识正则 `^[a-z0-9][a-z0-9._-]*$`；内置/扩展 provider id 视为占用。
- 不做内置供应商预设；不做思考档位合并。
- 数值来源优先级：供应商 `/models` > models.dev 目录 > pi 默认（128000 / 16384）；UI 必须标来源。
- 模型身份始终是 `(provider, modelId)`，显示 `provider/modelId`。
- 现有 `scripts/pi-contract.ts`、`tests/session-model-state.test.ts` 的降级行为不能回归。
- 文档与界面文案用中文；spec/plan 文件名以日期开头。

## Review Focus

最容易被忽略、但一旦出错就会伤到用户的五类输入/状态，必须由对应任务的测试钉住：

1. `models.json` 不是合法 JSON、顶层不是对象、或 `providers` 不是对象：拒绝接管/保存，只读显示错误，绝不覆盖。→ Task 5。
2. `$ENV` 未解析或 `!command` 凭据：保存应成功并给「凭据未解析」警告，不自动还原；拉取模型对 `!command` 要求临时明文 key。→ Task 6、Task 11。
3. 保存窗口内文件被外部修改：写前二次哈希，发现变化返回 `409 drift`，不能丢更新。→ Task 6。
4. pi 拒绝 `set_model` 或回执超时：chip 保持原模型，显示错误，不能乐观更新。→ Task 13、Task 14。
5. 新会话默认模型已被删除/凭据失效：仍然建会话，退回 pi 默认并给提示。→ Task 15。

---

## File Structure

新增服务端：

```
src/shared/providers.ts                 供应商共享类型与 API 响应类型
src/server/providers/paths.ts            models.json / state / backups / cache 路径
src/server/providers/schema.ts           规范化、校验、未知字段 diff、序列化
src/server/providers/models-file.ts      读文件、原子写、哈希、备份、还原
src/server/providers/state.ts            指纹与来源 state 文件
src/server/providers/service.ts          接管状态机、CRUD、drift、回读、互斥
src/server/providers/probe.ts            短生命周期 pi RPC 回读
src/server/providers/fetch.ts            协议适配、SSRF、凭据解析、拉取与测试
src/server/providers/catalog.ts          models.dev 缓存与查询
src/server/routes/providers.ts           供应商 HTTP 端点
```

新增前端：

```
client/src/components/settings/SettingsShell.tsx
client/src/components/settings/ProviderSettings.tsx
client/src/components/settings/ProviderList.tsx
client/src/components/settings/ProviderDetail.tsx
client/src/components/settings/ProviderForm.tsx
client/src/components/settings/ModelRow.tsx
client/src/components/settings/AdvancedJson.tsx
client/src/components/settings/SourceBadge.tsx
client/src/components/settings/TakeoverDialog.tsx
client/src/components/settings/BackupList.tsx
client/src/components/model-picker/ModelList.tsx
client/src/components/model-picker/ThinkingLevelList.tsx
```

修改：

```
src/shared/session.ts                   ModelOption / ModelState 加宽
src/shared/ws.ts                        setModel/setThinkingLevel 加 requestId，新增 modelState 事件
src/server/config.ts                    piAgentDir、newSessionDefaults
src/server/rpc/process.ts               注入 PI_CODING_AGENT_DIR
src/server/sessions/commands.ts         fetchModels 透传完整字段
src/server/sessions/manager.ts          toModelOption/normalizeModelState、create 接受默认模型
src/server/ws/hub.ts                    setModel/setThinkingLevel 回执
src/server/routes/sessions.ts           model-state 补 providers 显示信息
src/server/app.ts                       注册 provider 路由与默认 service
client/src/App.tsx / AppShell.tsx       设置视图切换
client/src/components/Sidebar.tsx       底部齿轮
client/src/components/ModelPicker.tsx   重写为两栏浮层
client/src/components/Composer.tsx      chip 读共享 modelStates
client/src/store/session.ts             modelStates + 请求/回执
client/src/lib/api.ts                   供应商与默认模型 API
```

---

### Task 1: 模型元数据透传

**Files:**
- Modify: `src/shared/session.ts`
- Create: `src/shared/model.ts`
- Modify: `src/server/sessions/commands.ts:134-156`
- Modify: `src/server/sessions/manager.ts:145-181`
- Modify: `scripts/pi-contract.ts`
- Test: `tests/session-commands.test.ts`, `tests/session-model-state.test.ts`

**Interfaces:**
- Consumes: `get_available_models` 的真实 Model 对象。
- Produces: `src/shared/model.ts` 导出 `normalizeModelFields(raw: unknown): Partial<ModelOption>`，`commands.ts` 的 `fetchModels` 和 `manager.ts` 的 `toModelOption` 都用它，避免两套字段判断。
- Produces: `ModelOption` 新增可选字段 `contextWindow`、`maxTokens`、`input`、`reasoning`、`cost`、`thinkingLevelMap`；`fetchModels(client): Promise<ModelOption[]>` 透传这些字段。

- [ ] **Step 1: 写失败测试**

在 `tests/session-commands.test.ts` 加：

```ts
it("fetchModels 保留完整 Model 字段", async () => {
  const client = fakeClient({
    get_available_models: {
      models: [{
        provider: "relay", id: "m1", name: "M1",
        contextWindow: 500000, maxTokens: 16384, reasoning: true,
        input: ["text", "image"],
        cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        thinkingLevelMap: { off: null, low: "low", high: "high" },
      }],
    },
  });
  await expect(fetchModels(client)).resolves.toEqual([{
    provider: "relay", modelId: "m1", label: "M1",
    contextWindow: 500000, maxTokens: 16384, reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    thinkingLevelMap: { off: null, low: "low", high: "high" },
  }]);
});
```

沿用该文件已有的 `fakeClient` 构造方式。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/session-commands.test.ts`
Expected: FAIL，实际对象只有 `provider/modelId/label`。

- [ ] **Step 3: 实现透传**

在 `src/shared/session.ts` 的 `ModelOption` 加：

```ts
contextWindow?: number;
maxTokens?: number;
input?: Array<"text" | "image">;
reasoning?: boolean;
cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
thinkingLevelMap?: Record<string, string | null>;
```

在 `src/shared/model.ts` 实现并导出 `normalizeModelFields(raw)`，内部用局部 helper 只在类型合法时拷贝：

```ts
function positiveNumber(value: unknown): number | undefined
function inputList(value: unknown): Array<"text" | "image"> | undefined
function costObject(value: unknown): ModelOption["cost"] | undefined
function thinkingMap(value: unknown): Record<string, string | null> | undefined
```

`fetchModels` 用它构造 `{ provider, modelId, label, ...normalizeModelFields(model) }`；`manager.ts` 的 `toModelOption` 也调用同一个函数。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/session-commands.test.ts tests/session-model-state.test.ts`
Expected: PASS。

- [ ] **Step 5: 补降级测试**

在 `tests/session-model-state.test.ts` 加：`contextWindow: "bad"`、`input: ["audio"]`、`cost` 缺字段、`thinkingLevelMap` 含非字符串值时，字段被丢弃而不是抛错。

Run: `npx vitest run tests/session-model-state.test.ts`
Expected: PASS。

- [ ] **Step 6: 契约探测**

在 `scripts/pi-contract.ts` 的 `ProbeReport` 加 `modelFields: string[]`，把 `modelState.models[0]` 实际存在的字段列入；运行：

Run: `npx tsx scripts/pi-contract.ts`
Expected: 退出码 0，报告里能看到 `contextWindow`、`maxTokens`、`reasoning`、`input`、`cost`（真实 pi 1.7 有这些字段）。

- [ ] **Step 7: 提交**

```bash
git add src/shared/session.ts src/server/sessions/commands.ts src/server/sessions/manager.ts scripts/pi-contract.ts tests/session-commands.test.ts tests/session-model-state.test.ts
git commit -m "feat: pass full model metadata through session state"
```

---

### Task 2: 配置与 pi 环境

**Files:**
- Modify: `src/server/config.ts`
- Modify: `src/server/rpc/process.ts`
- Modify: `src/server/sessions/manager.ts:503-520`
- Modify: `tests/helpers/app.ts`
- Test: `tests/config.test.ts`, `tests/rpc-process.test.ts`

**Interfaces:**
- Produces: `ConfigFile.piAgentDir: string`；`NewSessionDefaults { provider: string; modelId: string; thinkingLevel?: string }`；`ConfigFile.newSessionDefaults?: NewSessionDefaults | null`。
- Produces: `SpawnPiOptions.agentDir?: string`；`spawnPi` 把它注入子进程环境 `PI_CODING_AGENT_DIR`。
- Consumes: 所有 `spawnPi` 调用方通过 manager 的 `config.piAgentDir` 传入。

- [ ] **Step 1: 写配置测试**

在 `tests/config.test.ts` 加：

```ts
it("piAgentDir 默认 ~/.pi/agent，可显式覆盖", () => {
  const defaults = defaultConfig({ HOME: "/home/u" } as NodeJS.ProcessEnv);
  expect(defaults.piAgentDir).toBe("/home/u/.pi/agent");
  writeFileSync(path, JSON.stringify({ dbPath, logDir, piAgentDir: "~/custom-agent" }));
  expect(loadConfig(path, { env: { HOME: "/home/u" } as NodeJS.ProcessEnv }).piAgentDir)
    .toBe("/home/u/custom-agent");
});

it("newSessionDefaults 只接受 provider/modelId/可选 thinkingLevel", () => {
  writeFileSync(path, JSON.stringify({ dbPath, logDir, newSessionDefaults: { provider: "relay", modelId: "m1" } }));
  expect(loadConfig(path).newSessionDefaults).toEqual({ provider: "relay", modelId: "m1" });
  writeFileSync(path, JSON.stringify({ dbPath, logDir, newSessionDefaults: { provider: 1 } }));
  expect(() => loadConfig(path)).toThrow(/newSessionDefaults/);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/config.test.ts`
Expected: FAIL，`piAgentDir` 不存在。

- [ ] **Step 3: 实现配置**

在 `config.ts`：
- `ConfigFile` 加 `piAgentDir: string`、`newSessionDefaults?: NewSessionDefaults | null`。
- `baseConfig()` 的 `piAgentDir` 先放占位；在 `defaultConfig(env)` 里解析为 `env.PI_CODING_AGENT_DIR ?? join(homeDir(env), ".pi", "agent")`。
- `loadConfig` 读取并 `expandHome`，要求绝对路径。
- `validateNewSessionDefaults(raw, path)`：缺省返回 `undefined`；对象里 `provider`、`modelId` 必须是非空字符串，`thinkingLevel` 可选非空字符串；其他字段忽略。
- `saveConfig` 已用 spread 保留未知字段，不需要改。

- [ ] **Step 4: 写 spawn 环境测试**

在 `tests/rpc-process.test.ts` 加：

```ts
it("agentDir 注入 PI_CODING_AGENT_DIR，且不覆盖显式 env", () => {
  expect(piEnv({ FOO: "1" } as NodeJS.ProcessEnv, "/tmp/agent"))
    .toEqual({ FOO: "1", PI_CODING_AGENT_DIR: "/tmp/agent" });
  expect(piEnv({ PI_CODING_AGENT_DIR: "/old" } as NodeJS.ProcessEnv, "/new"))
    .toEqual({ PI_CODING_AGENT_DIR: "/new" });
});
```

- [ ] **Step 5: 实现 `piEnv` 并接入 spawnPi**

在 `process.ts` 导出：

```ts
export function piEnv(env: NodeJS.ProcessEnv, agentDir: string | undefined): NodeJS.ProcessEnv
```

`SpawnPiOptions` 加 `agentDir?: string`；`spawnPi` 用 `env: piEnv(options.env ?? process.env, options.agentDir)`。

在 `manager.ts` 的 `startProcess` 里加 `agentDir: config.piAgentDir`。

- [ ] **Step 6: 更新测试 helper**

`tests/helpers/app.ts` 的 `config` 对象加 `piAgentDir: join(dir, "agent")`、`newSessionDefaults: null`；确保其他直接构造 `Config` 的测试同步（用 `grep -rn "cookieSecret" tests src` 找）。

- [ ] **Step 7: 运行全部相关测试**

Run: `npx vitest run tests/config.test.ts tests/rpc-process.test.ts tests/session-manager.test.ts`
Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add src/server/config.ts src/server/rpc/process.ts src/server/sessions/manager.ts tests/helpers/app.ts tests/config.test.ts tests/rpc-process.test.ts
git commit -m "feat: resolve pi agent dir and new-session defaults in config"
```

---

### Task 3: 供应商类型、规范化与校验

**Files:**
- Create: `src/shared/providers.ts`
- Create: `src/server/providers/schema.ts`
- Test: `tests/providers-schema.test.ts`

**Interfaces:**
- Produces: `ProviderApi`、`ModelCost`、`ProviderModel`、`ProviderConfig`、`ValidationIssue`。
- Produces: `SourceKind = "provider" | "catalog" | "default" | "manual"`；`ProviderSources = { [providerId: string]: { [modelId: string]: Partial<Record<"contextWindow" | "maxTokens" | "input" | "reasoning" | "cost", SourceKind>> } }`。
- Produces: `FetchedModel` 带 `source: SourceKind` 和 `sources?: Record<string, SourceKind>`（逐字段来源）。
- Produces: `ProvidersResponse` 带 `sources: ProviderSources`（从 state 文件读，供重开页面后显示徽章）。
- Produces: `normalizeModelsFile(parsed: unknown, options: { managed: boolean; reservedIds: ReadonlySet<string> }): { providers: ProviderConfig[]; dropped: string[]; overrides: string[]; schema?: string }`。
- Produces: `serializeModelsFile(providers: ProviderConfig[], schema?: string): string`；`schema` 缺省用 `https://pi.dev/schemas/models.schema.json`。
- Produces: `validateProviderConfig(provider, options: { reservedIds; existingIds; currentId? }): ValidationIssue[]`。
- Produces: `slugifyProviderName(name: string): string`。
- Produces: `CORE_PROVIDER_IDS: ReadonlySet<string>`（`openai`、`anthropic`、`google`、`google-vertex`、`xai`、`groq`、`mistral`、`openrouter`、`deepseek`、`zai`、`qwen`、`moonshot`、`together`、`fireworks`、`cerebras`）；服务层把它与探针返回的 id 取并集。

- [ ] **Step 1: 写规范化测试**

`tests/providers-schema.test.ts`：

```ts
it("未接管文件：只保留建模字段，未知键和内置覆盖进 dropped", () => {
  const parsed = {
    providers: {
      relay: {
        name: "Relay", baseUrl: "http://127.0.0.1:8317/v1", api: "openai-completions",
        compat: { thinkingFormat: "deepseek" },
        models: [{ id: "m1", contextWindow: 1000, inputLimits: { maxRequestBytes: 10 } }],
      },
      anthropic: { baseUrl: "https://proxy.example.com" },
    },
  };
  const result = normalizeModelsFile(parsed, {
    managed: false, reservedIds: new Set(["anthropic"]),
  });
  expect(result.providers).toEqual([{
    id: "relay", name: "Relay", baseUrl: "http://127.0.0.1:8317/v1",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 1000 }],
  }]);
  expect(result.dropped).toEqual(expect.arrayContaining([
    "providers.relay.compat",
    "providers.relay.models[0].inputLimits",
  ]));
  expect(result.overrides).toEqual(["anthropic"]);
});

it("已接管文件：未知键进 advanced，序列化时合并回去", () => {
  const parsed = {
    "$m-pi": { managed: true, version: 1 },
    providers: {
      relay: {
        baseUrl: "http://x/v1", api: "openai-completions",
        compat: { thinkingFormat: "deepseek" },
        models: [{ id: "m1", headers: { "X-A": "1" } }],
      },
    },
  };
  const result = normalizeModelsFile(parsed, { managed: true, reservedIds: new Set() });
  expect(result.providers[0]?.advanced).toEqual({ compat: { thinkingFormat: "deepseek" } });
  expect(result.providers[0]?.models[0]?.advanced).toEqual({ headers: { "X-A": "1" } });
  expect(JSON.parse(serializeModelsFile(result.providers))).toMatchObject({
    "$m-pi": { managed: true, version: 1 },
    providers: { relay: { compat: { thinkingFormat: "deepseek" },
      models: [{ id: "m1", headers: { "X-A": "1" } }] } },
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-schema.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现类型与规范化**

`src/shared/providers.ts` 定义类型（含 API 响应、BackupInfo、FetchedModel、TestModelResponse，后续任务用）。

`src/server/providers/schema.ts`：
- `PROVIDER_APIS` 常量数组。
- `normalizeModelsFile`：顶层不是对象或 `providers` 不是对象时抛 `ModelsFileError("invalid")`；遍历 provider；`reservedIds` 里的键进 `overrides`；已知字段拷贝；未建模键按 `managed` 决定进 `advanced` 还是 `dropped`。
- `serializeModelsFile`：输出 `$schema`（传入的 `schema`；没有则默认 `https://pi.dev/schemas/models.schema.json`）、`$m-pi: { managed: true, version: 1 }`、`providers`；先写表单字段，再浅合并 `advanced`（模型同理）；2 空格缩进 + 末尾换行。
- `slugifyProviderName`：小写、非 `[a-z0-9._-]` 变 `-`、去首尾 `-`、截断 64。

- [ ] **Step 4: 写校验测试**

```ts
it("标识、URL、价格、思考映射的校验", () => {
  const issues = validateProviderConfig({
    id: "Anthropic", api: "openai-completions", baseUrl: "ftp://x",
    models: [{ id: "m", input: ["audio" as "text"] }],
  }, { reservedIds: new Set(["anthropic"]), existingIds: new Set() });
  expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining([
    "id", "baseUrl", "models[0].input",
  ]));
});
```

- [ ] **Step 5: 实现校验**

`validateProviderConfig` 检查：
- id 正则、长度、`reservedIds`、`existingIds`（`currentId` 相同则跳过）。
- `baseUrl` 是 http/https 绝对 URL，无用户名密码、无 fragment。
- api 在 `PROVIDER_APIS`。
- 模型 id 非空且组内唯一。
- `contextWindow`/`maxTokens` 正整数；`maxTokens > contextWindow` 只记 warning（`ValidationIssue.level: "error" | "warning"`）。
- `input` 只允许 `text`/`image`。
- cost 四项齐全且非负；缺项补 0 的逻辑放在表单层，校验层要求齐全。
- `thinkingLevelMap` 键在允许集合，值为 string/null。
- advanced 是对象；按作用域禁止表单键（供应商级 `name/api/baseUrl/apiKey/models`；模型级 `id/name/reasoning/input/contextWindow/maxTokens/cost/thinkingLevelMap`）。

- [ ] **Step 6: 运行通过并提交**

Run: `npx vitest run tests/providers-schema.test.ts`
Expected: PASS。

```bash
git add src/shared/providers.ts src/server/providers/schema.ts tests/providers-schema.test.ts
git commit -m "feat: add provider schema normalization and validation"
```

---

### Task 4: models.json 文件读写、备份与指纹

**Files:**
- Create: `src/server/providers/paths.ts`
- Create: `src/server/providers/models-file.ts`
- Create: `src/server/providers/state.ts`
- Test: `tests/providers-file.test.ts`

**Interfaces:**
- Produces: `modelsJsonPath(config)`, `stateRoot(config)`, `providersStatePath(config)`, `backupsDir(config)`, `modelsDevCachePath(config)`。
- Produces: `readModelsFile(path): { text; parsed: unknown; hash: string } | null`。
- Produces: `writeModelsFileAtomic(path, text)`、`writeIfUnchanged(path, expectedHash, text): boolean`。
- Produces: `backupModelsFile(path, dir, reason, now?): string`、`listBackups(dir): BackupInfo[]`、`restoreBackup(backupPath, targetPath)`。
- Produces: `hashText(text): string`（`sha256:<hex>`）。
- Produces: `readStateFile(path): ProviderStateFile`、`writeStateFileAtomic(path, state)`、`getFileRecord(state, path)`、`setFileRecord(state, path, record)`。

- [ ] **Step 1: 写文件与备份测试**

```ts
it("原子写不残留临时文件，备份名带原因且列表倒序", () => {
  writeFileSync(file, "{\"providers\":{}}\n");
  writeModelsFileAtomic(file, "{\"providers\":{\"a\":{}}}\n");
  expect(readdirSync(dirname(file)).filter((n) => n.endsWith(".tmp"))).toEqual([]);

  const a = backupModelsFile(file, backDir, "takeover", new Date("2026-11-29T10:00:00Z"));
  const b = backupModelsFile(file, backDir, "save", new Date("2026-11-29T10:01:00Z"));
  expect(basename(a)).toMatch(/^models-20261129-100000-\d{3}-takeover\.json$/);
  expect(listBackups(backDir).map((x) => x.name)).toEqual([basename(b), basename(a)]);
});

it("writeIfUnchanged 在哈希不一致时拒绝写", () => {
  writeFileSync(file, "a");
  const hash = hashText("a");
  writeFileSync(file, "b");
  expect(writeIfUnchanged(file, hash, "c")).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("b");
});

it("符号链接写到真实目标", () => {
  const target = join(dir, "real-models.json");
  const link = join(dir, "models.json");
  writeFileSync(target, "old");
  symlinkSync(target, link);
  writeModelsFileAtomic(link, "new");
  expect(readFileSync(target, "utf8")).toBe("new");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-file.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现路径**

`paths.ts`：`stateRoot` 用 `dirname(config.dbPath)`；`backupsDir` 为 `<stateRoot>/backups/models`；cache 为 `<stateRoot>/cache/models-dev.json`；`modelsJsonPath` 为 `join(config.piAgentDir, "models.json")`。

- [ ] **Step 4: 实现读写与备份**

`models-file.ts`：
- `readModelsFile`：不存在返回 null；读文本、JSON.parse（失败抛带 `cause` 的 `ModelsFileError("invalid")`）、算哈希。
- `writeModelsFileAtomic`：同目录 `.tmp-<pid>-<random>` → write → fsync → rename；失败删除临时文件。目标存在时先 `realpath` 解析，符号链接写真实目标；不存在的路径按原路径写。
- `writeIfUnchanged`：读当前哈希，比较后调用原子写。
- `backupModelsFile`：`mkdir -p`，文件名 `models-YYYYMMDD-HHmmss-SSS-<reason>.json`，`copyFileSync`。
- `listBackups`：读目录，解析文件名，返回 `{ name, createdAt, reason, size, modelCount }`；`modelCount` 解析失败为 null。
- `restoreBackup`：`copyFileSync(backup, target)`。

- [ ] **Step 5: 实现 state**

`state.ts` 的 `ProviderStateFile`：

```ts
export interface SourceMap { [providerId: string]: { [modelId: string]: Record<string, "provider" | "catalog" | "default" | "manual"> } }
export interface FileStateRecord { lastWrittenHash: string; lastWrittenAt: string; sources?: SourceMap }
export interface ProviderStateFile { version: 1; files: Record<string, FileStateRecord> }
```

读取：文件不存在/非法 → `{ version: 1, files: {} }`；写入原子替换。

- [ ] **Step 6: 运行通过并提交**

Run: `npx vitest run tests/providers-file.test.ts`
Expected: PASS。

```bash
git add src/server/providers/paths.ts src/server/providers/models-file.ts src/server/providers/state.ts tests/providers-file.test.ts
git commit -m "feat: add models.json file, backup, and state primitives"
```

---

### Task 5: 供应商服务：状态机、接管、还原、drift

**Files:**
- Create: `src/server/providers/service.ts`
- Test: `tests/providers-service.test.ts`

**Interfaces:**
- Produces: `ProviderService`（本节先实现 `getOverview`、`getProvider`、`getProviderNames`、`takeover`、`listBackups`、`restore`；CRUD 在 Task 6）。
- Produces: `ProviderFileState = "absent" | "unmanaged" | "managed" | "drift" | "invalid"`。
- Produces: `TakeoverPreview { file: ProviderFileInfo; dropped: string[]; overrides: string[] }`；`overrides` 是整条被丢弃的内置/扩展供应商覆盖条目。
- Produces: `createProviderService({ config, manager, probe, now? }): ProviderService`；`probe` 接口为 `{ probeAvailableModels(): Promise<Set<string>> }`，Task 5 用假 probe。
- Consumes: Task 3 的 `normalizeModelsFile` / `serializeModelsFile` / `validateProviderConfig`；Task 4 的文件/备份/state 原语。

- [ ] **Step 1: 写状态机测试**

```ts
it("absent → 创建配置；unmanaged → 接管后 managed 且有备份", async () => {
  const service = makeService({ fileText: null });
  let overview = await service.getOverview();
  expect(overview.file.state).toBe("absent");

  await service.takeover({ dryRun: false, revision: null });
  overview = await service.getOverview();
  expect(overview.file.state).toBe("managed");
  expect(overview.backups).toHaveLength(0); // 没有原文件，不备份
  expect(readFileSync(file, "utf8")).toContain("\"$m-pi\"");
});

it("unmanaged 的 dry-run 列出 dropped，真实接管前备份", async () => {
  writeFileSync(file, JSON.stringify({
    providers: { relay: { baseUrl: "http://x/v1", api: "openai-completions", compat: {} } },
  }));
  const service = makeService();
  const preview = await service.takeover({ dryRun: true, revision: null });
  expect(preview.dropped).toContain("providers.relay.compat");
  await service.takeover({ dryRun: false, revision: null });
  expect((await service.getOverview()).backups[0]?.reason).toBe("takeover");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-service.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现状态判定**

`readCurrent()`：
- 文件不存在 → `absent`。
- 读/解析失败 → `invalid`，带错误消息。
- 有 `$m-pi.managed === true`：
  - state 文件无记录 → `managed`（指纹未知）。
  - 记录存在且哈希一致 → `managed`。
  - 不一致 → `drift`。
- 无标记 → `unmanaged`。

`getOverview()` 返回 `ProvidersResponse`：归一化 provider（`managed` 决定 advanced）、外部 provider、`sources`（从 state 文件读）。`reservedIds` = `CORE_PROVIDER_IDS` ∪ `probe.probeAvailableModels()` 里的 provider id（从 `provider/modelId` 前缀提取）。探针失败时只用核心清单，并附 warning。
- `external`：可用集合里不在 `models.json` 的 provider id 及模型数。

- [ ] **Step 4: 实现 takeover**

`takeover({ dryRun, revision })`：
- `absent` 且非 dry-run：写空 `providers`（带标记和默认 `$schema`），更新 state 哈希，返回。
- `unmanaged`：
  - dry-run：`normalizeModelsFile(..., managed: false)` 得到 `dropped` + `overrides`，返回。
  - 真实：备份（`takeover`）→ 按 B 写回归一化后的自定义供应商（丢掉未知字段和内置覆盖条目），保留原 `$schema`（没有则默认）→ 更新 state → 回读（Task 6 接）。
- `managed`：已接管，返回当前；不重复备份。
- `drift`：拒绝，要求先处理。
- `invalid`：拒绝。

- [ ] **Step 5: 实现还原**

`restore(name)`：
- 校验 name 只允许备份目录内的 basename。
- 备份当前文件（`before-restore`），`restoreBackup`，重新判定状态（可能变回 `unmanaged`），回读（Task 6 接）。
- 还原后若回读失败，用 `before-restore` 备份把文件还原回去并报错。

- [ ] **Step 6: 加 drift 与非法文件测试（Review Focus 1/3）**

```ts
it("外部修改后进入 drift，接管被拒绝", async () => {
  await service.takeover({ dryRun: false, revision: null });
  const before = readFileSync(file, "utf8");
  writeFileSync(file, before.replace("\"providers\"", "\"providers\" "));
  expect((await service.getOverview()).file.state).toBe("drift");
  await expect(service.takeover({ dryRun: false, revision: null }))
    .rejects.toMatchObject({ code: "drift" });
  expect(readFileSync(file, "utf8")).toContain("\"providers\" ");
});

it("非法 JSON 只读报错，不接管", async () => {
  writeFileSync(file, "{oops");
  const overview = await service.getOverview();
  expect(overview.file.state).toBe("invalid");
  await expect(service.takeover({ dryRun: false, revision: null }))
    .rejects.toMatchObject({ code: "file-invalid" });
});
```

- [ ] **Step 7: 运行通过并提交**

Run: `npx vitest run tests/providers-service.test.ts`
Expected: PASS。

```bash
git add src/server/providers/service.ts tests/providers-service.test.ts
git commit -m "feat: add provider takeover and drift state machine"
```

---

### Task 6: 供应商 CRUD、保存与回读回滚

**Files:**
- Modify: `src/server/providers/service.ts`
- Test: `tests/providers-service.test.ts`

**Interfaces:**
- Produces: `create(provider, revision, sources?)`、`update(id, provider, revision, sources?)`、`remove(id, revision)`，返回 `SaveResult { file; warnings; affectedSessions }`。
- Produces: `SaveResult.warnings` 里包含「已保存，但凭据未在服务环境解析」这类非致命提示。
- Consumes: `probe.probeAvailableModels()` 返回写入后的 `provider/modelId` 集合；`manager.listSummaries()` 找运行中会话。
- `sources` 只写 state 文件，不进 `models.json`；序列化前从 provider 对象里剥掉。

- [ ] **Step 1: 写保存/回读测试**

```ts
it("保存成功返回新 revision，并回写 sources", async () => {
  await service.takeover({ dryRun: false, revision: null });
  const revision = (await service.getOverview()).file.revision!;
  const sources = { myrelay: { m1: { contextWindow: "provider" as const } } };
  const result = await service.create(provider, revision, sources);
  expect(result.file.state).toBe("managed");
  expect(result.file.revision).not.toBe(revision);
  expect(readFileSync(file, "utf8")).toContain("\"myrelay\"");
  expect((await service.getOverview()).sources).toEqual(sources);
  expect(readFileSync(file, "utf8")).not.toContain("\"sources\"");
});

it("回读失败：字面量 key 自动还原；引用型 key 保留并给警告", async () => {
  const literal = { ...provider, apiKey: "sk-test" };
  probe.next = new Set();
  await expect(service.create(literal, revision)).rejects.toMatchObject({ code: "readback-failed" });
  expect(readFileSync(file, "utf8")).not.toContain("\"myrelay\"");

  const ref = { ...provider, apiKey: "$MY_KEY" };
  const result = await service.create(ref, revision);
  expect(result.warnings.join("")).toContain("凭据");
  expect(readFileSync(file, "utf8")).toContain("$MY_KEY");

  const noKey = { ...provider, apiKey: undefined };
  const nextRevision = (await service.getOverview()).file.revision!;
  const third = await service.create(noKey, nextRevision);
  expect(third.warnings.join("")).toContain("凭据");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-service.test.ts`
Expected: FAIL，`create` 不存在。

- [ ] **Step 3: 实现保存流程**

`saveProviders(nextProviders, revision, reason)`：
1. 互斥锁串行。
2. `readCurrent()`；状态必须是 `managed`；`revision` 与当前哈希一致，否则 `HttpError(409, "drift")`。
3. 对所有 provider 跑 `validateProviderConfig`；错误 → `HttpError(400, "validation-failed")`，details 带 issues。
4. `serializeModelsFile`。
5. 备份（`save`）。
6. `writeIfUnchanged(path, currentHash, text)`；false → `409 drift`。
7. 更新 state（哈希、时间；用请求里的 `sources` 覆盖对应 provider，`models.json` 本身不带 sources）。
8. 回读：
   - 期望集合 = 所有非空 `provider/modelId`。
   - `probe.probeAvailableModels()`。
   - 缺失分类：字面量 key → 失败；无 key/引用型 → 警告。
   - 失败：`restoreBackup(刚备份)`，更新 state 哈希，抛 `HttpError(422, "readback-failed")`。
9. 返回 `SaveResult`；`affectedSessions = manager.listSummaries().filter(s => s.running).map(s => s.id)`。

`create`：读取当前 provider 列表，追加，保存。
`update`：替换同 id；不存在 → 404。
`remove`：删除；只剩空 `providers` 也合法。

- [ ] **Step 4: 实现首次创建回滚**

若原状态是 `absent` 且保存是首次创建（`takeover` 也可能创建），回读失败时删除新文件，把尝试内容写到备份目录 `models-...-failed-save.json`；`takeover` 创建空文件后回读失败同样删除。

`restore` 的回读失败：用刚做的 `before-restore` 备份把文件再还原回去，返回错误，不能留下半还原状态。

- [ ] **Step 5: 加并发与外部修改测试**

```ts
it("外部修改后保存返回 409，不覆盖", async () => {
  await service.takeover({ dryRun: false, revision: null });
  const stale = (await service.getOverview()).file.revision!;
  writeFileSync(file, readFileSync(file, "utf8").replace("\"providers\"", "\"providers\" "));
  await expect(service.create(provider, stale)).rejects.toMatchObject({ code: "drift" });
  expect(readFileSync(file, "utf8")).toContain("\"providers\" ");
});

it("两个并发保存只有一个成功", async () => {
  const [a, b] = await Promise.allSettled([
    service.create(providerA, revision),
    service.create(providerB, revision),
  ]);
  expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
  expect(([a, b].find((x) => x.status === "rejected") as PromiseRejectedResult).reason)
    .toMatchObject({ code: "drift" });
});
```

- [ ] **Step 6: 运行通过并提交**

Run: `npx vitest run tests/providers-service.test.ts`
Expected: PASS。

```bash
git add src/server/providers/service.ts tests/providers-service.test.ts
git commit -m "feat: save providers with readback verification and rollback"
```

---

### Task 7: 回读探针

**Files:**
- Create: `src/server/providers/probe.ts`
- Test: `tests/providers-probe.test.ts`

**Interfaces:**
- Produces: `createModelProbe(config: Config): { probeAvailableModels(): Promise<Set<string>> }`。
- Consumes: `spawnPi`、`config.piPath`、`config.piAgentDir`。

- [ ] **Step 1: 写探针测试**

用假 pi 场景（`tests/fixtures/fake-pi.mjs`）返回两个模型，断言集合：

```ts
it("回读返回 provider/modelId 集合", async () => {
  const probe = createModelProbe(testConfig({ scenario: { steps: [{
    match: "get_available_models", repeat: true,
    response: { models: [{ provider: "relay", id: "m1" }, { provider: "openai", id: "gpt-5" }] },
  }] } }));
  await expect(probe.probeAvailableModels()).resolves.toEqual(new Set(["relay/m1", "openai/gpt-5"]));
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-probe.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现探针**

- 建临时目录（`mkdtemp`）作为 cwd，日志文件放 state 临时目录。
- `spawnPi({ launcher: { path: config.piPath, args: [] }, cwd, sessionArgs: ["--mode","rpc","--no-session","--no-tools","--no-extensions"], logPath, agentDir: config.piAgentDir, onLine, onExit })`。
- 用 `client.send("get_available_models")`；10 秒超时；超时/失败时 kill 子进程，返回空集合并记录日志。
- 解析 `models[]`，只收 `provider`/`id` 非空字符串。
- `finally` 关闭进程、删临时目录。

- [ ] **Step 4: 运行通过并提交**

Run: `npx vitest run tests/providers-probe.test.ts`
Expected: PASS。

```bash
git add src/server/providers/probe.ts tests/providers-probe.test.ts
git commit -m "feat: add pi RPC model readback probe"
```

---

### Task 8: 供应商 HTTP 路由与装配

**Files:**
- Create: `src/server/routes/providers.ts`
- Modify: `src/server/app.ts`
- Modify: `src/server/index.ts`（如存在服务装配）
- Test: `tests/providers-routes.test.ts`
- Modify: `tests/helpers/app.ts`（允许注入 providerService）

**Interfaces:**
- Produces: `registerProviderRoutes(app, deps)`。
- Produces: `AppDeps.providerService?: ProviderService`；`buildApp` 缺省用 `createProviderService({ config, manager, probe: createModelProbe(config) })`。
- Endpoints: `GET /api/providers`、`GET /api/providers/:id`、`POST /api/providers/takeover`、`POST /api/providers`、`PUT /api/providers/:id`、`DELETE /api/providers/:id`、`GET /api/providers/backups`、`POST /api/providers/backups/:name/restore`。

- [ ] **Step 1: 写路由测试**

```ts
it("未登录 401；登录后可读列表", async () => {
  const res = await app.inject({ method: "GET", url: "/api/providers" });
  expect(res.statusCode).toBe(401);

  const cookie = await login(app);
  const ok = await app.inject({ method: "GET", url: "/api/providers", headers: { cookie } });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toMatchObject({ file: { state: "absent" }, providers: [] });
});

it("写路由要求 Origin，drift 返回 409", async () => {
  const cookie = await login(app);
  const noOrigin = await app.inject({ method: "POST", url: "/api/providers/takeover", headers: { cookie }, payload: { dryRun: false } });
  expect(noOrigin.statusCode).toBe(403);
  // 带 Origin 后按 service 行为返回 409/200
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-routes.test.ts`
Expected: FAIL，404。

- [ ] **Step 3: 实现路由**

沿用 `routes/sessions.ts` 的 `readBody` 模式；body 校验：
- takeover：`{ dryRun?: boolean, revision?: string | null }`。
- create/update：`{ provider: ProviderConfig, revision: string, sources?: ProviderSources }`。
- delete：`{ revision: string }`。
- restore：`{ name: string }`（路径只取 basename，拒绝 `..`）。

把 `HttpError` 的 code 扩到 `src/shared/types.ts` 的 `ApiErrorCode`：`validation-failed`、`drift`、`readback-failed`、`upstream-error`、`file-invalid`、`not-managed`、`conflict`。

- [ ] **Step 4: 装配**

`app.ts` 注册 `registerProviderRoutes`；`AppDeps` 加可选 `providerService`；`buildApp` 内：

```ts
const providerService = deps.providerService ?? createProviderService({
  config: deps.config, manager: deps.manager, probe: createModelProbe(deps.config),
});
```

`tests/helpers/app.ts` 加同名可选注入。

- [ ] **Step 5: 运行通过并提交**

Run: `npx vitest run tests/providers-routes.test.ts tests/app-auth.test.ts tests/app-origin.test.ts`
Expected: PASS。

```bash
git add src/server/routes/providers.ts src/server/app.ts src/server/index.ts src/shared/types.ts tests/providers-routes.test.ts tests/helpers/app.ts
git commit -m "feat: expose provider settings HTTP API"
```

---

### Task 9: 设置外壳、供应商列表与只读详情

**Files:**
- Create: `client/src/components/settings/SettingsShell.tsx`
- Create: `client/src/components/settings/ProviderSettings.tsx`
- Create: `client/src/components/settings/ProviderList.tsx`
- Create: `client/src/components/settings/ProviderDetail.tsx`
- Modify: `client/src/components/Sidebar.tsx`
- Modify: `client/src/components/AppShell.tsx`
- Modify: `client/src/lib/api.ts`
- Test: `tests/client/settings-shell.test.tsx`

**Interfaces:**
- Produces: `SettingsShell({ onBack }): JSX.Element`；`ProviderSettings()` 自己取数。
- Consumes: `fetchProviders(): Promise<ProvidersResponse>`、`fetchProvider(id)`。
- `SidebarProps` 新增 `onOpenSettings?(): void`；`AppShell` 新增 `view: "sessions" | "settings"`。

- [ ] **Step 1: 写外壳测试**

```tsx
// @vitest-environment jsdom
it("侧栏齿轮进入设置，显示供应商列表，返回会话", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
    file: { path: "/a/models.json", state: "managed", revision: "sha256:x" },
    providers: [{ id: "relay", name: "Relay", api: "openai-completions", baseUrl: "http://x/v1", models: [{ id: "m1" }] }],
    external: [{ id: "anthropic", modelCount: 2 }],
    backups: [],
  }));
  render(<SettingsShell onBack={vi.fn()} />);
  expect(await screen.findByText("Relay")).toBeInTheDocument();
  expect(screen.getByText("由扩展/内置提供")).toBeInTheDocument();
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/client/settings-shell.test.tsx`
Expected: FAIL，组件不存在。

- [ ] **Step 3: 实现 API 客户端**

`client/src/lib/api.ts` 加 `fetchProviders`、`fetchProvider`、`takeoverProviders`、`createProvider`、`updateProvider`、`deleteProvider`、`listProviderBackups`、`restoreProviderBackup`，类型来自 `@shared/providers.js`。

- [ ] **Step 4: 实现外壳与列表**

- `SettingsShell`：左侧竖 Tab（只有「供应商」），右侧内容，左下「← 返回会话」。
- `ProviderSettings`：`useEffect` 拉 `fetchProviders`；状态 `loading/error/data`；状态条按 `file.state` 显示文案；列表分组「由 m-pi 管理」「由扩展/内置提供」；只读状态禁用编辑入口。把 `data.sources` 传给详情用于来源徽章；保存成功后刷新 overview，并把 `affectedSessions` 列成「新会话生效，请重开这些会话」提示（不自动杀运行中会话）。
- `ProviderDetail`：先只读展示基本字段、模型表、高级 JSON（只读 `<pre>`）；编辑表单在 Task 10。

- [ ] **Step 5: 接入 AppShell 与 Sidebar**

- `AppShell` 顶部加 `const [view, setView] = useState<"sessions" | "settings">("sessions")`。
- `Sidebar` 底部在「＋ 添加项目…」旁加齿轮按钮，`aria-label="设置"`。
- `AppShell` 在 `view === "settings"` 时渲染 `<SettingsShell onBack={() => setView("sessions")} />`，替换左右两栏；不渲染会话列表。

- [ ] **Step 6: 补只读状态测试（Review Focus 1 的界面侧）**

```tsx
it("unmanaged/invalid 时显示只读条与接管按钮", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
    file: { path: "/a/models.json", state: "unmanaged", revision: "sha256:x" },
    providers: [], external: [], backups: [],
  }));
  render(<SettingsShell onBack={vi.fn()} />);
  expect(await screen.findByText(/不由 m-pi 管理/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "备份并接管" })).toBeInTheDocument();
});
```

- [ ] **Step 7: 运行通过并提交**

Run: `npx vitest run tests/client/settings-shell.test.tsx tests/client/layout.test.tsx`
Expected: PASS。

```bash
git add client/src/components/settings client/src/components/Sidebar.tsx client/src/components/AppShell.tsx client/src/lib/api.ts tests/client/settings-shell.test.tsx
git commit -m "feat: add settings shell and read-only provider list"
```

---

### Task 10: 供应商编辑器、标识校验与接管弹窗

**Files:**
- Create: `client/src/components/settings/ProviderForm.tsx`
- Create: `client/src/components/settings/ModelRow.tsx`
- Create: `client/src/components/settings/AdvancedJson.tsx`
- Create: `client/src/components/settings/TakeoverDialog.tsx`
- Create: `client/src/components/settings/BackupList.tsx`
- Modify: `client/src/components/settings/ProviderDetail.tsx`
- Test: `tests/client/provider-form.test.tsx`

**Interfaces:**
- Produces: `ProviderForm({ initial, sources, reservedIds, existingIds, onSave, onCancel })`，`sources?: ProviderSources`，`onSave(provider: ProviderConfig, sources: ProviderSources): Promise<void>`。
- Produces: `TakeoverDialog({ preview, onConfirm, onCancel })`。
- Consumes: `slugifyProviderName` 的前端等价实现（放 `client/src/components/settings/slug.ts`，逻辑与 Task 3 相同；测试两处一致）。

- [ ] **Step 1: 写表单测试**

```tsx
it("名称生成标识，中文名留空；冲突标红", async () => {
  render(<ProviderForm initial={null} reservedIds={new Set(["anthropic"])} existingIds={new Set()} onSave={vi.fn()} onCancel={vi.fn()} />);
  await userEvent.type(screen.getByLabelText("名称"), "My Relay");
  expect(screen.getByLabelText("标识")).toHaveValue("my-relay");
  await userEvent.clear(screen.getByLabelText("名称"));
  await userEvent.type(screen.getByLabelText("名称"), "我的中转");
  expect(screen.getByLabelText("标识")).toHaveValue("");
  await userEvent.type(screen.getByLabelText("标识"), "anthropic");
  expect(screen.getByText(/内置|占用/)).toBeInTheDocument();
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/client/provider-form.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现表单**

- 基本字段：名称、标识（自动生成/手填）、协议下拉、Base URL、API Key（password + 显示切换）。
- 模型区：列表 + 手动添加 + 每行展开（显示名、上下文、最大输出、输入类型、推理、价格四项、思考档位映射）。
- 高级 JSON：供应商级 + 模型级；实时 `JSON.parse`；冲突键提示（与 Task 3 同规则）。
- 保存时把 `advanced` 原样放进 `ProviderConfig`；cost 四项空则整体省略，部分填写则缺项补 0。
- 每个数值字段旁用 `SourceBadge` 显示 `sources` 里的来源；用户手动改过的字段变成「手填」。
- 「保存」按钮在执行期间显示「写入并校验…」，禁用重复点击。
- 删除供应商按钮走确认弹窗。

- [ ] **Step 4: 实现接管弹窗**

`TakeoverDialog` 展示 `preview.dropped`（字段路径）和 `preview.overrides`（整条供应商覆盖）两个列表，以及「接管并丢弃这些内容」按钮；`unmanaged` 时由 `ProviderSettings` 调用 `takeoverProviders(true)` 取 preview，再调 `takeoverProviders(false)`。没有文件时按钮是「创建配置」。

`drift` 状态条提供「重新加载」「覆盖（先备份）」「还原备份」三个动作；覆盖走 `PUT`/`POST` 带当前 revision 的保存流程，服务端仍会再备份一次。

`BackupList` 显示时间、原因、大小、模型数（解析失败显示「无法解析」），带「还原」按钮；备份不自动清理。

- [ ] **Step 5: 补高级 JSON 冲突测试**

```tsx
it("高级 JSON 不允许覆盖表单键", async () => {
  render(<AdvancedJson value={{}} onChange={vi.fn()} forbidden={["baseUrl"]} />);
  await userEvent.type(screen.getByRole("textbox"), '{"baseUrl":"http://x"}');
  expect(screen.getByText(/baseUrl/)).toBeInTheDocument();
});
```

- [ ] **Step 6: 运行通过并提交**

Run: `npx vitest run tests/client/provider-form.test.tsx tests/client/settings-shell.test.tsx`
Expected: PASS。

```bash
git add client/src/components/settings tests/client/provider-form.test.tsx
git commit -m "feat: add provider editor and takeover dialog"
```

---

### Task 11: 拉取模型、协议适配与三层来源

**Files:**
- Create: `src/server/providers/fetch.ts`
- Create: `src/server/providers/catalog.ts`
- Modify: `src/server/routes/providers.ts`
- Modify: `client/src/components/settings/ProviderForm.tsx`
- Create: `client/src/components/settings/SourceBadge.tsx`
- Test: `tests/providers-fetch.test.ts`, `tests/client/source-badge.test.tsx`

**Interfaces:**
- Produces: `fetchModelsFromProvider(request: FetchModelsRequest, options: { fetchImpl?; catalog?; env? }): Promise<{ models: FetchedModel[]; warnings: string[] }>`。
- Produces: `resolveApiKey(value: string | undefined, env: NodeJS.ProcessEnv): { value: string | null; warning?: string }`。
- Produces: `assertSafeProviderUrl(url: URL): void`。
- Produces: `createModelsDevCatalog({ cachePath, fetchImpl?, now?, ttlMs? }): ModelCatalog`；`ModelCatalog.lookup(modelId: string): Promise<{ values: CatalogModel; ambiguous: boolean } | null>`（异步读缓存/网络）。
- Consumes: Task 3 的类型；Route `POST /api/providers/fetch-models`。

- [ ] **Step 1: 写协议适配测试**

```ts
it("openai-completions 带 Bearer 并解析 data[].id", async () => {
  const calls: Array<{ url: string; headers: HeadersInit }> = [];
  const models = await fetchModelsFromProvider({
    api: "openai-completions", baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k",
  }, { fetchImpl: async (url, init) => { calls.push({ url, headers: init.headers! });
    return new Response(JSON.stringify({ data: [{ id: "m1" }] })); } });
  expect(calls[0]?.url).toBe("http://127.0.0.1:8317/v1/models");
  expect(new Headers(calls[0]?.headers).get("authorization")).toBe("Bearer k");
  expect(models.models.map((m) => m.id)).toEqual(["m1"]);
});

it("anthropic 带 x-api-key + anthropic-version，解析 max_input_tokens", async () => {
  // ...断言 url /v1/models、headers、models[0].contextWindow
});

it("!command 凭据不执行，返回警告", async () => {
  const result = await fetchModelsFromProvider({
    api: "openai-completions", baseUrl: "http://x/v1", apiKey: "!echo key",
  }, { fetchImpl: fetchMock });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result.warnings.join("")).toContain("临时");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-fetch.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现适配与 SSRF**

- `resolveApiKey`：`$VAR`/`${VAR}` 从 `env` 取值；`!` 开头返回 `{ value: null, warning }`；其他原样。
- `assertSafeProviderUrl`：只允许 http/https；拒绝用户名密码、fragment。
- 请求：10 秒 `AbortController`；响应体上限 2 MiB；`redirect: "manual"`（不自动跟随）。
- 四个协议的 URL/头/解析：
  - openai：`{baseUrl}/models`，Bearer。
  - anthropic：`{baseUrl}/models`，`x-api-key`、`anthropic-version`。
  - gemini：`{baseUrl}/models?key=...`，解析 `models[]`。
  - azure responses：`api-key` 头 + 透传 baseUrl 查询串。
- 归一化为 `FetchedModel`，`source: "provider"`。

- [ ] **Step 4: 写 models.dev 测试**

用本地 JSON 样本（测试内联，不必联网）：

```ts
it("目录按 id 全局查找；值冲突时标 ambiguous", () => {
  const catalog = createModelsDevCatalog({ cachePath, fetchImpl: async () => new Response(JSON.stringify({
    a: { models: { m1: { id: "m1", limit: { context: 1000, output: 100 }, cost: { input: 1, output: 2 } } } },
    b: { models: { m1: { id: "m1", limit: { context: 2000, output: 100 } } } },
  })) });
  return catalog.lookup("m1").then((hit) => {
    expect(hit?.ambiguous).toBe(true);
  });
});
```

- [ ] **Step 5: 实现 catalog**

- 顶层是 provider map；`provider.models` 是 model map。
- 字段映射：`limit.context` → `contextWindow`，`limit.output` → `maxTokens`，`modalities.input` → `input`，`reasoning`，`cost.input/output/cache_read/cache_write`（缺省 0）。
- 同一个 id 在多个 provider 出现：逐字段比较；不一致的字段标记 ambiguous，调用方不自动填。
- 缓存 TTL 7 天；网络失败用旧缓存；无缓存返回 null。
- 拉取 `https://models.dev/api.json`；2 MiB 上限不适用（文件 5.6MB），放宽到 16 MiB。

- [ ] **Step 6: 合并三层来源**

`fetchModelsFromProvider` 对每个 model：
- 供应商有值 → `source: "provider"`。
- 空位用 catalog；如果 `ambiguous`，留空并加 warning。
- 仍空用 pi 默认（128000/16384），`source: "default"`。
- 返回每个字段的来源映射，供 UI 徽章；`FetchedModel.source` 保留主来源。

- [ ] **Step 7: 路由与 UI**

- `POST /api/providers/fetch-models` 调 service（或直接调 `fetchModelsFromProvider`）；错误映射 `502 upstream-error`。
- `ProviderForm` 的「获取模型列表」按钮：调用、展示复选框、勾选后按 `FetchedModel.sources` 逐字段预填；`SourceBadge` 显示 `供应商`/`目录`/`默认`/`手填`。
- 协议下拉里 `anthropic-messages`、`google-generative-ai`、`openai-responses`、`azure-openai-responses` 标「实验」；只有 `openai-completions` 在真实 CLIProxyAPI 上验证过。
- `!command` 时弹窗要求临时明文 key（只放组件 state，不提交保存）。

- [ ] **Step 8: 运行通过并提交**

Run: `npx vitest run tests/providers-fetch.test.ts tests/client/source-badge.test.tsx`
Expected: PASS。

```bash
git add src/server/providers/fetch.ts src/server/providers/catalog.ts src/server/routes/providers.ts client/src/components/settings/ProviderForm.tsx client/src/components/settings/SourceBadge.tsx tests/providers-fetch.test.ts tests/client/source-badge.test.tsx
git commit -m "feat: fetch provider models with layered sources"
```

---

### Task 12: 测试模型（服务端直连）

**Files:**
- Modify: `src/server/providers/fetch.ts`
- Modify: `src/server/providers/service.ts`
- Modify: `src/server/routes/providers.ts`
- Modify: `client/src/components/settings/ProviderDetail.tsx`
- Test: `tests/providers-test-model.test.ts`

**Interfaces:**
- Produces: `testProviderModel(provider: ProviderConfig, modelId: string, options): Promise<TestModelResponse>`。
- Produces: `ProviderService.testModel(providerId, modelId)`。
- Route: `POST /api/providers/:id/test` body `{ modelId }`。

- [ ] **Step 1: 写测试**

```ts
it("openai-completions 发固定提示并取第一条回复", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    choices: [{ message: { content: "你好！" } }],
  })));
  const result = await testProviderModel(provider, "m1", { fetchImpl: fetchMock });
  expect(result.ok).toBe(true);
  expect(result.reply).toBe("你好！");
  const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
  expect(body).toMatchObject({ model: "m1", max_tokens: 32,
    messages: [{ role: "user", content: "请回复你好" }] });
});

it("超时返回 ok:false 且错误脱敏", async () => {
  const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  const result = await testProviderModel(provider, "m1", { fetchImpl: fetchMock, timeoutMs: 5 });
  expect(result.ok).toBe(false);
  expect(result.error).not.toContain("sk-");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/providers-test-model.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现四种协议**

- openai：`POST {baseUrl}/chat/completions`，`max_tokens: 32`，取 `choices[0].message.content`。
- responses/azure：`POST {baseUrl}/responses`，`max_output_tokens: 32`，取 `output[].content[].text`。
- anthropic：`POST {baseUrl}/messages`，`max_tokens: 32`，取 `content[].text`。
- gemini：`POST {baseUrl}/models/{model}:generateContent?key=...`，`maxOutputTokens: 32`，取 `candidates[0].content.parts[].text`。
- 30 秒超时；错误统一 `{ ok: false, error }`，错误文本脱敏（替换 apiKey 为 `***`）。

- [ ] **Step 4: 服务与 UI**

- `service.testModel` 从当前 provider 读连接信息，调 `testProviderModel`。
- 路由校验 provider 存在、model 在该 provider 的 models 里。
- 详情页每个模型行加「测试」；未保存改动时禁用；确认文案「将发送『请回复你好』，可能产生少量费用」；结果显示回复/耗时/错误。

- [ ] **Step 5: 运行通过并提交**

Run: `npx vitest run tests/providers-test-model.test.ts`
Expected: PASS。

```bash
git add src/server/providers/fetch.ts src/server/providers/service.ts src/server/routes/providers.ts client/src/components/settings/ProviderDetail.tsx tests/providers-test-model.test.ts
git commit -m "feat: test provider model connectivity"
```

---

### Task 13: WS 回执、共享模型状态与 model-state 合并

**Files:**
- Modify: `src/shared/ws.ts`
- Modify: `src/server/ws/hub.ts:274-299`
- Modify: `src/server/routes/sessions.ts`（model-state 补 providers）
- Modify: `src/server/providers/service.ts`（`getProviderNames`）
- Modify: `client/src/store/session.ts`
- Modify: `client/src/lib/api.ts`
- Test: `tests/ws-model-state.test.ts`, `tests/client/model-store.test.ts`

**Interfaces:**
- Produces: `ClientMessage` 的 `setModel`/`setThinkingLevel` 增加可选 `requestId: string`。
- Produces: `ServerMessage` 增加 `{ type: "modelState"; sessionId; requestId?; state: ModelState }`；`error` 增加可选 `requestId`。
- Produces: `SessionStore.loadModelState(sessionId): Promise<ModelState>`、`setModel(sessionId, provider, modelId): Promise<ModelState>`、`setThinkingLevel(sessionId, level): Promise<ModelState>`、`modelStates: Map<string, ModelState>`。
- Produces: `ModelState.providers?: ModelProviderInfo[]`。

- [ ] **Step 1: 写服务端回执测试**

```ts
it("setModel 带 requestId 时返回 modelState；失败返回带 requestId 的 error", async () => {
  // 连接到 WS，发送 {type:"setModel", sessionId, provider:"relay", modelId:"m1", requestId:"r1"}
  // 断言收到 {type:"modelState", requestId:"r1", state:{current:{provider:"relay",modelId:"m1"}}}
  // 再让 manager.setModel 抛错，断言 error.requestId === "r2"
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/ws-model-state.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 hub 回执**

`handleSetModel` / `handleSetThinkingLevel` 加 `requestId?: string`；成功后 `const state = await manager.getModelState(sessionId)`，发送 `modelState`；失败发送现有 `error` 并带 `requestId`。`case` 分支读取可选 `requestId`。

- [ ] **Step 4: model-state 合并 providers**

`routes/sessions.ts` 的 `GET /api/sessions/:id/model-state`：
- 取 `manager.getModelState(id)`。
- `const names = await deps.providerService?.getProviderNames() ?? new Map()`。
- 对 `state.models` 去重 provider，生成 `providers: [{ id, name?, managed }]`。
- 返回 `{ ...state, providers }`。

`service.getProviderNames()`：只有状态为 `managed` 时才返回 `Map<id, name ?? id>`；`unmanaged`/`drift`/`invalid` 返回空 Map，避免把未接管文件里的同名条目标成「由 m-pi 管理」。

- [ ] **Step 5: 写客户端 store 测试**

```ts
it("setModel 在收到 modelState 前不更新；失败保留旧值", async () => {
  const store = createSessionStore({ createSocket: () => fakeSocket });
  const pending = store.getState().setModel("s1", "relay", "m1");
  expect(store.getState().modelStates.get("s1")?.current?.modelId).not.toBe("m1");
  fakeSocket.emit({ type: "modelState", sessionId: "s1", requestId: "r1",
    state: { models: [], current: { provider: "relay", modelId: "m1" }, thinkingLevels: [], currentThinkingLevel: null } });
  await expect(pending).resolves.toMatchObject({ current: { modelId: "m1" } });
});
```

- [ ] **Step 6: 实现 store**

- `modelStates: Map<string, ModelState>`；`loadModelState` 调 `fetchModelState` 并写入。
- 回执里的 `state` 可能不含 `providers`（hub 直接读 manager）；写入 map 时合并上一次的 `providers`，避免切模型后分组消失。
- `setModel`/`setThinkingLevel` 生成 `requestId`，加入 `pendingModelRequests`，15 秒超时 reject；发 WS；收到 `modelState` 时更新 map、resolve；收到带 `requestId` 的 `error` 时 reject。
- 兼容：如果连接未打开，直接 reject（不用旧 fire-and-forget）。
- 保留旧的无 `requestId` 发送能力？不需要；服务端可选，客户端总是带。

- [ ] **Step 7: 运行通过并提交**

Run: `npx vitest run tests/ws-model-state.test.ts tests/client/model-store.test.ts tests/session-model-state.test.ts`
Expected: PASS。

```bash
git add src/shared/ws.ts src/server/ws/hub.ts src/server/routes/sessions.ts src/server/providers/service.ts client/src/store/session.ts client/src/lib/api.ts tests/ws-model-state.test.ts tests/client/model-store.test.ts
git commit -m "feat: acknowledge model switches and share model state"
```

---

### Task 14: 两栏模型选择器

**Files:**
- Rewrite: `client/src/components/ModelPicker.tsx`
- Create: `client/src/components/model-picker/ModelList.tsx`
- Create: `client/src/components/model-picker/ThinkingLevelList.tsx`
- Modify: `client/src/components/Composer.tsx`
- Modify: `client/src/components/SessionHeader.tsx`
- Modify: `client/src/components/AppShell.tsx`
- Test: `tests/client/model-picker.test.tsx`

**Interfaces:**
- Produces: `ModelPicker({ sessionId, anchor, onClose })`：锚定浮层，不再全屏遮罩；`anchor: { top: number; left: number; width: number; height: number }`（来自按钮 `getBoundingClientRect()`）。
- Consumes: `useSessionStore` 的 `modelStates`、`loadModelState`、`setModel`、`setThinkingLevel`。
- Consumes: `ModelState.providers` 分组；`ModelOption.thinkingLevelMap` 推导级别。
- 当前模型不在 `state.models` 时，列表顶部渲染一行「当前模型不可用（provider/modelId）」并允许改选；chip 保留原值并加警告色。

- [ ] **Step 1: 写选择器测试**

```tsx
it("按供应商分组、显示前缀、选中模型后切思考级别；失败保留旧值", async () => {
  // modelStates 预置两个 provider 的模型；渲染 ModelPicker
  expect(screen.getByText("relay/m1")).toBeInTheDocument();
  await userEvent.click(screen.getByText("relay/m1"));
  await userEvent.click(screen.getByText("high"));
  expect(setModel).toHaveBeenCalledWith("s1", "relay", "m1");
  expect(setThinkingLevel).toHaveBeenCalledWith("s1", "high");
});

it("setModel 拒绝时 chip 不变并显示错误", async () => {
  setModel.mockRejectedValue(new Error("模型不可用"));
  // 选择 m1 后，旧 current 仍显示，错误可见
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/client/model-picker.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现 ModelList**

- 搜索框 + 过滤（provider id/name、model id/name）。
- 分组标题：`providers` 里的 name/id；自定义在前，外部按 id。
- 行：`provider/modelId` 主文本、`label` 副文本、上下文/推理弱化信息；当前项打勾。
- 键盘：↑/↓、Enter、Esc；搜索输入自动聚焦。

- [ ] **Step 4: 实现 ThinkingLevelList**

- 输入：`model: ModelOption`、`levels: string[]`、`current`、`onSelect`。
- 级别来源：`model.thinkingLevelMap` 推导；当前模型优先用 `ModelState.thinkingLevels`。
- 非推理模型：显示「不支持思考」。
- 键盘：←/→ 切栏，Enter 应用。

- [ ] **Step 5: 实现浮层与 chip**

- `Composer` 的 chip 从 `useSessionStore.modelStates.get(sessionId)` 读，不再自己 `fetchModelState`；保留 `loadModelState` 测试注入参数。
- 点击 chip 把按钮的 `getBoundingClientRect()` 传给 `ModelPicker` 作为 `anchor`；浮层 `position: absolute/fixed` 锚在 chip 上方，不遮输入框。
- `SessionHeader` 的「模型」按钮打开同一个浮层，锚在按钮下方。
- 点外部/Esc 关闭。
- `AppShell` 移除 `modelPickerOpen` 的全屏遮罩，改为渲染 `<ModelPicker sessionId anchor onClose />`。
- 移动端（`window.innerWidth < 768`）退化为单栏：先模型，选中后切到级别列表。

- [ ] **Step 6: 运行通过并提交**

Run: `npx vitest run tests/client/model-picker.test.tsx tests/client/composer.test.tsx`
Expected: PASS。

```bash
git add client/src/components/ModelPicker.tsx client/src/components/model-picker client/src/components/Composer.tsx client/src/components/SessionHeader.tsx client/src/components/AppShell.tsx tests/client/model-picker.test.tsx
git commit -m "feat: replace model dialog with two-column popover"
```

---

### Task 15: 新会话默认模型（A+C）

**Files:**
- Modify: `src/server/config.ts`（Task 2 已加类型）
- Modify: `src/server/routes/providers.ts` 或新建 `src/server/routes/settings.ts`
- Modify: `src/server/sessions/manager.ts:763-800`
- Modify: `client/src/lib/api.ts`
- Modify: `client/src/components/ModelPicker.tsx`
- Test: `tests/new-session-default.test.ts`, `tests/client/model-picker-default.test.tsx`

**Interfaces:**
- Produces: `GET /api/settings/new-session-default` → `NewSessionDefaults | null`。
- Produces: `PUT /api/settings/new-session-default` body `NewSessionDefaults | null`。
- Produces: `manager.create({ projectPath, title?, defaults?: NewSessionDefaults })`；`SessionManager.create` 签名加可选 `defaults`。
- Produces: `spawnPi` 启动参数追加 `--provider`/`--model`/`--thinking`。
- Produces: `AppDeps.configPath?: string`（默认 `defaultConfigPath()`；测试注入临时路径），用于把默认值写回 `~/.config/m-pi/config.json`。

- [ ] **Step 1: 写配置 API 测试**

```ts
it("读写/清除 newSessionDefaults", async () => {
  const cookie = await login(app);
  await app.inject({ method: "PUT", url: "/api/settings/new-session-default",
    headers: { cookie, origin: "http://127.0.0.1:8787" },
    payload: { provider: "relay", modelId: "m1", thinkingLevel: "high" } });
  const res = await app.inject({ method: "GET", url: "/api/settings/new-session-default", headers: { cookie } });
  expect(res.json()).toEqual({ provider: "relay", modelId: "m1", thinkingLevel: "high" });

  await app.inject({ method: "PUT", url: "/api/settings/new-session-default",
    headers: { cookie, origin: "http://127.0.0.1:8787" }, payload: null });
  expect((await app.inject({ method: "GET", url: "/api/settings/new-session-default", headers: { cookie } })).json()).toBeNull();
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/new-session-default.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现配置读写**

- 路由校验 body；调 `loadConfig(configPath)`、更新 `newSessionDefaults`、`saveConfig`；同时更新内存里的 `deps.config.newSessionDefaults`。
- 用 `AppDeps.configPath`（默认 `defaultConfigPath()`）读写 `~/.config/m-pi/config.json`，同时更新 `deps.config.newSessionDefaults` 的内存值；`saveConfig` 已做原子写与 0600 权限。

- [ ] **Step 4: 实现 create 参数**

`manager.create` 在构造 `sessionArgs` 时：

```ts
const defaults = input.defaults ?? config.newSessionDefaults ?? null;
const defaultArgs = defaults === null ? [] : [
  "--provider", defaults.provider,
  "--model", defaults.modelId,
  ...(defaults.thinkingLevel ? ["--thinking", defaults.thinkingLevel] : []),
];
```

先带默认启动；`create` 已经在 `startProcess` 后 `await readState(proc.client)`，所以 pi 拒绝默认模型会抛错。捕获后：`closePi`、保留 `sessions` 里的 session 对象，重试不带默认的启动；第二次失败才 `sessions.delete` 并抛出。重试成功后在 `state.error` 写「默认模型不可用，已回退 pi 默认」，并在返回的 `SessionSummary.lastError` 里带上同一句，UI 在会话头部显示。

- [ ] **Step 5: 写回退测试**

```ts
it("默认模型不可用时仍创建会话并提示", async () => {
  const session = await manager.create({ projectPath, defaults: { provider: "gone", modelId: "m0" } });
  expect(session.id).toBeTruthy();
  expect(manager.getSnapshot(session.id)?.state.error).toContain("默认模型");
});
```

用假 pi 场景让第一次带 `--provider/--model` 的启动失败、第二次成功（或在 `launcher` 层模拟）。

- [ ] **Step 6: UI 与提交**

- `ModelPicker` 底部加「设为新会话默认」「跟随 pi 默认」；当前默认项打星。
- 调用 `setNewSessionDefault`；成功后更新本地 default 状态。
- 测试：点击后 PUT 收到正确 body；清除发 `null`。

Run: `npx vitest run tests/new-session-default.test.ts tests/client/model-picker-default.test.tsx`
Expected: PASS。

```bash
git add src/server/config.ts src/server/routes src/server/sessions/manager.ts client/src/lib/api.ts client/src/components/ModelPicker.tsx tests/new-session-default.test.ts tests/client/model-picker-default.test.tsx
git commit -m "feat: add m-pi new-session default model"
```

---

### Task 16: 端到端、文档回写与真实冒烟

**Files:**
- Modify: `e2e/server.ts`
- Create: `e2e/providers.spec.ts`
- Modify: `docs/superpowers/specs/2026-11-22-m-pi-goals.md`（能力版图）
- Modify: `AGENTS.md`（新增命令，如有）
- Test: `e2e/providers.spec.ts`

**Interfaces:**
- Consumes: 前面所有任务的 API 与 UI。
- Produces: 可重复的 e2e 流程与文档状态。

- [ ] **Step 1: 扩展 e2e 假上游**

`e2e/server.ts` 里另起一个 `node:http` 服务，固定端口 `4174`（与 m-pi 的 4173 分开，避免 auth 拦截）：
- `GET /v1/models` → `{ data: [{ id: "e2e-model" }] }`。
- `POST /v1/chat/completions` → `{ choices: [{ message: { content: "你好！" } }] }`。
- 在测试配置里把 `piAgentDir` 指向临时目录，`models.json` 初始不存在。
- spec 里用 `const UPSTREAM = "http://127.0.0.1:4174"`。

- [ ] **Step 2: 写 e2e 流程**

```ts
test("供应商设置：创建、拉取、保存、测试、切模型", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "创建配置" }).click();
  await page.getByRole("button", { name: "添加供应商" }).click();
  await page.getByLabel("名称").fill("E2E Relay");
  await page.getByLabel("Base URL").fill(`${UPSTREAM}/v1`);
  await page.getByRole("button", { name: "获取模型列表" }).click();
  await page.getByRole("checkbox", { name: "e2e-model" }).check();
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText(/已保存/)).toBeVisible();

  await page.getByRole("button", { name: "测试" }).first().click();
  await page.getByRole("button", { name: "确认测试" }).click();
  await expect(page.getByText("你好！")).toBeVisible();

  await page.getByRole("button", { name: "← 返回会话" }).click();
  // 假 pi 的 get_available_models 需返回 e2e 模型，见 Step 3
  await page.getByTestId("composer-model").click();
  await expect(page.getByText("e2e-relay/e2e-model")).toBeVisible();
});
```

- [ ] **Step 3: 更新假 pi 场景**

`e2e/server.ts` 的 `get_available_models` 返回：
- 原有的 anthropic/openai 模型；
- 读取测试临时 `models.json` 里的供应商和模型（或直接写死 `e2e-relay/e2e-model`，与保存后的期望一致）。
建议直接写死一个 `e2e-relay` 模型，避免 e2e 依赖文件解析。

- [ ] **Step 4: 运行 e2e**

Run: `npm run test:e2e`
Expected: 全部 PASS（含原有用例）。

- [ ] **Step 5: 文档回写**

- `docs/superpowers/specs/2026-11-22-m-pi-goals.md` 的 V2 能力版图：把「设置 / provider 管理」标记为「已实现（供应商设置 + 模型选择器）」；注明扩展供应商只读、`settings.json` 不写、新会话默认存 m-pi 配置。
- `AGENTS.md`：若新增脚本/命令再更新；否则只更新目录说明里的 `src/server/providers/`。
- 在 spec 末尾补「实现记录」链接到本 plan。

- [ ] **Step 6: 真实 pi 冒烟（手工）**

在真实 CLIProxyAPI 环境：
1. 打开设置 → 创建配置 → 添加供应商（`http://127.0.0.1:8317/v1`）。
2. 拉取 `/v1/models`，勾选一个，保存，确认回读成功。
3. 点「测试」，确认返回。
4. 返回会话，切模型，确认 chip 更新。
5. 设为新会话默认，新建会话，确认使用该默认。
6. 重启 m-pi/pi 后确认 `get_available_models` 仍加载带 `$m-pi` 标记的文件（pi 升级后也跑这一条）。
7. 重开设置页，确认来源徽章仍在（从 state 文件读，不从 `models.json` 读）。

记录结果到 `docs/acceptance.md` 或 plan 末尾。

- [ ] **Step 7: 提交**

```bash
git add e2e/server.ts e2e/providers.spec.ts docs/superpowers/specs/2026-11-22-m-pi-goals.md AGENTS.md docs/acceptance.md
git commit -m "test: cover provider settings and model picker end to end"
```

---

## 自检记录

- **Spec 覆盖**：设置外壳（Task 9）、列表/详情（9/10）、接管（5/6/10）、备份/还原（4/5）、保存回读（6）、来源徽章持久化（3/6/9/10）、拉取模型（11）、三层来源（11）、测试模型（12）、模型选择器逻辑（13/14）、新会话默认（15）、e2e 与 `$m-pi` 标记复查（16）。
- **类型一致性**：`ProviderConfig`/`ProviderModel`/`FetchedModel`/`ProviderSources`/`ModelProviderInfo` 在 Task 3 定义，后续任务只引用；`SaveResult` 在 Task 6 定义，Task 8/9 使用；`ModelState.providers` 在 Task 13 定义，Task 14 使用；`TakeoverPreview` 在 Task 5 定义，Task 10 使用。
- **Review Focus 对应**：1 → Task 5；2 → Task 6/11；3 → Task 6；4 → Task 13/14；5 → Task 15。
- **已知取舍**：`POST /api/providers/reconnect-sessions` 仍是 P1；v1 只列出受影响会话并提示「新会话生效」，不自动杀运行中的会话。
