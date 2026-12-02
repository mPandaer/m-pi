import { useEffect, useState, type FormEvent } from "react";
import type {
  FetchedModel,
  FetchModelsRequest,
  ProviderApi,
  ProviderConfig,
  ProviderSources,
  SaveResult,
} from "@shared/providers.js";
import { fetchProviderModels } from "../../lib/api.js";
import { ModelCandidates, toModelCandidate, type ModelCandidate } from "./ModelCandidates.js";
import {
  PROVIDER_APIS,
  ProviderApiKeyField,
  ProviderTextField,
  buildSources,
  providerIdIssue,
  toProviderModel,
} from "./ProviderForm.js";
import { slugifyProviderName } from "./slug.js";

export interface AddProviderFlowProps {
  reservedIds: ReadonlySet<string>;
  existingIds: ReadonlySet<string>;
  onSave(provider: ProviderConfig, sources: ProviderSources): Promise<SaveResult | void>;
  onCancel(): void;
  /** 测试注入 */
  parseConnection?(text: string): { baseUrl?: string; apiKey?: string; api?: ProviderApi };
  fetchModels?(request: FetchModelsRequest): Promise<{ models: FetchedModel[]; warnings: string[] }>;
}

type ParsedConnection = ReturnType<NonNullable<AddProviderFlowProps["parseConnection"]>>;

function parseHttpUrl(text: string): URL | undefined {
  if (!/^https?:\/\//i.test(text)) return undefined;
  try {
    const url = new URL(text);
    return url.username || url.password || url.hash ? undefined : url;
  } catch {
    return undefined;
  }
}

export function parseConnection(text: string): ParsedConnection {
  const input = text.trim();
  let url: URL | undefined;
  let apiKey: string | undefined;
  if (/^curl\s/i.test(input)) {
    // 只读引号内的参数，不执行命令，也不展开变量。
    const args = input.replace(/\\\r?\n/g, "").match(/(?:[^\s'"`]+|'[^']*'|"[^"]*")+/g) ?? [];
    for (const arg of args.slice(1)) {
      const value = arg.replace(/^(--url=|--header=|-H(?=['"]))/, "").replace(/^(['"])(.*)\1$/, "$2");
      const key = /^(?:authorization:\s*bearer\s+|x-api-key:\s*)(\S+)/i.exec(value);
      if (key !== null) apiKey ??= key[1];
      else url ??= parseHttpUrl(value);
    }
  } else {
    const lines = input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const urls = lines.map(parseHttpUrl);
    url = urls.find((candidate) => candidate !== undefined);
    apiKey = lines.find((_, index) => urls[index] === undefined);
  }
  if (url === undefined) return {};

  const path = url.pathname.replace(/\/+$/, "");
  const originalUrl = url.href.toLowerCase();
  const api: ProviderApi = path.toLowerCase().endsWith("/messages") || originalUrl.includes("anthropic")
    ? "anthropic-messages"
    : originalUrl.includes("/v1beta") ? "google-generative-ai" : "openai-completions";
  const basePath = path.replace(/\/(?:chat\/completions|messages|responses)$/i, "");
  return {
    baseUrl: `${url.origin}${basePath}${url.search}`,
    ...(apiKey === undefined ? {} : { apiKey }),
    api,
  };
}

interface AddProviderDraft {
  provider: ProviderConfig;
  sources: ProviderSources;
}

interface AddProviderFlowWithDraftProps extends AddProviderFlowProps {
  draftSeed?: AddProviderDraft | null;
  onDraftChange?(provider: ProviderConfig, sources: ProviderSources): void;
}

export function AddProviderFlow(props: AddProviderFlowProps) {
  return <AddProviderFlowWithDraft {...props} />;
}

/** 设置页额外传递 drift 重载与覆盖所需的草稿，交互与普通新建相同。 */
export function AddProviderFlowWithDraft({
  reservedIds,
  existingIds,
  onSave,
  onCancel,
  parseConnection: parse = parseConnection,
  fetchModels = fetchProviderModels,
  draftSeed,
  onDraftChange,
}: AddProviderFlowWithDraftProps) {
  const seed = draftSeed?.provider;
  const [paste, setPaste] = useState("");
  const [api, setApi] = useState<ProviderApi>(seed?.api ?? "openai-completions");
  const [baseUrl, setBaseUrl] = useState(seed?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(seed?.apiKey ?? "");
  const [editedName, setEditedName] = useState(seed?.name);
  const [editedId, setEditedId] = useState(seed?.id);
  const [candidates, setCandidates] = useState<ModelCandidate[] | null>(() =>
    seed === undefined ? null : seed.models.map((model) => toModelCandidate({
      ...model,
      source: "manual",
      sources: draftSeed?.sources[seed.id]?.[model.id],
    })));
  const [warnings, setWarnings] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const url = parseHttpUrl(baseUrl.trim());
  const hostname = url?.hostname ?? "";
  const name = editedName ?? hostname;
  // 主机名的点是分隔符，而不是用户手动标识里的点。
  const id = editedId ?? slugifyProviderName(hostname.replaceAll(".", "-"));
  const idIssue = providerIdIssue(id, reservedIds, existingIds);
  const selected = candidates?.filter((candidate) => candidate.selected) ?? [];
  const modelsValid = selected.every((candidate) => candidate.valid);
  const canFetch = url !== undefined && !fetching && !saving;
  const canSave = canFetch && idIssue === null && selected.length > 0 && modelsValid;
  const busy = fetching || saving;

  function buildDraft(): AddProviderDraft {
    const models = selected.map(({ draft }) => draft);
    const provider: ProviderConfig = {
      id,
      kind: "custom",
      api,
      baseUrl: baseUrl.trim(),
      models: models.map(toProviderModel),
    };
    if (name.trim() !== "") provider.name = name.trim();
    if (apiKey.trim() !== "") provider.apiKey = apiKey.trim();
    const sources = Object.fromEntries(selected.map(({ draft, sources }) => [draft.id, sources]));
    return { provider, sources: buildSources(id, models, sources) };
  }

  useEffect(() => {
    if (onDraftChange === undefined) return;
    const { provider, sources } = buildDraft();
    onDraftChange(provider, sources);
    // 只在草稿变化时通知；概览重渲染不应再次写入草稿状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, baseUrl, apiKey, name, id, candidates]);

  function resetResults(): void {
    setCandidates(null);
    setWarnings([]);
    setFetchError(null);
    setSaveError(null);
  }

  function changePaste(text: string): void {
    setPaste(text);
    const parsed = parse(text);
    if (parsed.baseUrl === undefined) return;
    setBaseUrl(parsed.baseUrl);
    setApi(parsed.api ?? "openai-completions");
    setApiKey(parsed.apiKey ?? "");
    resetResults();
  }

  function changeCandidate(key: string, patch: Partial<ModelCandidate>): void {
    setCandidates((current) => {
      return current?.map((item) => item.draft.key === key ? { ...item, ...patch } : item) ?? null;
    });
  }

  async function loadModels(): Promise<void> {
    if (!canFetch) return;
    setFetching(true);
    resetResults();
    try {
      const request: FetchModelsRequest = { api, baseUrl: baseUrl.trim() };
      if (apiKey.trim() !== "") request.apiKey = apiKey.trim();
      const result = await fetchModels(request);
      setCandidates(result.models.map(toModelCandidate));
      setWarnings(result.warnings);
      setPaste("");
    } catch (error) {
      setFetchError(error instanceof Error && error.message ? error.message : "获取模型失败");
    } finally {
      setFetching(false);
    }
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setSaveError(null);
    try {
      const { provider, sources } = buildDraft();
      await onSave(provider, sources);
    } catch (error) {
      setSaveError(error instanceof Error && error.message ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  const heading = "text-sm font-semibold text-[var(--mpi-strong)]";
  const button = "min-h-11 rounded-md border border-[var(--mpi-border)] px-3 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:cursor-not-allowed disabled:opacity-50";
  const action = `${button} bg-[var(--mpi-action)] text-white enabled:hover:brightness-110`;
  const alert = "wrap-anywhere rounded border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-200";

  return (
    <form onSubmit={(event) => void save(event)} className="min-w-0 space-y-4 p-4">
      <section className="min-w-0 space-y-3" aria-label="连接">
        <h2 className={heading}>1. 连接</h2>
        <label className="block text-xs text-[var(--mpi-muted)]">
          粘贴连接信息
          <textarea
            value={paste}
            onChange={(event) => changePaste(event.target.value)}
            disabled={busy}
            rows={3}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            placeholder="粘贴 curl、两行 URL 和 Key，或仅粘贴 URL"
            className="mt-1 block w-full rounded border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-2 py-1 font-mono text-sm text-[var(--mpi-text)] outline-none focus:border-[var(--mpi-focus)]"
          />
        </label>
        <fieldset disabled={busy} className="min-w-0">
          <legend className="mb-1 text-xs text-[var(--mpi-muted)]">协议</legend>
          <div className="flex flex-wrap gap-1 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] p-1">
            {PROVIDER_APIS.map((value) => (
              <label key={value} className="min-w-0 max-w-full cursor-pointer">
                <input
                  type="radio"
                  name="provider-api"
                  value={value}
                  checked={api === value}
                  onChange={() => { setApi(value); resetResults(); }}
                  className="peer sr-only"
                />
                <span className="flex min-h-11 items-center wrap-anywhere rounded px-2 py-1 text-xs peer-checked:bg-[var(--mpi-selected)] peer-checked:text-[var(--mpi-strong)] peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--mpi-focus)] hover:bg-[var(--mpi-hover)]">
                  {value}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <ProviderTextField
          label="Base URL"
          value={baseUrl}
          onChange={(value) => { setBaseUrl(value); resetResults(); }}
          issue={baseUrl.trim() !== "" && url === undefined ? "请输入不含用户名、密码或片段的 HTTP(S) 地址" : null}
          mono
          disabled={busy}
          placeholder="https://api.example.com/v1"
        />
        <ProviderApiKeyField value={apiKey} onChange={(value) => { setApiKey(value); resetResults(); }} disabled={busy} />
        {fetchError === null ? null : (
          <p role="alert" className={alert}>{fetchError}。可修改协议、Base URL 或 API Key 后重试。</p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!canFetch} onClick={() => void loadModels()} className={action}>
            {fetching ? "获取中…" : fetchError !== null ? "重试获取模型" : "检测并获取模型"}
          </button>
          {candidates === null ? (
            <button type="button" onClick={onCancel} className={`${button} hover:bg-[var(--mpi-hover)]`}>取消</button>
          ) : null}
        </div>
      </section>

      {candidates === null ? null : (
        <>
          <section className="min-w-0 space-y-3 border-t border-[var(--mpi-border)] pt-4" aria-label="模型">
            <h2 className={heading}>2. 模型</h2>
            {warnings.length === 0 ? null : (
              <ul role="status" className="space-y-1 rounded border border-amber-900 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                {warnings.map((warning, index) => <li key={`${index}:${warning}`} className="wrap-anywhere">{warning}</li>)}
              </ul>
            )}
            <fieldset disabled={saving} className="min-w-0">
              <ModelCandidates candidates={candidates} onChange={changeCandidate} />
            </fieldset>
          </section>
          <section className="min-w-0 space-y-3 border-t border-[var(--mpi-border)] pt-4" aria-label="保存">
            <h2 className={heading}>3. 保存</h2>
            <ProviderTextField label="名称" value={name} onChange={setEditedName} disabled={saving} />
            <ProviderTextField label="标识" value={id} onChange={setEditedId} mono issue={idIssue} disabled={saving} />
            {modelsValid ? null : <p role="alert" className={alert}>请修正所选模型的高级 JSON 后再保存。</p>}
            {saveError === null ? null : <p role="alert" className={alert}>{saveError}</p>}
            <div className="flex flex-wrap items-center gap-2 max-md:sticky max-md:bottom-0 max-md:-mx-4 max-md:-mb-4 max-md:border-t max-md:border-[var(--mpi-border)] max-md:bg-[var(--mpi-surface)] max-md:px-4 max-md:pt-2 max-md:pb-[max(0.5rem,env(safe-area-inset-bottom))]">
              <button type="submit" disabled={!canSave} className={action}>{saving ? "写入并校验…" : "保存"}</button>
              <button type="button" onClick={onCancel} disabled={saving} className={`${button} hover:bg-[var(--mpi-hover)]`}>取消</button>
              <span className="text-xs text-[var(--mpi-muted)]">
                {selected.length > 0 ? `已选 ${selected.length} 个模型` : "请选择至少一个模型"}
              </span>
            </div>
          </section>
        </>
      )}
    </form>
  );
}
