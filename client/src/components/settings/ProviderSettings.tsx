import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BuiltinCatalogDetail,
  BuiltinProviderWrite,
  ProviderConfig,
  ProviderSources,
  ProvidersResponse,
  SaveResult,
  TakeoverPreview,
} from "@shared/providers.js";
import {
  ApiError,
  createProvider,
  deleteProvider,
  fetchBuiltinDetail,
  fetchProviders,
  overwriteProviders,
  restoreProviderBackup,
  takeoverProviders,
  testProviderModel,
  updateProvider,
} from "../../lib/api.js";
import { EmptyState } from "../EmptyState.js";
import { BackupList } from "./BackupList.js";
import { BuiltinProviderDetail } from "./BuiltinProviderDetail.js";
import {
  ProviderList,
  externalKey,
  providerKey,
} from "./ProviderList.js";
import { ProviderDetail, type ProviderDetailSubject } from "./ProviderDetail.js";
import { AddProviderFlowWithDraft, addProviderDraftIssue, serializeAddProviderDraft, type AddProviderDraft } from "./AddProviderFlow.js";
import { providerIdIssue } from "./ProviderForm.js";
import { TakeoverDialog } from "./TakeoverDialog.js";

/** 与 `src/server/providers/schema.ts` 的内置清单保持一致，仅用于前端冲突提示。 */
const CORE_PROVIDER_IDS: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "xai",
  "groq",
  "mistral",
  "openrouter",
  "deepseek",
  "zai",
  "qwen",
  "moonshot",
  "together",
  "fireworks",
  "cerebras",
];

type ProviderView =
  | { kind: "list" }
  | { kind: "provider"; key: string }
  | { kind: "builtin"; id: string }
  | { kind: "create" };
type ProviderBrowseView = Exclude<ProviderView, { kind: "create" }>;

interface ProviderNavigation {
  view: ProviderView;
  viewBeforeCreate: ProviderBrowseView;
}

export interface ProviderSettingsProps {
  narrow?: boolean;
  /** 测试注入：读取 `GET /api/providers`。 */
  loadOverview?(): Promise<ProvidersResponse>;
  /** 以下动作可由测试注入；缺省时调用真实 HTTP API。 */
  onCreate?(): void;
  onTakeover?(): void;
  onReload?(): void;
  onOverwrite?(): void;
  onRestore?(): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "供应商配置加载失败";
}

interface SaveNotice {
  verb: string;
  warnings: string[];
  affectedSessions: string[];
}

function ActionButton({
  label,
  title,
  onClick,
}: {
  label: string;
  title?: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={onClick === undefined}
      className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {label}
    </button>
  );
}

function StateBanner({
  data,
  onCreate,
  onTakeover,
  onReload,
  onOverwrite,
  onRestore,
}: {
  data: ProvidersResponse;
  onCreate?: () => void;
  onTakeover?: () => void;
  onReload?: () => void;
  onOverwrite?: () => void;
  onRestore?: () => void;
}) {
  switch (data.file.state) {
    case "absent":
      return (
        <div role="status" className="border-b border-neutral-800 bg-neutral-900 px-4 py-2 text-sm text-neutral-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>尚未创建 models.json，创建配置后将由 m-pi 管理。</span>
            <ActionButton label="创建配置" onClick={onCreate} />
          </div>
        </div>
      );
    case "unmanaged":
      return (
        <div role="status" className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>现有 models.json 不由 m-pi 管理；接管前会先备份原文件。</span>
            <ActionButton label="备份并接管" onClick={onTakeover} />
          </div>
        </div>
      );
    case "drift":
      return (
        <div role="status" className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>models.json 已在 m-pi 之外被修改，请选择如何处理。</span>
            <div className="flex flex-wrap gap-2">
              <ActionButton label="重新加载" onClick={onReload} />
              <ActionButton label="覆盖" title="覆盖（先备份）" onClick={onOverwrite} />
              <ActionButton label="还原" title="还原备份" onClick={onRestore} />
            </div>
          </div>
        </div>
      );
    case "invalid":
      return (
        <div role="alert" className="border-b border-red-900 bg-red-950/60 px-4 py-2 text-sm text-red-200">
          <p className="font-medium">models.json 解析失败</p>
          <p className="mt-0.5 break-words text-red-300">
            {data.file.error ?? "文件内容不是有效的 JSON。"}
          </p>
        </div>
      );
    case "managed":
      return (
        <div role="status" className="border-b border-neutral-800 bg-neutral-900 px-4 py-2 text-sm text-neutral-300">
          models.json 由 m-pi 管理
        </div>
      );
  }
}

function resolveSubject(
  data: ProvidersResponse,
  selectedKey: string | null,
): ProviderDetailSubject | null {
  if (selectedKey === null) return null;
  const provider = data.providers.find((item) => item.kind !== "builtin" && selectedKey === providerKey(item.id));
  if (provider !== undefined) return { kind: "provider", provider };
  const external = data.external.find((item) => selectedKey === externalKey(item.id));
  if (external !== undefined) return { kind: "external", external };
  return null;
}

function reservedProviderIds(data: ProvidersResponse): Set<string> {
  return new Set<string>([
    ...CORE_PROVIDER_IDS,
    ...data.external.map((item) => item.id),
  ]);
}

export function ProviderSettings({
  narrow = false,
  loadOverview,
  onCreate,
  onTakeover,
  onReload,
  onOverwrite,
  onRestore,
}: ProviderSettingsProps) {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [{ view, viewBeforeCreate }, setNavigation] = useState<ProviderNavigation>({
    view: { kind: "list" },
    viewBeforeCreate: { kind: "list" },
  });
  const [pendingWrites, setPendingWrites] = useState(0);
  const [overviewRequest, setOverviewRequest] = useState<{ mode: "replace" | "refresh" }>({ mode: "replace" });
  const builtinDetails = useRef(new Map<string, Promise<BuiltinCatalogDetail>>());
  const [takeover, setTakeover] = useState<TakeoverPreview | null>(null);
  const [showBackups, setShowBackups] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<SaveNotice | null>(null);
  const [pendingEdit, setPendingEdit] = useState<{
    view: ProviderView;
    id: string;
    provider: ProviderConfig;
    sources: ProviderSources;
    jsonValid: boolean;
  } | null>(null);
  /** 新建表单的草稿；drift 重载会卸载表单，用它恢复并供「覆盖」提交。 */
  const [newDraft, setNewDraft] = useState<{
    view: ProviderView;
    draft: AddProviderDraft;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    if (overviewRequest.mode === "replace") setOverviewError(null);

    const load = loadOverview ?? fetchProviders;
    void Promise.resolve()
      .then(() => load())
      .then(
        (value) => {
          if (cancelled) return;
          setData(value);
          setOverviewError(null);
          setLoading(false);
        },
        (err: unknown) => {
          if (cancelled) return;
          setOverviewError(errorMessage(err));
          setLoading(false);
        },
      );

    return () => {
      cancelled = true;
    };
  }, [loadOverview, overviewRequest]);

  const reload = useCallback((): void => {
    setOverviewRequest({ mode: "replace" });
  }, []);

  const refreshOverview = useCallback((): void => {
    // 后台刷新保留当前详情、错误消息及列表的展开和搜索状态。
    setLoading(true);
    setOverviewRequest({ mode: "refresh" });
  }, []);

  const loadBuiltinDetail = useCallback((id: string): Promise<BuiltinCatalogDetail> => {
    const cached = builtinDetails.current.get(id);
    if (cached !== undefined) return cached;
    const request = fetchBuiltinDetail(id).catch((error: unknown) => {
      builtinDetails.current.delete(id);
      // 详情 404 比旧概览更新；写入必须等新概览重新确认资格。
      if (error instanceof ApiError && error.status === 404 && error.code === "builtin-unknown-provider") {
        refreshOverview();
      }
      throw error;
    });
    builtinDetails.current.set(id, request);
    return request;
  }, [refreshOverview]);

  if (loading && (data === null || overviewRequest.mode === "replace")) {
    return <EmptyState className="flex-1" title="正在加载供应商配置…" />;
  }

  const refreshError = overviewRequest.mode === "refresh" ? overviewError : null;
  if (data === null || (overviewError !== null && refreshError === null)) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 bg-red-950/70 px-4 py-2 text-sm text-red-200"
      >
        <span className="min-w-0 break-words">{overviewError ?? "供应商配置加载失败"}</span>
        <button
          type="button"
          onClick={reload}
          className="shrink-0 rounded border border-red-800 px-2 py-0.5 hover:bg-red-900"
        >
          重试
        </button>
      </div>
    );
  }

  const sources: ProviderSources = data.sources ?? {};
  const overview = data;
  const browseView = view.kind === "create" ? viewBeforeCreate : view;
  const selectedKey = browseView.kind === "provider" ? browseView.key : null;
  const subject = resolveSubject(data, selectedKey);
  const catalog = data.builtinCatalog;
  const builtinSummaries = catalog?.available ? catalog.providers : [];
  const builtinOverrides = data.providers.filter(({ kind }) => kind === "builtin");
  const configuredIds = new Set(builtinOverrides.map(({ id }) => id));
  const catalogIds = new Set(builtinSummaries.map(({ id }) => id));
  const builtinId = browseView.kind === "builtin" ? browseView.id : undefined;
  const builtinSummary = builtinSummaries.find(({ id }) => id === builtinId);
  const builtinOverride = builtinOverrides.find(({ id }) => id === builtinId);
  const showList = !narrow || view.kind === "list";
  const showDetail = !narrow || view.kind !== "list";
  const revision = data.file.revision;
  const canWrite = !loading && refreshError === null;
  const canEdit = canWrite && data.file.state === "managed" && revision !== null;
  const canOverwrite = canWrite && data.file.state === "drift" && revision !== null;
  const reservedIds = reservedProviderIds(data);
  const createReservedIds = new Set([...reservedIds, "builtin", ...catalogIds]);
  const existingIds = new Set(data.providers.map((provider) => provider.id));
  const builtinReadOnlyReason = !catalog?.available ? "内置目录不可用，暂时只读"
    : builtinSummary === undefined ? "pi 已不再内置该供应商，可从备份恢复。"
    : builtinOverride === undefined && (builtinSummary.configured || existingIds.has(builtinSummary.id))
      ? "已有同名配置，无法在内置目录中编辑。"
      : undefined;
  const canEditBuiltin = canEdit && builtinReadOnlyReason === undefined && builtinSummary?.auth.includes("apiKey") === true;
  const refreshNotice = refreshError === null ? null : (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-red-900 bg-red-950/60 px-4 py-2 text-sm text-red-200">
      <span className="min-w-0 wrap-anywhere">刷新供应商配置失败：{refreshError}</span>
      <ActionButton label="重试刷新" onClick={loading ? undefined : refreshOverview} />
    </div>
  );

  async function beginTakeover(): Promise<void> {
    if (!canWrite) return;
    setActionError(null);
    try {
      const preview = await takeoverProviders({
        dryRun: true,
        revision: overview.file.revision,
      });
      setTakeover(preview);
    } catch (takeoverError) {
      setActionError(errorMessage(takeoverError));
    }
  }

  async function confirmTakeover(): Promise<void> {
    if (!canWrite || takeover === null) return;
    setActionError(null);
    try {
      await takeoverProviders({
        dryRun: false,
        revision: takeover.file.revision,
        planHash: takeover.planHash,
      });
      setTakeover(null);
      reload();
    } catch (takeoverError) {
      setActionError(errorMessage(takeoverError));
      setTakeover(takeoverError instanceof ApiError && takeoverError.code === "takeover-preview-changed"
        ? takeoverError.details as TakeoverPreview ?? null : null);
    }
  }

  function noticeFrom(verb: string, result: SaveResult): void {
    setNotice({
      verb,
      warnings: result.warnings ?? [],
      affectedSessions: result.affectedSessions ?? [],
    });
  }

  /** 保存时遇到 409 drift：重新加载概览（草稿仍在 pendingEdit/newDraft 里），让恢复条出现。 */
  function reloadOnDrift(error: unknown): void {
    if (error instanceof ApiError && error.code === "drift") reload();
  }

  async function withPendingWrite<T>(write: () => Promise<T>): Promise<T> {
    setPendingWrites((count) => count + 1);
    try {
      return await write();
    } finally {
      setPendingWrites((count) => count - 1);
    }
  }

  function navigateAfterWrite(next: (current: ProviderNavigation) => ProviderView): void {
    // 比较发起请求时的视图实例；即使离开后又选中同一供应商，也不覆盖新的导航。
    setNavigation((current) => current.view === view ? { ...current, view: next(current) } : current);
  }

  async function saveNewProvider(
    provider: ProviderConfig,
    nextSources: ProviderSources,
  ): Promise<SaveResult> {
    if (!canEdit || revision === null) throw new Error("当前文件不可写");
    setNotice(null);
    try {
      const result = await withPendingWrite(() => createProvider(provider, revision, nextSources));
      setNewDraft((current) => current?.view === view ? null : current);
      navigateAfterWrite(() => ({ kind: "provider", key: providerKey(provider.id) }));
      noticeFrom("已保存", result);
      reload();
      return result;
    } catch (saveError) {
      // 新建草稿还留在 newDraft，drift 的「覆盖」可以提交它。
      reloadOnDrift(saveError);
      throw saveError;
    }
  }

  async function saveExistingProvider(
    provider: ProviderConfig,
    nextSources: ProviderSources,
  ): Promise<SaveResult> {
    if (!canEdit || subject?.kind !== "provider" || revision === null) {
      throw new Error("当前文件不可写");
    }
    const originalId = subject.provider.id;
    setNotice(null);
    try {
      const result = await withPendingWrite(() => updateProvider(originalId, provider, revision, nextSources));
      setPendingEdit((current) => current?.view === view ? null : current);
      navigateAfterWrite(() => ({ kind: "provider", key: providerKey(provider.id) }));
      noticeFrom("已保存", result);
      reload();
      return result;
    } catch (saveError) {
      // 保留 pendingEdit：drift 恢复条的「覆盖」会带上这份草稿。
      reloadOnDrift(saveError);
      throw saveError;
    }
  }

  async function deleteSelectedProvider(): Promise<void> {
    if (!canEdit || subject?.kind !== "provider" || revision === null) {
      throw new Error("当前文件不可写");
    }
    const id = subject.provider.id;
    setNotice(null);
    try {
      const result = await withPendingWrite(() => deleteProvider(id, revision));
      setPendingEdit((current) => current?.view === view ? null : current);
      navigateAfterWrite(() => ({ kind: "list" }));
      noticeFrom("已删除", result);
      reload();
    } catch (deleteError) {
      reloadOnDrift(deleteError);
      throw deleteError;
    }
  }

  async function saveBuiltin(apiKey: string): Promise<void> {
    if (!canEditBuiltin || revision === null || builtinId === undefined) {
      throw new Error("当前内置配置不可写");
    }
    const provider: BuiltinProviderWrite = { id: builtinId, kind: "builtin", apiKey };
    await writeBuiltin("已保存", () => builtinOverride === undefined
      ? createProvider(provider, revision)
      : updateProvider(builtinId, provider, revision));
  }

  async function removeBuiltin(): Promise<void> {
    if (!canEditBuiltin || revision === null || builtinOverride === undefined) {
      throw new Error("当前内置配置不可移除");
    }
    await writeBuiltin("已移除配置", () => deleteProvider(builtinOverride.id, revision));
  }

  async function writeBuiltin(verb: string, write: () => Promise<SaveResult>): Promise<void> {
    setNotice(null);
    try {
      const result = await withPendingWrite(write);
      noticeFrom(verb, result);
      refreshOverview();
    } catch (error) {
      if (error instanceof ApiError && ["drift", "builtin-catalog-unavailable", "builtin-unsupported-auth", "builtin-unknown-provider"].includes(error.code)) {
        refreshOverview();
      }
      throw error;
    }
  }

  function selectProvider(key: string): void {
    selectBrowseView({ kind: "provider", key });
  }

  function selectBuiltin(id: string): void {
    selectBrowseView({ kind: "builtin", id });
  }

  function selectBrowseView(next: ProviderBrowseView): void {
    setNavigation((current) => current.view.kind === "create"
      ? { ...current, viewBeforeCreate: next }
      : { ...current, view: next });
    setPendingEdit(null);
    setNotice(null);
  }

  function cancelCreate(): void {
    setNavigation((current) => ({ ...current, view: { ...current.viewBeforeCreate } }));
    setNewDraft(null);
  }

  function returnToList(): void {
    setNavigation((current) => ({ ...current, view: { kind: "list" } }));
    setPendingEdit(null);
    setNewDraft(null);
  }

  function handleDraftChange(
    provider: ProviderConfig,
    nextSources: ProviderSources,
    jsonValid: boolean,
  ): void {
    if (subject?.kind !== "provider") return;
    setPendingEdit({ view, id: subject.provider.id, provider, sources: nextSources, jsonValid });
  }

  async function overwriteDrift(): Promise<void> {
    setActionError(null);
    if (!canOverwrite || revision === null) {
      setActionError("当前文件不可写");
      return;
    }
    const edit = pendingEdit?.view === view ? pendingEdit : null;
    let created: ReturnType<typeof serializeAddProviderDraft> | undefined;
    if (view.kind === "create") {
      if (newDraft?.view !== view) return;
      const issue = addProviderDraftIssue(newDraft.draft, createReservedIds, existingIds);
      if (issue !== null) {
        setActionError(issue);
        return;
      }
      created = serializeAddProviderDraft(newDraft.draft);
    } else if (edit !== null) {
      if (!overview.providers.some((provider) => provider.id === edit.id && provider.kind === "custom")) {
        setActionError("原供应商已被移除或变为内置，无法覆盖此草稿");
        return;
      }
      const issue = providerIdIssue(edit.provider.id, edit.provider.id === edit.id ? reservedIds : createReservedIds, existingIds, edit.id);
      if (issue !== null || !edit.jsonValid) {
        setActionError(issue !== null ? `${issue}，请换一个供应商标识` : "请修正编辑草稿中的 JSON");
        return;
      }
    }

    const nextProviders = overview.providers.map((existing) =>
      edit?.id === existing.id ? edit.provider
        : existing.kind === "builtin" ? { id: existing.id, kind: "builtin" as const } : existing);
    if (created !== undefined) nextProviders.push(created.provider);
    const draftProviderId = created?.provider.id ?? edit?.provider.id ?? null;
    const draftSources = draftProviderId === null ? undefined : (created?.sources ?? edit?.sources)?.[draftProviderId];
    // 外部修改后旧来源已失效（spec §9.3）：只带草稿自己在本次编辑中产生的来源。
    const nextSources = draftProviderId === null || draftSources === undefined
      || Object.keys(draftSources).length === 0
      ? undefined
      : { [draftProviderId]: draftSources };
    try {
      const result = await withPendingWrite(() => overwriteProviders(nextProviders, revision, nextSources));
      setPendingEdit((current) => current === pendingEdit ? null : current);
      if (view.kind === "create") {
        setNewDraft((current) => current === newDraft ? null : current);
        navigateAfterWrite((current) => ({ ...current.viewBeforeCreate }));
      }
      noticeFrom("已覆盖", result);
      reload();
    } catch (overwriteError) {
      reloadOnDrift(overwriteError);
      setActionError(errorMessage(overwriteError));
    }
  }

  async function restoreBackup(name: string): Promise<void> {
    if (!canWrite) return;
    setActionError(null);
    try {
      await restoreProviderBackup(name);
      setShowBackups(false);
      reload();
    } catch (restoreError) {
      setActionError(errorMessage(restoreError));
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-neutral-800 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-sm font-semibold text-neutral-100">供应商</h1>
          <p className="mt-0.5 break-all font-mono text-xs text-neutral-500">{data.file.path}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && (!narrow || view.kind === "list") ? (
            <button
              type="button"
              onClick={() => {
                setNavigation((current) => current.view.kind === "create" ? current : {
                  view: { kind: "create" },
                  viewBeforeCreate: current.view,
                });
                if (view.kind !== "create") setNewDraft(null);
                setActionError(null);
              }}
              className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800"
            >
              新建供应商
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setShowBackups(true)}
            className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 transition hover:bg-neutral-800"
          >
            备份{data.backups.length === 0 ? "" : `（${data.backups.length}）`}
          </button>
        </div>
      </div>

      <StateBanner
        data={data}
        onCreate={canWrite ? onCreate ?? (() => void beginTakeover()) : undefined}
        onTakeover={canWrite ? onTakeover ?? (() => void beginTakeover()) : undefined}
        onReload={onReload ?? (canWrite ? reload : refreshOverview)}
        onOverwrite={canOverwrite ? onOverwrite ?? (() => void overwriteDrift()) : undefined}
        onRestore={onRestore ?? (() => setShowBackups(true))}
      />

      {view.kind === "builtin" ? null : refreshNotice}

      {actionError === null ? null : (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-red-900 bg-red-950/60 px-4 py-2 text-sm text-red-200"
        >
          <span className="min-w-0 break-words">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="shrink-0 rounded border border-red-800 px-2 py-0.5 hover:bg-red-900"
          >
            关闭
          </button>
        </div>
      )}

      {notice === null ? null : (
        <div
          role="status"
          className="border-b border-emerald-900 bg-emerald-950/40 px-4 py-2 text-sm text-emerald-200"
        >
          <p className="font-medium">{notice.verb}。新会话生效</p>
          {notice.warnings.length === 0 ? null : (
            <ul className="mt-1 space-y-1 text-xs text-amber-200">
              {notice.warnings.map((warning, index) => (
                <li key={`${index}:${warning}`} className="break-words">{warning}</li>
              ))}
            </ul>
          )}
          {notice.affectedSessions.length === 0 ? null : (
            <p className="mt-1 break-words text-xs text-amber-200">
              受影响的运行中会话：{notice.affectedSessions.join("、")}。请重开这些会话（不会自动中断）。
            </p>
          )}
        </div>
      )}

      {data.warnings === undefined || data.warnings.length === 0 ? null : (
        <ul className="border-b border-amber-900 bg-amber-950/40 px-4 py-2 text-xs text-amber-200">
          {data.warnings.map((warning, index) => (
            <li key={`${index}:${warning}`} className="break-words">{warning}</li>
          ))}
        </ul>
      )}

      <div className="flex min-h-0 flex-1">
        {showList ? (
          <div className={narrow ? "min-w-0 flex-1" : "w-64 shrink-0"}>
            <ProviderList
              narrow={narrow}
              providers={data.providers.filter(({ kind }) => kind !== "builtin")}
              external={data.external.filter(({ id }) => !catalogIds.has(id) && !configuredIds.has(id))}
              selectedKey={selectedKey}
              sources={sources}
              fileState={data.file.state}
              builtin={catalog === undefined ? undefined : {
                catalog, configuredIds, onAdd: selectBuiltin, onOpen: selectBuiltin,
              }}
              onSelect={selectProvider}
            />
          </div>
        ) : null}
        {showDetail ? (
          <section
            data-testid="provider-detail"
            className="min-w-0 flex-1 overflow-y-auto"
          >
            {narrow ? (
              <button
                type="button"
                onClick={returnToList}
                disabled={pendingWrites > 0}
                className="mx-4 mt-2 min-h-11 rounded-md px-2 text-sm text-[var(--mpi-text)] transition hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:opacity-50"
              >
                ← 返回
              </button>
            ) : null}
            {view.kind === "builtin" ? refreshNotice : null}
            {view.kind === "create" ? (
              <AddProviderFlowWithDraft
                draftSeed={newDraft?.view === view ? newDraft.draft : null}
                reservedIds={createReservedIds}
                existingIds={existingIds}
                onSave={canEdit ? saveNewProvider : undefined}
                onCancel={cancelCreate}
                onDraftChange={(draft) => setNewDraft({ view, draft })}
              />
            ) : view.kind === "builtin" ? (
              <BuiltinProviderDetail
                key={view.id}
                id={view.id}
                summary={builtinSummary}
                override={builtinOverride}
                readOnlyReason={builtinReadOnlyReason}
                narrow={narrow}
                busy={loading || pendingWrites > 0}
                loadDetail={loadBuiltinDetail}
                onSave={canEditBuiltin ? saveBuiltin : undefined}
                onRemove={canEditBuiltin && builtinOverride !== undefined ? removeBuiltin : undefined}
              />
            ) : subject === null ? (
              <EmptyState title="选择一个供应商查看详情" />
            ) : (
              <ProviderDetail
                key={selectedKey ?? "none"}
                subject={subject}
                narrow={narrow}
                sources={sources}
                reservedIds={reservedIds}
                existingIds={existingIds}
                onSave={canEdit ? saveExistingProvider : undefined}
                onDelete={canEdit ? deleteSelectedProvider : undefined}
                onDraftChange={canEdit ? handleDraftChange : undefined}
                onDraftDiscard={canEdit ? () => setPendingEdit(null) : undefined}
                onTestModel={
                  subject.kind === "provider"
                    ? (modelId) => testProviderModel(subject.provider.id, modelId)
                    : undefined
                }
                hasUnsavedChanges={pendingEdit !== null}
              />
            )}
          </section>
        ) : null}
      </div>

      {takeover === null ? null : (
        <TakeoverDialog
          preview={takeover}
          onConfirm={canWrite ? confirmTakeover : undefined}
          onCancel={() => setTakeover(null)}
        />
      )}

      {showBackups ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="backups-title"
            className="max-h-[80vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-900 p-4 shadow-xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 id="backups-title" className="text-base font-semibold text-neutral-100">
                备份
              </h2>
              <button
                type="button"
                onClick={() => setShowBackups(false)}
                className="rounded-md border border-neutral-700 px-3 py-1 text-sm text-neutral-200 hover:bg-neutral-800"
              >
                关闭
              </button>
            </div>
            <p className="mt-1 text-xs text-neutral-500">备份不会自动清理，需要时可手动还原。</p>
            <div className="mt-3">
              <BackupList backups={data.backups} onRestore={canWrite ? restoreBackup : undefined} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
