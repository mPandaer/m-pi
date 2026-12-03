import { useEffect, useState } from "react";
import type { MagpieStatus } from "@shared/magpie.js";
import { fetchMagpieStatus } from "../../lib/api.js";

const ACTION = "inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-sm transition enabled:hover:bg-[var(--mpi-hover)] focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)] disabled:opacity-50";

export function MagpieSettings({ narrow }: { narrow: boolean }) {
  const [status, setStatus] = useState<MagpieStatus | null>();
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchMagpieStatus().then(
      (nextStatus) => {
        if (cancelled) return;
        setStatus(nextStatus);
        setRetrying(false);
      },
      () => {
        if (cancelled) return;
        setStatus(null);
        setRetrying(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const embedUrl = status?.configured ? status.embedUrl : undefined;
  const online = status?.pageReachable === true;
  const notice = status === null ? "magpie 未运行；无法读取状态，请重试。" : status?.notice;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-[var(--mpi-border)] px-3 py-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <h1 className="text-sm font-semibold text-[var(--mpi-strong)]">模型与供应商</h1>
          {status?.version && <span className="text-xs text-[var(--mpi-muted)]">magpie {status.version}</span>}
          {status !== undefined && (
            <span
              role="img"
              aria-label={online ? "magpie 在线" : "magpie 离线"}
              title={online ? "在线" : "离线"}
              className={`size-2 shrink-0 rounded-full ${online ? "bg-[var(--mpi-focus)]" : "bg-[var(--mpi-danger)]"}`}
            />
          )}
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
      {status === undefined && <p className="px-3 py-2 text-sm text-[var(--mpi-muted)]" role="status">正在读取 magpie 状态…</p>}
      {notice && (
        <div className={`flex shrink-0 items-center gap-2 border-b border-[var(--mpi-border)] bg-[var(--mpi-surface)] px-3 text-sm ${status === null ? "text-[var(--mpi-danger)]" : "text-[var(--mpi-warn)]"}`}>
          <p role="status" className="min-w-0 flex-1 py-2 wrap-anywhere">{notice}</p>
          <button
            type="button"
            className={ACTION}
            disabled={retrying}
            onClick={() => {
              setRetrying(true);
              setAttempt((previous) => previous + 1);
            }}
          >
            重试
          </button>
        </div>
      )}
      {status && status.foreignProviders > 0 && (
        <p className="shrink-0 border-b border-[var(--mpi-border)] px-3 py-2 text-xs text-[var(--mpi-muted)]">
          原有 {status.foreignProviders} 个供应商仍在 models.json 里（pi 继续可用）；要修改它们，在 magpie 里重建，或直接编辑该文件。
        </p>
      )}
      {status?.configured === false && (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-sm">
          <h2 className="font-semibold text-[var(--mpi-strong)]">magpie 尚未配置</h2>
          <p>设置页面密钥环境变量，再启动 magpie：</p>
          <div className="space-y-1 rounded-md bg-[var(--mpi-surface)] p-2 text-xs">
            <code className="block wrap-anywhere">MAGPIE_WEB_KEY={"<16+ 位>"}</code>
            <code className="block wrap-anywhere">magpie serve --web=127.0.0.1:3430</code>
          </div>
          <p>配置 m-pi，从标准输入提供相同的页面密钥：</p>
          <code className="block wrap-anywhere rounded-md bg-[var(--mpi-surface)] p-2 text-xs">npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key -</code>
          <p>配置完成后需要重启 m-pi。</p>
        </div>
      )}
      {embedUrl && <iframe src={embedUrl} title="magpie 供应商与模型" className="min-h-0 w-full flex-1 border-0" />}
    </section>
  );
}
