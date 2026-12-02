import { useEffect, useId, useState, type FormEvent } from "react";
import type { BuiltinCatalogDetail, BuiltinCatalogSummary, ProviderConfig } from "@shared/providers.js";
import { ApiError } from "../../lib/api.js";

const BUTTON = "min-h-11 rounded-md border border-[var(--mpi-border)] px-3 py-1.5 text-sm text-[var(--mpi-text)] enabled:hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:opacity-50";

type LoadDetail = (id: string) => Promise<BuiltinCatalogDetail>;
type ModelState = { kind: "loading" } | { kind: "loaded"; detail: BuiltinCatalogDetail } | { kind: "error"; message: string };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function BuiltinModels({ id, count, loadDetail }: { id: string; count: number; loadDetail: LoadDetail }) {
  const [state, setState] = useState<ModelState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    void loadDetail(id).then(
      (detail) => { if (!cancelled) setState({ kind: "loaded", detail }); },
      (error: unknown) => {
        if (!cancelled) setState({ kind: "error", message: errorMessage(error, "无法读取内置模型目录") });
      },
    );
    return () => { cancelled = true; };
  }, [id, loadDetail]);

  return (
    <section aria-label="内置模型" className="space-y-2">
      <h3 className="text-sm font-medium text-[var(--mpi-strong)]">模型（{count}）</h3>
      {state.kind === "loading" ? <p role="status" className="text-sm text-[var(--mpi-muted)]">正在加载内置模型…</p> : null}
      {state.kind === "error" ? <p role="alert" className="text-sm text-red-300 wrap-anywhere">{state.message}</p> : null}
      {state.kind === "loaded" && (state.detail.models.length === 0 ? (
        <p className="text-sm text-[var(--mpi-muted)]">目录中暂无模型。</p>
      ) : (
        <ul className="space-y-2">
          {state.detail.models.map((model) => (
            <li key={`${model.api}:${model.id}`} className="rounded border border-[var(--mpi-border)] px-3 py-2 wrap-anywhere">
              <p className="text-sm text-[var(--mpi-text)]">{model.name ?? model.id}</p>
              <p className="font-mono text-xs text-[var(--mpi-muted)]">{model.id} · {model.api}</p>
              <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--mpi-muted)]">
                <div><dt className="inline">上下文：</dt><dd className="inline">{model.contextWindow ?? "—"}</dd></div>
                <div><dt className="inline">输入：</dt><dd className="inline">{model.input?.map((input) => input === "image" ? "图片" : "文本").join("、") || "—"}</dd></div>
                <div><dt className="inline">思考档位：</dt><dd className="inline">{model.thinkingLevels?.join("、") || "—"}</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      ))}
    </section>
  );
}

interface BuiltinProviderDetailProps {
  id: string;
  summary?: BuiltinCatalogSummary;
  override?: ProviderConfig;
  readOnlyReason?: string;
  narrow: boolean;
  busy: boolean;
  loadDetail: LoadDetail;
  onSave?(apiKey: string): Promise<void>;
  onRemove?(): Promise<void>;
}

export function BuiltinProviderDetail({
  id, summary, override, readOnlyReason, narrow, busy, loadDetail, onSave, onRemove,
}: BuiltinProviderDetailProps) {
  const keyId = useId();
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [writeRejected, setWriteRejected] = useState(false);
  const supportsKey = summary?.auth.includes("apiKey") === true;
  const requires = summary?.requires ?? [];
  const advanced = override?.advanced;
  const disabled = busy || writeRejected;

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (disabled || onSave === undefined || apiKey.trim() === "") return;
    await write(() => onSave(apiKey));
  }

  async function write(action: () => Promise<void>): Promise<void> {
    setError(null);
    try {
      await action();
      setApiKey("");
      setConfirmRemove(false);
    } catch (err) {
      setError(errorMessage(err, "无法写入内置供应商配置"));
      if (err instanceof ApiError && ["builtin-catalog-unavailable", "builtin-unsupported-auth", "builtin-unknown-provider"].includes(err.code)) {
        setWriteRejected(true);
      }
    }
  }

  return (
    <form className="min-w-0 space-y-4 p-4" onSubmit={(event) => void save(event)}>
      <div className="wrap-anywhere">
        <h2 className="text-base font-semibold text-[var(--mpi-strong)]">{override?.name ?? summary?.name ?? id}</h2>
        <p className="font-mono text-xs text-[var(--mpi-muted)]">{id} · 内置</p>
      </div>

      {readOnlyReason === undefined ? null : (
        <p className="text-sm text-[var(--mpi-muted)] wrap-anywhere">{readOnlyReason}</p>
      )}
      {supportsKey ? (
        <div className="min-w-0 space-y-1">
          <label htmlFor={keyId} className="block text-sm text-[var(--mpi-text)]">API Key</label>
          <input
            id={keyId}
            type="password"
            aria-label="API Key"
            autoComplete="new-password"
            placeholder={override?.apiKey ? "已配置，输入新 Key 可替换" : undefined}
            disabled={disabled || onSave === undefined}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            className="min-h-11 w-full min-w-0 rounded border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-2 text-sm text-[var(--mpi-text)] outline-none focus:border-[var(--mpi-focus)] disabled:opacity-50"
          />
          {requires.length === 0 ? null : (
            <p className="text-sm text-[var(--mpi-muted)] wrap-anywhere">
              还需在 m-pi 服务环境设置：<code>{requires.join("、")}</code>。
            </p>
          )}
          {summary?.env === undefined ? null : (
            <p className="text-xs text-[var(--mpi-muted)] wrap-anywhere">可输入 <code>${summary.env}</code> 引用服务环境变量。</p>
          )}
          {summary?.auth.includes("subscription") ? (
            <p className="text-xs text-[var(--mpi-muted)] wrap-anywhere">也可在 pi 里登录；两者都配时以 pi 的解析顺序为准。</p>
          ) : null}
        </div>
      ) : summary !== undefined ? (
        <p className="text-sm text-[var(--mpi-muted)] wrap-anywhere">
          {summary.auth.includes("subscription") && summary.available ? "已登录（由 pi 管理）" : "由 pi 管理"}。请在服务器运行 <code>{`pi auth login ${id}`}</code>。
        </p>
      ) : null}

      {advanced !== undefined && Object.keys(advanced).length > 0 ? (
        <details className="min-w-0 rounded border border-[var(--mpi-border)] p-3 text-sm text-[var(--mpi-text)]">
          <summary className="cursor-pointer">此条目含 m-pi 不管理的字段</summary>
          <pre className="mt-2 overflow-x-auto text-xs">{JSON.stringify(advanced, null, 2)}</pre>
        </details>
      ) : null}
      {summary === undefined ? null : <BuiltinModels id={id} count={summary.modelCount} loadDetail={loadDetail} />}

      {error === null ? null : <p role="alert" className="text-sm text-red-300 wrap-anywhere">{error}</p>}
      {supportsKey ? (
        <div
          data-testid="provider-actions"
          className={`flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--mpi-border)] pt-2 ${narrow ? "sticky bottom-0 -mx-4 -mb-4 bg-[var(--mpi-surface)] px-4 pb-[max(0.5rem,env(safe-area-inset-bottom))]" : ""}`}
        >
          <button type="submit" className={BUTTON} disabled={disabled || onSave === undefined || apiKey.trim() === ""}>
            保存
          </button>
          {confirmRemove && onRemove !== undefined ? (
            <div role="alertdialog" aria-label="确认移除配置" className="flex min-w-0 flex-wrap items-center gap-2">
              <p className="min-w-0 text-xs text-[var(--mpi-muted)] wrap-anywhere">移除「{id}」的覆盖配置？移除前会先备份。</p>
              <button type="button" disabled={disabled} className={BUTTON} onClick={() => void write(onRemove)}>确认移除</button>
              <button type="button" disabled={busy} className={BUTTON} onClick={() => setConfirmRemove(false)}>取消</button>
            </div>
          ) : (
            <button type="button" disabled={disabled || onRemove === undefined} className={BUTTON} onClick={() => setConfirmRemove(true)}>移除配置</button>
          )}
        </div>
      ) : null}
    </form>
  );
}
