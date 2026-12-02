import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { MODEL_COST_FIELDS } from "@shared/providers.js";
import type {
  FetchedModel,
  FetchModelsRequest,
  ModelCost,
  ProviderApi,
  ProviderConfig,
  ProviderModel,
  ProviderSources,
  SaveResult,
  SourceField,
  SourceKind,
} from "@shared/providers.js";
import { fetchProviderModels } from "../../lib/api.js";
import { AdvancedJson } from "./AdvancedJson.js";
import {
  ModelRow,
  fetchedThinkingLevelMap,
  newDraftKey,
  toModelDraft,
  type ModelDraft,
} from "./ModelRow.js";
import { slugifyProviderName } from "./slug.js";

export const PROVIDER_APIS: readonly ProviderApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "azure-openai-responses",
];

export const PROVIDER_ADVANCED_FORBIDDEN = [
  "name",
  "api",
  "baseUrl",
  "apiKey",
  "models",
] as const;

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PROVIDER_INPUT = "min-w-0 rounded border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-2 py-1 text-sm text-[var(--mpi-text)] outline-none focus:border-[var(--mpi-focus)]";
const SOURCE_FIELDS: readonly SourceField[] = [
  "contextWindow",
  "maxTokens",
  "input",
  "reasoning",
  "thinkingLevelMap",
  ...MODEL_COST_FIELDS.map((field) => `cost.${field}` as const),
];

export interface ProviderFormProps {
  initial: ProviderConfig | null;
  narrow?: boolean;
  /** 逐字段来源，按供应商/模型标识索引。 */
  sources?: ProviderSources;
  reservedIds: ReadonlySet<string>;
  existingIds: ReadonlySet<string>;
  /** 测试注入：拉取模型列表；缺省调用真实 HTTP API。 */
  fetchModels?(
    request: FetchModelsRequest,
  ): Promise<{ models: FetchedModel[]; warnings: string[] }>;
  onSave(provider: ProviderConfig, sources: ProviderSources): Promise<SaveResult | void>;
  onCancel(): void;
  onDelete?(): Promise<void>;
  /** 编辑中的草稿，供 drift 覆盖时带上未保存修改。 */
  onDraftChange?(provider: ProviderConfig, sources: ProviderSources, jsonValid: boolean): void;
}

export function providerIdIssue(
  id: string,
  reservedIds: ReadonlySet<string>,
  existingIds: ReadonlySet<string>,
  initialId?: string,
): string | null {
  if (id === "") return "标识不能为空";
  if (!PROVIDER_ID_PATTERN.test(id)) {
    return "标识只能包含小写字母、数字、点、下划线和连字符，且必须以字母或数字开头";
  }
  if (reservedIds.has(id)) return "该标识已被内置或扩展供应商占用";
  if (id !== initialId && existingIds.has(id)) return "已存在同名供应商";
  return null;
}

export function ProviderTextField({
  label, value, onChange, mono = false, disabled, placeholder, issue, children,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  mono?: boolean;
  disabled?: boolean;
  placeholder?: string;
  issue?: string | null;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-2 sm:grid-cols-[8rem_minmax(0,1fr)]">
      <label htmlFor={id} className="pt-1 text-xs text-[var(--mpi-muted)]">{label}</label>
      <div className="min-w-0">
        <input
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          aria-invalid={issue ? true : undefined}
          aria-describedby={issue ? `${id}-issue` : undefined}
          className={`${PROVIDER_INPUT} w-full disabled:cursor-not-allowed disabled:opacity-60 ${mono ? "font-mono" : ""}`}
        />
        {issue ? <p id={`${id}-issue`} role="alert" className="mt-1 text-xs text-red-300">{issue}</p> : null}
        {children}
      </div>
    </div>
  );
}

export function ProviderApiKeyField({
  value, onChange, disabled,
}: {
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const id = useId();
  const [showKey, setShowKey] = useState(false);
  return (
    <div className="grid min-w-0 grid-cols-1 items-center gap-2 sm:grid-cols-[8rem_minmax(0,1fr)]">
      <label htmlFor={id} className="text-xs text-[var(--mpi-muted)]">API Key</label>
      <div className="flex min-w-0 gap-2">
        <input
          id={id}
          type={showKey ? "text" : "password"}
          autoComplete="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          className={`${PROVIDER_INPUT} flex-1 font-mono`}
        />
        <button
          type="button"
          onClick={() => setShowKey((current) => !current)}
          aria-pressed={showKey}
          className="shrink-0 rounded border border-[var(--mpi-border)] px-2 py-0.5 text-xs text-[var(--mpi-text)] hover:bg-[var(--mpi-hover)]"
        >
          {showKey ? "隐藏" : "显示"}
        </button>
      </div>
    </div>
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "保存失败";
}

function parseInteger(text: string): number | undefined {
  if (text.trim() === "") return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  return Math.trunc(value);
}

function parsePrice(text: string): number {
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function buildCost(draft: ModelDraft): ModelCost | undefined {
  const cost: ModelCost = {};
  for (const field of MODEL_COST_FIELDS) {
    const value = draft.cost[field];
    if (value.trim() !== "") cost[field] = parsePrice(value);
  }
  return Object.keys(cost).length > 0 ? cost : undefined;
}

export function toProviderModel(draft: ModelDraft): ProviderModel {
  const model: ProviderModel = { id: draft.id.trim() };
  if (draft.name.trim() !== "") model.name = draft.name.trim();
  if (draft.reasoning || draft.reasoningWasDefined) model.reasoning = draft.reasoning;

  const input: Array<"text" | "image"> = [];
  if (draft.inputText) input.push("text");
  if (draft.inputImage) input.push("image");
  if (input.length > 0) model.input = input;

  const contextWindow = parseInteger(draft.contextWindow);
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const maxTokens = parseInteger(draft.maxTokens);
  if (maxTokens !== undefined) model.maxTokens = maxTokens;

  const cost = buildCost(draft);
  if (cost !== undefined) model.cost = cost;

  if (Object.keys(draft.thinkingLevelMap).length > 0) {
    model.thinkingLevelMap = draft.thinkingLevelMap as Record<string, string | null>;
  }
  if (Object.keys(draft.advanced).length > 0) model.advanced = draft.advanced;
  return model;
}

export function buildSources(
  providerId: string,
  drafts: ModelDraft[],
  base: ProviderSources[string] | undefined,
): ProviderSources {
  const perModel: ProviderSources[string] = {};
  for (const draft of drafts) {
    // 优先当前 id（拉取预填按新 id 记录），再回退到已保存的原始 id。
    const previous = base?.[draft.id] ?? base?.[draft.originalId ?? draft.id] ?? {};
    const fields: Partial<Record<SourceField, SourceKind>> = {};
    for (const field of SOURCE_FIELDS) {
      const costField = MODEL_COST_FIELDS.find((component) => field === `cost.${component}`);
      if (costField !== undefined && draft.cost[costField].trim() === "") continue;
      if (field === "thinkingLevelMap" && Object.keys(draft.thinkingLevelMap).length === 0) continue;
      const kind = draft.manual[field] === true ? "manual" : previous[field] ?? (costField === undefined ? undefined : previous.cost);
      if (kind !== undefined) fields[field] = kind;
    }
    if (Object.keys(fields).length > 0) perModel[draft.id] = fields;
  }
  if (Object.keys(perModel).length === 0) return {};
  return { [providerId]: perModel };
}

export function ProviderForm({
  initial,
  narrow = false,
  sources,
  reservedIds,
  existingIds,
  fetchModels,
  onSave,
  onCancel,
  onDelete,
  onDraftChange,
}: ProviderFormProps) {
  const seed = initial;
  const [name, setName] = useState(seed?.name ?? "");
  const [id, setId] = useState(seed?.id ?? "");
  const [idTouched, setIdTouched] = useState(seed !== null);
  const [api, setApi] = useState<ProviderApi>(seed?.api ?? "openai-completions");
  const [baseUrl, setBaseUrl] = useState(seed?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(seed?.apiKey ?? "");
  const [models, setModels] = useState<ModelDraft[]>(
    () => seed?.models.map(toModelDraft) ?? [],
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [providerAdvanced, setProviderAdvanced] = useState<Record<string, unknown>>(
    seed?.advanced ?? {},
  );
  const [newModelId, setNewModelId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerJsonValid, setProviderJsonValid] = useState(true);
  const [modelJsonValidity, setModelJsonValidity] = useState<Record<string, boolean>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [idUnlocked, setIdUnlocked] = useState(initial === null);
  const [confirmUnlock, setConfirmUnlock] = useState(false);

  // 拉取模型列表：候选、选中状态与逐字段预填来源（按草稿 key 索引）。
  const [candidates, setCandidates] = useState<FetchedModel[] | null>(null);
  const [selectedCandidates, setSelectedCandidates] = useState<Set<string>>(new Set());
  const [addedByFetch, setAddedByFetch] = useState<Set<string>>(new Set());
  const [localSources, setLocalSources] = useState<
    Record<string, Partial<Record<SourceField, SourceKind>>>
  >({});
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchWarnings, setFetchWarnings] = useState<string[]>([]);
  const [keyPrompt, setKeyPrompt] = useState(false);
  const [temporaryKey, setTemporaryKey] = useState("");

  const idIssue = providerIdIssue(id, reservedIds, existingIds, initial?.id);
  const providerSources = sources?.[initial?.id ?? ""];
  const jsonValid = providerJsonValid
    && Object.values(modelJsonValidity).every((valid) => valid);

  function handleModelValidity(key: string, valid: boolean): void {
    setModelJsonValidity((current) =>
      (current[key] === valid ? current : { ...current, [key]: valid }));
  }

  function handleName(next: string): void {
    setName(next);
    if (!idTouched) setId(slugifyProviderName(next));
  }

  function handleId(next: string): void {
    setId(next);
    setIdTouched(true);
  }

  function updateModel(key: string, next: ModelDraft): void {
    setModels((current) => current.map((draft) => (draft.key === key ? next : draft)));
  }

  function removeModel(key: string): void {
    setModels((current) => current.filter((draft) => draft.key !== key));
    // 被删除的行不再有输入框，遗留的 false 会让保存永远不可用。
    setModelJsonValidity((current) => {
      if (!Object.hasOwn(current, key)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    setExpanded((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function addModel(): void {
    const modelId = newModelId.trim();
    if (modelId === "") return;
    const draft: ModelDraft = {
      key: newDraftKey(),
      id: modelId,
      name: "",
      contextWindow: "",
      maxTokens: "",
      inputText: false,
      inputImage: false,
      reasoning: false,
      reasoningWasDefined: false,
      cost: { input: "", output: "", cacheRead: "", cacheWrite: "" },
      thinkingLevelMap: {},
      advanced: {},
      manual: {},
    };
    setModels((current) => [...current, draft]);
    setExpanded((current) => new Set(current).add(draft.key));
    setNewModelId("");
  }

  function toggleModel(key: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** 已保存来源 + 本次拉取预填来源；手改状态由 ModelRow 的 manual 覆盖。 */
  function sourcesForDraft(draft: ModelDraft): Partial<Record<SourceField, SourceKind>> {
    const saved = providerSources?.[draft.originalId ?? draft.id]
      ?? providerSources?.[draft.id]
      ?? {};
    return { ...saved, ...(localSources[draft.key] ?? {}) };
  }

  /** 保存时按当前 id 汇总来源，供 buildSources 查已保存/预填值。 */
  function mergedSourcesForSave(): ProviderSources[string] {
    const base: ProviderSources[string] = {};
    for (const draft of models) {
      const saved = providerSources?.[draft.originalId ?? draft.id]
        ?? providerSources?.[draft.id]
        ?? {};
      base[draft.id] = { ...saved, ...(localSources[draft.key] ?? {}) };
    }
    return base;
  }

  function recordSources(
    key: string,
    fields: Partial<Record<SourceField, SourceKind>>,
  ): void {
    if (Object.keys(fields).length === 0) return;
    setLocalSources((current) => ({
      ...current,
      [key]: { ...(current[key] ?? {}), ...fields },
    }));
  }

  function sourceOf(
    candidate: FetchedModel,
    field: SourceField,
  ): SourceKind {
    return candidate.sources?.[field] ?? candidate.source;
  }

  /** 勾选候选：新模型直接创建并预填；已有模型只补空字段，不覆盖手填内容。 */
  function applyCandidate(candidate: FetchedModel): void {
    const existing = models.find((draft) => draft.id === candidate.id);
    if (existing === undefined) {
      const draft: ModelDraft = {
        ...toModelDraft(candidate),
        originalId: undefined,
        key: newDraftKey(),
      };
      setModels((current) => [...current, draft]);
      setAddedByFetch((current) => new Set(current).add(candidate.id));
      setLocalSources((current) => ({
        ...current,
        [draft.key]: { ...(candidate.sources ?? {}) },
      }));
      setExpanded((current) => new Set(current).add(draft.key));
      return;
    }

    const next: ModelDraft = { ...existing, cost: { ...existing.cost } };
    const filled: Partial<Record<SourceField, SourceKind>> = {};
    if (next.name.trim() === "" && candidate.name !== undefined) {
      next.name = candidate.name;
    }
    if (next.contextWindow === "" && candidate.contextWindow !== undefined) {
      next.contextWindow = String(candidate.contextWindow);
      filled.contextWindow = sourceOf(candidate, "contextWindow");
    }
    if (next.maxTokens === "" && candidate.maxTokens !== undefined) {
      next.maxTokens = String(candidate.maxTokens);
      filled.maxTokens = sourceOf(candidate, "maxTokens");
    }
    if (!next.inputText && !next.inputImage && candidate.input !== undefined) {
      next.inputText = candidate.input.includes("text");
      next.inputImage = candidate.input.includes("image");
      filled.input = sourceOf(candidate, "input");
    }
    if (!next.reasoningWasDefined && candidate.reasoning !== undefined) {
      next.reasoning = candidate.reasoning;
      next.reasoningWasDefined = true;
      filled.reasoning = sourceOf(candidate, "reasoning");
    }
    for (const field of MODEL_COST_FIELDS) {
      const price = candidate.cost?.[field];
      if (next.cost[field].trim() !== "" || price === undefined) continue;
      next.cost[field] = String(price);
      filled[`cost.${field}`] = candidate.sources?.[`cost.${field}`] ?? candidate.sources?.cost;
    }
    if (Object.keys(next.thinkingLevelMap).length === 0) {
      const map = fetchedThinkingLevelMap(candidate);
      if (Object.keys(map).length > 0) {
        next.thinkingLevelMap = map;
        filled.thinkingLevelMap = sourceOf(candidate, "thinkingLevelMap");
      }
    }
    setModels((current) =>
      current.map((draft) => (draft.key === existing.key ? next : draft)));
    recordSources(existing.key, filled);
  }

  function handleCandidateToggle(candidate: FetchedModel, checked: boolean): void {
    setSelectedCandidates((current) => {
      const next = new Set(current);
      if (checked) next.add(candidate.id);
      else next.delete(candidate.id);
      return next;
    });
    if (checked) {
      applyCandidate(candidate);
      return;
    }
    // 只移除由本次拉取新增的行；原本存在的模型保持不动。
    if (!addedByFetch.has(candidate.id)) return;
    const draft = models.find((item) => item.id === candidate.id);
    if (draft !== undefined) removeModel(draft.key);
    setAddedByFetch((current) => {
      const next = new Set(current);
      next.delete(candidate.id);
      return next;
    });
    if (draft !== undefined) {
      setLocalSources((current) => {
        const next = { ...current };
        delete next[draft.key];
        return next;
      });
    }
  }

  async function runFetch(keyOverride?: string): Promise<void> {
    setFetching(true);
    setFetchError(null);
    setFetchWarnings([]);
    try {
      const fetcher = fetchModels ?? fetchProviderModels;
      const effectiveKey = keyOverride ?? apiKey;
      const request: FetchModelsRequest = {
        api,
        baseUrl: baseUrl.trim(),
      };
      if (effectiveKey !== "") request.apiKey = effectiveKey;
      const result = await fetcher(request);
      setCandidates(result.models);
      setSelectedCandidates(new Set());
      setAddedByFetch(new Set());
      setFetchWarnings(result.warnings);
      setKeyPrompt(false);
      setTemporaryKey("");
    } catch (fetchFailure) {
      setFetchError(messageOf(fetchFailure));
    } finally {
      setFetching(false);
    }
  }

  function beginFetch(): void {
    // `!command` 不能执行：要求用户当场输入仅用于本次请求的明文 key。
    if (apiKey.trim().startsWith("!")) {
      setKeyPrompt(true);
      return;
    }
    void runFetch();
  }

  function buildProvider(): ProviderConfig {
    const provider: ProviderConfig = {
      id: id.trim(),
      kind: "custom",
      api,
      baseUrl: baseUrl.trim(),
      models: models.map(toProviderModel),
    };
    if (name.trim() !== "") provider.name = name.trim();
    if (apiKey !== "") provider.apiKey = apiKey;
    if (Object.keys(providerAdvanced).length > 0) provider.advanced = providerAdvanced;
    return provider;
  }

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (saving || idIssue !== null || !jsonValid) return;
    setSaving(true);
    setError(null);
    try {
      const provider = buildProvider();
      await onSave(provider, buildSources(provider.id, models, mergedSourcesForSave()));
    } catch (submitError) {
      setError(messageOf(submitError));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (onDelete === undefined || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onDelete();
    } catch (deleteError) {
      setError(messageOf(deleteError));
      setSaving(false);
    }
  }

  useEffect(() => {
    onDraftChange?.(buildProvider(), buildSources(id.trim(), models, mergedSourcesForSave()), jsonValid);
    // 草稿回调只随表单值变化触发；回调本身的变化不重置草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, id, api, baseUrl, apiKey, models, providerAdvanced, localSources, jsonValid]);

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4 p-4">
      <ProviderTextField label="名称" value={name} onChange={handleName} />
      <ProviderTextField label="标识" value={id} onChange={handleId} mono disabled={!idUnlocked} issue={idIssue}>
        {initial !== null && !idUnlocked && !confirmUnlock ? (
          <button
            type="button"
            onClick={() => setConfirmUnlock(true)}
            className="mt-1 rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800"
          >
            修改标识
          </button>
        ) : null}
        {confirmUnlock ? (
          <div
            role="alertdialog"
            className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-300"
          >
            <span>修改标识会让旧会话里的模型选择失效。确认继续？</span>
            <button
              type="button"
              onClick={() => {
                setIdUnlocked(true);
                setConfirmUnlock(false);
              }}
              className="rounded border border-amber-700 px-2 py-0.5 hover:bg-amber-950"
            >
              确认修改标识
            </button>
            <button
              type="button"
              onClick={() => setConfirmUnlock(false)}
              className="rounded border border-neutral-700 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
            >
              取消
            </button>
          </div>
        ) : null}
        {initial !== null && idUnlocked ? (
          <p className="mt-1 text-xs text-amber-300">
            修改标识会让旧会话里的模型选择失效。
          </p>
        ) : null}
      </ProviderTextField>

      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[8rem_minmax(0,1fr)]">
        <label htmlFor="provider-api" className="text-xs text-neutral-400">
          协议
        </label>
        <div>
          <select
            id="provider-api"
            value={api}
            onChange={(event) => setApi(event.target.value as ProviderApi)}
            className="max-w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-sm text-neutral-200 outline-none focus:border-neutral-500"
          >
            {PROVIDER_APIS.map((value) => (
              <option key={value} value={value}>
                {value === "openai-completions" ? value : `${value}（实验）`}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-neutral-500">
            只有 openai-completions 已在真实 CLIProxyAPI 上验证；其他协议为实验性适配。
          </p>
        </div>
      </div>

      <ProviderTextField label="Base URL" value={baseUrl} onChange={setBaseUrl} mono placeholder="https://api.example.com/v1" />
      <ProviderApiKeyField value={apiKey} onChange={setApiKey} />

      <fieldset className="min-w-0">
        <legend className="text-xs font-medium text-neutral-400">模型</legend>

        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={beginFetch}
            disabled={fetching}
            className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {fetching ? "获取中…" : "获取模型列表"}
          </button>
          <span className="text-[11px] text-neutral-500">
            从供应商拉取，缺失字段按 models.dev 目录与 pi 默认补齐。
          </span>
        </div>

        {fetchError === null ? null : (
          <p role="alert" className="mt-2 rounded border border-red-900 bg-red-950/60 px-2 py-1 text-xs text-red-200">
            {fetchError}
          </p>
        )}

        {fetchWarnings.length === 0 ? null : (
          <ul role="status" className="mt-2 space-y-1 rounded border border-amber-900 bg-amber-950/40 px-2 py-1 text-xs text-amber-200">
            {fetchWarnings.map((warning, index) => (
              <li key={`${index}:${warning}`} className="break-words">{warning}</li>
            ))}
          </ul>
        )}

        {candidates === null ? null : (
          <div className="mt-2 rounded border border-neutral-800 bg-neutral-900/60 px-2 py-2">
            <p className="text-xs text-neutral-400">
              候选模型（{candidates.length}）；勾选后按来源逐字段预填。
            </p>
            {candidates.length === 0 ? (
              <p className="mt-1 text-xs text-neutral-500">供应商没有返回模型。</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {candidates.map((candidate) => (
                  <li key={candidate.id}>
                    <label className="flex items-center gap-2 text-xs text-neutral-300">
                      <input
                        type="checkbox"
                        aria-label={`选择模型 ${candidate.id}`}
                        checked={selectedCandidates.has(candidate.id)}
                        onChange={(event) =>
                          handleCandidateToggle(candidate, event.target.checked)}
                      />
                      <span className="min-w-0 break-words font-mono">{candidate.id}</span>
                      {candidate.name === undefined || candidate.name === candidate.id ? null : (
                        <span className="min-w-0 break-words text-neutral-500">{candidate.name}</span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {models.length === 0 ? (
          <p className="mt-2 text-sm text-neutral-500">还没有配置模型。</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {models.map((draft, index) => (
              <ModelRow
                key={draft.key}
                index={index}
                draft={draft}
                sources={sourcesForDraft(draft)}
                expanded={expanded.has(draft.key)}
                onToggle={() => toggleModel(draft.key)}
                onChange={(next) => updateModel(draft.key, next)}
                onRemove={() => removeModel(draft.key)}
                onValidityChange={(valid) => handleModelValidity(draft.key, valid)}
              />
            ))}
          </ul>
        )}

        <div className="mt-3 flex items-center gap-2">
          <label htmlFor="provider-new-model" className="text-xs text-neutral-400">
            新模型 ID
          </label>
          <input
            id="provider-new-model"
            value={newModelId}
            onChange={(event) => setNewModelId(event.target.value)}
            className="min-w-0 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-200 outline-none focus:border-neutral-500"
          />
          <button
            type="button"
            onClick={addModel}
            className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
          >
            添加模型
          </button>
        </div>
      </fieldset>

      <AdvancedJson
        label="供应商高级 JSON"
        value={providerAdvanced}
        onChange={setProviderAdvanced}
        forbidden={PROVIDER_ADVANCED_FORBIDDEN}
        onValidityChange={setProviderJsonValid}
      />

      {jsonValid ? null : (
        <p role="alert" className="rounded border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-200">
          高级 JSON 有错误，请先修正再保存。
        </p>
      )}

      {error === null ? null : (
        <p role="alert" className="rounded border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-200">
          {error}
        </p>
      )}

      <div
        data-testid="provider-actions"
        className={`flex flex-wrap items-center justify-between gap-2 border-t ${narrow
          ? "sticky bottom-0 z-10 -mx-4 -mb-4 border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] [&_button]:min-h-11"
          : "border-neutral-800 pt-3"}`}
      >
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={saving || idIssue !== null || !jsonValid}
            className="rounded-md bg-neutral-200 px-3 py-1.5 text-sm font-medium text-neutral-900 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saving ? "写入并校验…" : "保存"}
          </button>
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-200 transition hover:bg-neutral-800 disabled:opacity-60"
          >
            取消
          </button>
        </div>

        {onDelete === undefined || initial === null ? null : confirmDelete ? (
          <div role="alertdialog" className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs text-red-200">
            <span className="min-w-0 wrap-anywhere">确认删除供应商「{initial.id}」？删除前会先备份。</span>
            <button
              type="button"
              onClick={() => void handleDelete()}
              disabled={saving}
              className="rounded border border-red-800 px-2 py-0.5 hover:bg-red-900 disabled:opacity-60"
            >
              确认删除
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded border border-neutral-700 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
            >
              放弃删除
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="rounded-md border border-red-900 px-3 py-1.5 text-sm text-red-300 transition hover:bg-red-950"
          >
            删除供应商
          </button>
        )}
      </div>

      {keyPrompt ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="provider-temp-key-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-lg border border-neutral-700 bg-neutral-900 p-4 shadow-xl">
            <h2 id="provider-temp-key-title" className="text-sm font-semibold text-neutral-100">
              需要临时 API Key
            </h2>
            <p className="mt-1 text-xs text-neutral-400">
              当前 Api Key 使用 !command 引用；出于安全考虑不会执行命令。
              请输入只在本次拉取使用的明文 Key，它不会被保存。
            </p>
            <label htmlFor="provider-temp-key" className="mt-3 block text-xs text-neutral-400">
              临时 API Key
            </label>
            <input
              id="provider-temp-key"
              type="password"
              value={temporaryKey}
              onChange={(event) => setTemporaryKey(event.target.value)}
              className="mt-1 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-sm text-neutral-200 outline-none focus:border-neutral-500"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setKeyPrompt(false);
                  setTemporaryKey("");
                }}
                className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
              >
                取消
              </button>
              <button
                type="button"
                disabled={temporaryKey.trim() === "" || fetching}
                onClick={() => void runFetch(temporaryKey.trim())}
                className="rounded border border-neutral-600 bg-neutral-200 px-2 py-1 text-xs font-medium text-neutral-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
              >
                使用临时 Key 获取
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </form>
  );
}
