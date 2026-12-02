import { useEffect, useState, type FormEvent } from "react";
import { FETCH_MODELS_LIMIT } from "@shared/providers.js";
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
  onSave?(provider: ProviderConfig, sources: ProviderSources): Promise<SaveResult | void>;
  onCancel(): void;
  /** 测试注入 */
  parseConnection?(text: string): { baseUrl?: string; apiKey?: string; api?: ProviderApi };
  fetchModels?(request: FetchModelsRequest): Promise<{ models: FetchedModel[]; warnings: string[] }>;
}

type ParsedConnection = ReturnType<NonNullable<AddProviderFlowProps["parseConnection"]>> & { reason?: string };

const CURL_SWITCHES = new Set([
  "--compressed", "--fail", "--fail-with-body", "--globoff", "--head", "--include",
  "--insecure", "--location", "--no-progress-meter", "--show-error", "--silent", "--verbose",
]);
const CURL_VALUE_OPTIONS = new Set([
  "--connect-timeout", "--cookie", "--data", "--data-ascii", "--data-binary", "--data-raw",
  "--data-urlencode", "--form", "--form-string", "--header", "--json", "--max-time",
  "--output", "--proxy", "--referer", "--request", "--retry", "--url", "--user", "--user-agent",
]);

function unquoteCurlArg(arg: string): string {
  return arg.replace(/^(['"])(.*)\1$/s, "$2");
}

function hasUnquotedShellExpansion(command: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && char === "\\") i += 1;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "{" || char === "}" || char === "$" || char === "`") {
      return true;
    }
  }
  return false;
}

function readCurlConnection(input: string): { url: URL; apiKey?: string } | { reason: string } {
  // 只解析常见的单条 curl。无法确定参数边界时拒绝，不让 Key 和请求主机错配。
  const command = input.replace(/\\\r?\n/g, "");
  if (hasUnquotedShellExpansion(command)) {
    return { reason: "curl 含 Shell 展开，请粘贴纯文本「URL + Key」或不含 Shell 展开的 curl" };
  }
  const token = /(?:[^\s'"`\\;&|<>()]+|'[^']*'|"(?:[^"\\]|\\.)*")+/g;
  const args = command.match(token) ?? [];
  if (/[^ \t]/.test(command.replace(token, ""))) {
    return { reason: "无法识别 curl 参数，请手动填写连接信息" };
  }
  const urls: string[] = [];
  let apiKey: string | undefined;
  let positional = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--" && !positional) {
      positional = true;
      continue;
    }
    if (positional || !arg.startsWith("-")) {
      urls.push(unquoteCurlArg(arg));
      continue;
    }
    if (CURL_SWITCHES.has(arg) || /^-[fGgIikLqsSv]+$/.test(arg)) continue;
    const option = arg.startsWith("--") ? arg.split("=", 1)[0]! : arg.slice(0, 2);
    if (!CURL_VALUE_OPTIONS.has(option) && !/^-[AbdeFHmouxX]$/.test(option)) {
      return { reason: "无法识别 curl 选项，请手动填写连接信息" };
    }
    const attached = arg.slice(option.length);
    const rawValue = attached === "" ? args[++i] : option.startsWith("--") ? attached.slice(1) : attached;
    if (rawValue === undefined || (attached === "" && rawValue.startsWith("-"))) {
      return { reason: "curl 选项缺少参数，请检查后重试" };
    }
    const value = unquoteCurlArg(rawValue);
    if (option === "--url") urls.push(value);
    if (option === "-H" || option === "--header") {
      const key = /^(?:authorization:\s*bearer\s+|x-api-key:\s*)(\S+)/i.exec(value);
      if (key !== null) apiKey ??= key[1];
    }
  }
  if (urls.length > 1) return { reason: "curl 包含多个请求 URL，请只粘贴一个" };
  const requestUrl = urls[0] ?? "";
  const url = /[\s'"`\\${}\[\]]/.test(requestUrl) ? undefined : parseHttpUrl(requestUrl);
  if (url === undefined) return { reason: "curl 未找到有效的请求 URL，请手动填写连接信息" };
  return { url, apiKey };
}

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
  if (/^curl(?:\s|$)/i.test(input)) {
    const parsed = readCurlConnection(input);
    if ("reason" in parsed) return parsed;
    ({ url, apiKey } = parsed);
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

export interface AddProviderDraft {
  api: ProviderApi;
  baseUrl: string;
  apiKey: string;
  editedName?: string;
  editedId?: string;
  parseError?: string;
  manualId: string;
  candidates: ModelCandidate[];
  fetchResult: { warnings: string[] } | { error: string } | null;
}

function providerIdentity(draft: AddProviderDraft) {
  const hostname = parseHttpUrl(draft.baseUrl.trim())?.hostname ?? "";
  // 主机名的点是分隔符，而不是用户手动标识里的点。
  return {
    name: draft.editedName ?? hostname,
    id: draft.editedId ?? slugifyProviderName(hostname.replaceAll(".", "-")),
  };
}

export function addProviderDraftIssue(
  draft: AddProviderDraft,
  reservedIds: ReadonlySet<string>,
  existingIds: ReadonlySet<string>,
): string | null {
  if (draft.parseError !== undefined) return draft.parseError;
  if (parseHttpUrl(draft.baseUrl.trim()) === undefined) return "请输入有效的 Base URL";
  const issue = providerIdIssue(providerIdentity(draft).id, reservedIds, existingIds);
  if (issue !== null) return `${issue}，请换一个供应商标识`;
  const selected = draft.candidates.filter((candidate) => candidate.selected);
  if (selected.length === 0) return "请选择至少一个模型";
  if (selected.some((candidate) => !candidate.valid)) return "请修正所选模型的 JSON";
  return null;
}

/** 普通保存和 drift 覆盖使用同一投影；不把未勾选候选写入配置。 */
export function serializeAddProviderDraft(draft: AddProviderDraft): { provider: ProviderConfig; sources: ProviderSources } {
  const { id, name } = providerIdentity(draft);
  const selected = draft.candidates.filter((candidate) => candidate.selected);
  const models = selected.map((candidate) => candidate.draft);
  const provider: ProviderConfig = {
    id,
    kind: "custom",
    api: draft.api,
    baseUrl: draft.baseUrl.trim(),
    models: models.map(toProviderModel),
  };
  if (name.trim() !== "") provider.name = name.trim();
  if (draft.apiKey.trim() !== "") provider.apiKey = draft.apiKey.trim();
  const modelSources = Object.fromEntries(selected.map(({ draft: model, sources }) => [model.id, sources]));
  return { provider, sources: buildSources(id, models, modelSources) };
}

interface AddProviderFlowWithDraftProps extends AddProviderFlowProps {
  draftSeed?: AddProviderDraft | null;
  onDraftChange?(draft: AddProviderDraft): void;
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
  const [draft, setDraft] = useState<AddProviderDraft>(() => draftSeed ?? {
    api: "openai-completions",
    baseUrl: "",
    apiKey: "",
    manualId: "",
    candidates: [],
    fetchResult: null,
  });
  const { api, baseUrl, apiKey, manualId, candidates, fetchResult } = draft;
  const [paste, setPaste] = useState("");
  const parseError = draft.parseError ?? null;
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const url = parseHttpUrl(baseUrl.trim());
  const { name, id } = providerIdentity(draft);
  const idIssue = providerIdIssue(id, reservedIds, existingIds);
  const selected = candidates.filter((candidate) => candidate.selected);
  const modelsValid = selected.every((candidate) => candidate.valid);
  const busy = fetching || saving;
  const canFetch = url !== undefined && parseError === null && !busy;
  const canSave = onSave !== undefined && !busy && addProviderDraftIssue(draft, reservedIds, existingIds) === null;
  const fetchError = fetchResult && "error" in fetchResult ? fetchResult.error : null;
  const warnings = fetchResult && "warnings" in fetchResult ? fetchResult.warnings : [];
  const showModelStage = fetchResult !== null || candidates.length > 0;
  const manualIdExists = candidates.some((candidate) => candidate.draft.id.trim() === manualId.trim());
  const canAddModel = manualId.trim() !== "" && !manualIdExists;

  useEffect(() => {
    onDraftChange?.(draft);
    // 只在草稿变化时通知；概览重渲染不应再次写入草稿状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  function changeConnection(patch: Partial<Pick<AddProviderDraft, "api" | "baseUrl" | "apiKey">>): void {
    setDraft((current) => ({
      ...current,
      ...patch,
      parseError: undefined,
      candidates: current.candidates.filter((item) => item.manual),
      fetchResult: null,
    }));
    setSaveError(null);
  }

  function changePaste(text: string): void {
    setPaste(text);
    const parsed: ParsedConnection = parse(text);
    if (parsed.baseUrl === undefined) {
      setDraft((current) => ({ ...current, parseError: parsed.reason }));
      return;
    }
    changeConnection({
      baseUrl: parsed.baseUrl,
      api: parsed.api ?? "openai-completions",
      apiKey: parsed.apiKey ?? "",
    });
  }

  function changeCandidate(key: string, patch: Partial<ModelCandidate>): void {
    setDraft((current) => ({
      ...current,
      candidates: current.candidates.map((item) => item.draft.key === key ? { ...item, ...patch } : item),
    }));
  }

  function addManualModel(): void {
    if (!canAddModel || busy) return;
    const candidate = toModelCandidate({ id: manualId.trim(), source: "manual" });
    setDraft((current) => ({ ...current, manualId: "", candidates: [...current.candidates, candidate] }));
  }

  async function loadModels(): Promise<void> {
    if (!canFetch) return;
    setFetching(true);
    setSaveError(null);
    try {
      const request: FetchModelsRequest = { api, baseUrl: baseUrl.trim() };
      if (apiKey.trim() !== "") request.apiKey = apiKey.trim();
      const result = await fetchModels(request);
      setDraft((current) => {
        const manual = current.candidates.filter((item) => item.manual);
        const manualIds = new Set(manual.map((item) => item.draft.id.trim()));
        const fetched = result.models.slice(0, FETCH_MODELS_LIMIT).filter((model) => !manualIds.has(model.id)).map(toModelCandidate);
        const warnings = result.models.length > FETCH_MODELS_LIMIT
          ? [...result.warnings, `模型列表仅保留前 ${FETCH_MODELS_LIMIT} 条，已截断`] : result.warnings;
        return { ...current, candidates: [...fetched, ...manual], fetchResult: { warnings } };
      });
      setPaste("");
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "获取模型失败";
      setDraft((current) => ({ ...current, fetchResult: { error: message } }));
    } finally {
      setFetching(false);
    }
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!canSave || onSave === undefined) return;
    setSaving(true);
    setSaveError(null);
    try {
      const { provider, sources } = serializeAddProviderDraft(draft);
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
                  onChange={() => changeConnection({ api: value })}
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
          onChange={(value) => changeConnection({ baseUrl: value })}
          issue={baseUrl.trim() !== "" && url === undefined ? "请输入不含用户名、密码或片段的 HTTP(S) 地址" : null}
          mono
          disabled={busy}
          placeholder="https://api.example.com/v1"
        />
        <ProviderApiKeyField value={apiKey} onChange={(value) => changeConnection({ apiKey: value })} disabled={busy} />
        {parseError === null ? null : <p role="alert" className={alert}>{parseError}</p>}
        {fetchError === null ? null : (
          <p role="alert" className={alert}>{fetchError}。可修改协议、Base URL 或 API Key 后重试。</p>
        )}
        <p className="text-xs text-[var(--mpi-muted)]">仅使用当前选择的协议获取模型；失败可手动切换协议重试。</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!canFetch} onClick={() => void loadModels()} className={action}>
            {fetching ? "获取中…" : fetchError !== null ? "重试获取模型" : "检测并获取模型"}
          </button>
          {!showModelStage ? (
            <button type="button" onClick={onCancel} className={`${button} hover:bg-[var(--mpi-hover)]`}>取消</button>
          ) : null}
        </div>
      </section>

      {!showModelStage ? null : (
        <>
          <section className="min-w-0 space-y-3 border-t border-[var(--mpi-border)] pt-4" aria-label="模型">
            <h2 className={heading}>2. 模型</h2>
            {warnings.length === 0 ? null : (
              <ul role="status" className="space-y-1 rounded border border-amber-900 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                {warnings.map((warning, index) => <li key={`${index}:${warning}`} className="wrap-anywhere">{warning}</li>)}
              </ul>
            )}
            <fieldset disabled={busy} className="min-w-0 space-y-3">
              {candidates.length === 0 ? (
                <p className="text-sm text-[var(--mpi-muted)]">
                  {fetchError === null ? "供应商没有返回模型。" : "无法获取模型列表。"}可以按 ID 添加模型。
                </p>
              ) : <ModelCandidates candidates={candidates} onChange={changeCandidate} />}
              <ProviderTextField
                label="手动模型 ID"
                value={manualId}
                onChange={(manualId) => setDraft((current) => ({ ...current, manualId }))}
                mono
                issue={manualId !== "" && manualIdExists ? "该模型 ID 已在列表中" : null}
              />
              <button type="button" disabled={!canAddModel || busy} onClick={addManualModel} className={`${button} hover:bg-[var(--mpi-hover)]`}>
                按 ID 添加
              </button>
            </fieldset>
          </section>
          <section className="min-w-0 space-y-3 border-t border-[var(--mpi-border)] pt-4" aria-label="保存">
            <h2 className={heading}>3. 保存</h2>
            <ProviderTextField label="名称" value={name} onChange={(editedName) => setDraft((current) => ({ ...current, editedName }))} disabled={busy} />
            <ProviderTextField label="标识" value={id} onChange={(editedId) => setDraft((current) => ({ ...current, editedId }))} mono issue={idIssue} disabled={busy} />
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
