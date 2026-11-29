import { useEffect, useState, type FormEvent } from "react";
import type {
  ModelCost,
  ProviderApi,
  ProviderConfig,
  ProviderModel,
  ProviderSources,
  SourceField,
  SourceKind,
} from "@shared/providers.js";
import { AdvancedJson } from "./AdvancedJson.js";
import {
  ModelRow,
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
const SOURCE_FIELDS: readonly SourceField[] = [
  "contextWindow",
  "maxTokens",
  "input",
  "reasoning",
  "cost",
];

export interface ProviderFormProps {
  initial: ProviderConfig | null;
  /** 逐字段来源，按供应商/模型标识索引。 */
  sources?: ProviderSources;
  reservedIds: ReadonlySet<string>;
  existingIds: ReadonlySet<string>;
  onSave(provider: ProviderConfig, sources: ProviderSources): Promise<void>;
  onCancel(): void;
  onDelete?(): Promise<void>;
  /** 编辑中的草稿，供 drift 覆盖时带上未保存修改。 */
  onDraftChange?(provider: ProviderConfig, sources: ProviderSources): void;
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
  if (text.trim() === "") return 0;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function buildCost(draft: ModelDraft): ModelCost | undefined {
  const values = [
    draft.cost.input,
    draft.cost.output,
    draft.cost.cacheRead,
    draft.cost.cacheWrite,
  ];
  if (values.every((value) => value.trim() === "")) return undefined;
  return {
    input: parsePrice(draft.cost.input),
    output: parsePrice(draft.cost.output),
    cacheRead: parsePrice(draft.cost.cacheRead),
    cacheWrite: parsePrice(draft.cost.cacheWrite),
  };
}

function toProviderModel(draft: ModelDraft): ProviderModel {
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

function buildSources(
  providerId: string,
  drafts: ModelDraft[],
  base: ProviderSources[string] | undefined,
): ProviderSources {
  const perModel: ProviderSources[string] = {};
  for (const draft of drafts) {
    const previous = base?.[draft.originalId ?? draft.id] ?? {};
    const fields: Partial<Record<SourceField, SourceKind>> = {};
    for (const field of SOURCE_FIELDS) {
      const kind = draft.manual[field] === true ? "manual" : previous[field];
      if (kind !== undefined) fields[field] = kind;
    }
    if (Object.keys(fields).length > 0) perModel[draft.id] = fields;
  }
  if (Object.keys(perModel).length === 0) return {};
  return { [providerId]: perModel };
}

export function ProviderForm({
  initial,
  sources,
  reservedIds,
  existingIds,
  onSave,
  onCancel,
  onDelete,
  onDraftChange,
}: ProviderFormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [id, setId] = useState(initial?.id ?? "");
  const [idTouched, setIdTouched] = useState(initial !== null);
  const [api, setApi] = useState<ProviderApi>(initial?.api ?? "openai-completions");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(initial?.apiKey ?? "");
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelDraft[]>(
    () => initial?.models.map(toModelDraft) ?? [],
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [providerAdvanced, setProviderAdvanced] = useState<Record<string, unknown>>(
    initial?.advanced ?? {},
  );
  const [newModelId, setNewModelId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [idUnlocked, setIdUnlocked] = useState(initial === null);
  const [confirmUnlock, setConfirmUnlock] = useState(false);

  const idIssue = ((): string | null => {
    if (id === "") return "标识不能为空";
    if (!PROVIDER_ID_PATTERN.test(id)) {
      return "标识只能包含小写字母、数字、点、下划线和连字符，且必须以字母或数字开头";
    }
    if (reservedIds.has(id)) return "该标识已被内置或扩展供应商占用";
    if (id !== initial?.id && existingIds.has(id)) return "已存在同名供应商";
    return null;
  })();

  const providerSources = sources?.[initial?.id ?? ""];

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

  function buildProvider(): ProviderConfig {
    const provider: ProviderConfig = {
      id: id.trim(),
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
    if (saving || idIssue !== null) return;
    setSaving(true);
    setError(null);
    try {
      const provider = buildProvider();
      await onSave(provider, buildSources(provider.id, models, providerSources));
    } catch (submitError) {
      setError(messageOf(submitError));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (onDelete === undefined) return;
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
    onDraftChange?.(buildProvider(), buildSources(id.trim(), models, providerSources));
    // 草稿回调只随表单值变化触发；回调本身的变化不重置草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, id, api, baseUrl, apiKey, models, providerAdvanced]);

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4 p-4">
      <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
        <label htmlFor="provider-name" className="text-xs text-neutral-400">
          名称
        </label>
        <input
          id="provider-name"
          value={name}
          onChange={(event) => handleName(event.target.value)}
          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-sm text-neutral-200 outline-none focus:border-neutral-500"
        />
      </div>

      <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-start gap-2">
        <label htmlFor="provider-id" className="pt-1 text-xs text-neutral-400">
          标识
        </label>
        <div>
          <input
            id="provider-id"
            value={id}
            disabled={!idUnlocked}
            onChange={(event) => handleId(event.target.value)}
            className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-sm text-neutral-200 outline-none focus:border-neutral-500 disabled:cursor-not-allowed disabled:opacity-60"
          />
          {idIssue === null ? null : (
            <p role="alert" className="mt-1 text-xs text-red-300">
              {idIssue}
            </p>
          )}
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
        </div>
      </div>

      <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
        <label htmlFor="provider-api" className="text-xs text-neutral-400">
          协议
        </label>
        <select
          id="provider-api"
          value={api}
          onChange={(event) => setApi(event.target.value as ProviderApi)}
          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-sm text-neutral-200 outline-none focus:border-neutral-500"
        >
          {PROVIDER_APIS.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
        <label htmlFor="provider-base-url" className="text-xs text-neutral-400">
          Base URL
        </label>
        <input
          id="provider-base-url"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="https://api.example.com/v1"
          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-sm text-neutral-200 outline-none focus:border-neutral-500"
        />
      </div>

      <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
        <label htmlFor="provider-api-key" className="text-xs text-neutral-400">
          API Key
        </label>
        <div className="flex gap-2">
          <input
            id="provider-api-key"
            type={showKey ? "text" : "password"}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-sm text-neutral-200 outline-none focus:border-neutral-500"
          />
          <button
            type="button"
            onClick={() => setShowKey((value) => !value)}
            className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800"
          >
            {showKey ? "隐藏" : "显示"}
          </button>
        </div>
      </div>

      <fieldset>
        <legend className="text-xs font-medium text-neutral-400">模型</legend>
        {models.length === 0 ? (
          <p className="mt-2 text-sm text-neutral-500">还没有配置模型。</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {models.map((draft, index) => (
              <ModelRow
                key={draft.key}
                index={index}
                draft={draft}
                sources={providerSources?.[draft.originalId ?? draft.id]}
                expanded={expanded.has(draft.key)}
                onToggle={() => toggleModel(draft.key)}
                onChange={(next) => updateModel(draft.key, next)}
                onRemove={() => removeModel(draft.key)}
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
            className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-200 outline-none focus:border-neutral-500"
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
      />

      {error === null ? null : (
        <p role="alert" className="rounded border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-200">
          {error}
        </p>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-neutral-800 pt-3">
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={saving || idIssue !== null}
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
          <div role="alertdialog" className="flex items-center gap-2 text-xs text-red-200">
            <span>确认删除供应商「{initial.id}」？删除前会先备份。</span>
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
    </form>
  );
}
