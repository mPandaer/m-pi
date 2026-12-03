import { useEffect, useState } from "react";
import type { MagpieStatus } from "@shared/magpie.js";
import { fetchMagpieStatus } from "../../core/api.js";

const MIGRATION_DISMISSED_KEY = "m-pi.magpieMigrationDismissed";

const ACTION = "inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-sm transition enabled:hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:opacity-50";

export function MagpieSettings({ narrow }: { narrow: boolean }) {
  const [{ status, reloadToken, refreshError }, setResult] = useState<{
    status: MagpieStatus | undefined;
    reloadToken: number;
    refreshError: string | null;
  }>({ status: undefined, reloadToken: 0, refreshError: null });
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [migrationDismissed, setMigrationDismissed] = useState(() => {
    try {
      return localStorage.getItem(MIGRATION_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let cancelled = false;
    void fetchMagpieStatus().then(
      (nextStatus) => {
        if (cancelled) return;
        setResult((previous) => {
          const recovered = !previous.status?.pageReachable &&
            nextStatus.pageReachable === true && Boolean(nextStatus.embedUrl);
          return {
            status: nextStatus,
            reloadToken: recovered ? previous.reloadToken + 1 : previous.reloadToken,
            refreshError: null,
          };
        });
        setLoading(false);
      },
      () => {
        if (cancelled) return;
        setResult((previous) => ({ ...previous, refreshError: "无法刷新 magpie 状态，请重试。" }));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  function refreshStatus(): void {
    setLoading(true);
    setAttempt((previous) => previous + 1);
  }

  function dismissMigration(): void {
    setMigrationDismissed(true);
    try {
      localStorage.setItem(MIGRATION_DISMISSED_KEY, "1");
    } catch {
      // 存储不可用时，本次仍可关闭提示。
    }
  }

  const embedUrl = status?.configured ? status.embedUrl : undefined;
  const online = status?.pageReachable === true;
  const initialFailure = status === undefined && refreshError !== null;
  const notice = initialFailure ? "magpie 未运行；无法读取状态，请重试。" : status?.notice;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-[var(--mpi-border)] px-3 py-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <h1 className="text-sm font-semibold text-[var(--mpi-strong)]">模型与供应商</h1>
          {status?.version && <span className="text-xs text-[var(--mpi-muted)]">magpie {status.version}</span>}
          <div className="flex items-center">
            {(status !== undefined || initialFailure) && (
              <span
                role="img"
                aria-label={online ? "magpie 在线" : "magpie 离线"}
                title={online ? "在线" : "离线"}
                className={`size-2 shrink-0 rounded-full ${online ? "bg-[var(--mpi-focus)]" : "bg-[var(--mpi-danger)]"}`}
              />
            )}
            <button
              type="button"
              aria-label="刷新 magpie 状态"
              className={`${ACTION} min-w-11 text-[var(--mpi-muted)]`}
              disabled={loading}
              onClick={refreshStatus}
            >
              <svg data-icon="refresh" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13.5 6a5.8 5.8 0 1 0 .2 3.5M13.5 2.5V6H10" />
              </svg>
            </button>
            {embedUrl && (
              <button
                type="button"
                aria-label="重新加载 magpie 页面"
                title="重新加载 magpie 页面"
                className={`${ACTION} min-w-11 text-[var(--mpi-muted)]`}
                onClick={() => setResult((previous) => ({ ...previous, reloadToken: previous.reloadToken + 1 }))}
              >
                <svg data-icon="reload-page" aria-hidden="true" focusable="false" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 13.5H2.5v-11h11V6M2.5 5.5h11m0 2v3h-3m3 0a2.75 2.75 0 1 0 .15 2.75" />
                </svg>
              </button>
            )}
          </div>
        </div>
        {embedUrl && (
          <a
            href={embedUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="在新标签页打开"
            className={`${ACTION} min-w-11 text-[var(--mpi-strong)] hover:bg-[var(--mpi-hover)]`}
          >
            {!narrow && "在新标签页打开 "}
            <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
      <p className="shrink-0 border-b border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-3 py-2 text-xs text-[var(--mpi-text)]">
        从别的电脑登录订阅时，授权后浏览器会停在打不开的 localhost 地址，这是正常的——复制那条完整地址，粘回 magpie 的「Callback URL」框。
      </p>
      {status === undefined && !initialFailure && <p className="px-3 py-2 text-sm text-[var(--mpi-muted)]" role="status">正在读取 magpie 状态…</p>}
      {status !== undefined && refreshError && (
        <p role="alert" className="shrink-0 border-b border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-3 py-2 text-xs text-[var(--mpi-danger)]">
          {refreshError}
        </p>
      )}
      {notice && (
        <div className={`flex shrink-0 items-center gap-2 border-b border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-3 text-sm ${initialFailure ? "text-[var(--mpi-danger)]" : "text-[var(--mpi-warn)]"}`}>
          <p role="status" className="min-w-0 flex-1 py-2 wrap-anywhere">{notice}</p>
          <button
            type="button"
            className={ACTION}
            disabled={loading}
            onClick={refreshStatus}
          >
            重试
          </button>
        </div>
      )}
      {status?.configured && (
        <p className="shrink-0 border-b border-[var(--mpi-border)] px-3 py-2 text-xs text-[var(--mpi-muted)]">
          新模型会在新会话或重连后出现在模型选择器中。运行中的 pi 不会重新读取 models.json。
        </p>
      )}
      {status && status.foreignProviders > 0 && !migrationDismissed && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--mpi-border)] px-3 text-xs text-[var(--mpi-muted)]">
          <p className="min-w-0 flex-1 py-2">
            原有 {status.foreignProviders} 个供应商仍在 models.json 里（pi 继续可用）；要修改它们，在 magpie 里重建，或直接编辑该文件。
          </p>
          <button type="button" aria-label="关闭供应商迁移提示" className={`${ACTION} min-w-11`} onClick={dismissMigration}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}
      {status?.configured === false && (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-sm">
          <h2 className="font-semibold text-[var(--mpi-strong)]">magpie 尚未配置</h2>
          <p>设置至少 16 个字符的页面密钥（英文字母、数字或 . _ ~ -），再启动 magpie：</p>
          <pre className="wrap-anywhere rounded-md bg-[var(--mpi-surface)] p-2 text-xs whitespace-pre-wrap">
            <code>{"export MAGPIE_WEB_KEY='<替换为实际密钥>'\nmagpie serve --web=127.0.0.1:3430"}</code>
          </pre>
          <p>配置 m-pi，从标准输入提供相同的页面密钥：</p>
          <code className="block wrap-anywhere rounded-md bg-[var(--mpi-surface)] p-2 text-xs">npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key -</code>
          <p>配置完成后需要重启 m-pi。</p>
        </div>
      )}
      {embedUrl && (
        <iframe
          key={`${embedUrl}#${reloadToken}`}
          data-reload-token={reloadToken}
          src={embedUrl}
          title="magpie 供应商与模型"
          className="min-h-0 w-full flex-1 border-0"
        />
      )}
    </section>
  );
}
