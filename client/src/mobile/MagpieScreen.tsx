import { useEffect, useState, type ReactNode } from "react";
import type { MagpieStatus } from "@shared/magpie.js";
import { fetchMagpieStatus } from "../core/api.js";
import { InfoSheet } from "./sheets/InfoSheet.js";
import { ArrowLeft, ICON_PROPS, Info } from "../core/ui/icons.js";

export interface MagpieScreenProps {
  onBack(): void;
}

const SHEET_ACTION = "flex min-h-11 w-full shrink-0 items-center justify-center gap-1 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-3 text-sm text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)] disabled:opacity-50";

interface StatusResult {
  status: MagpieStatus | undefined;
  reloadToken: number;
  refreshError: string | null;
}

/** 信息弹层里的说明：按当前状态只挑相关的那几条，问题提示放在最前。 */
function infoContent(
  status: MagpieStatus | undefined,
  online: boolean,
  notice: string | undefined,
  refreshError: string | null,
): ReactNode {
  const version = status?.version;
  return (
    <>
      {notice === undefined ? null : <p className="text-[var(--mpi-warn)]">{notice}</p>}
      {refreshError === null ? null : <p className="text-[var(--mpi-danger)]">{refreshError}</p>}
      {status === undefined ? null : (
        <p className="text-[var(--mpi-muted)]">
          当前状态：{online ? "在线" : "离线"}
          {version === undefined ? "" : ` · magpie ${version}`}
        </p>
      )}
      {status?.configured === false ? (
        <>
          <p>设置至少 16 个字符的页面密钥（英文字母、数字或 . _ ~ -），再启动 magpie：</p>
          <pre className="wrap-anywhere whitespace-pre-wrap rounded-md bg-[var(--mpi-canvas)] p-2 text-xs">
            <code>{"export MAGPIE_WEB_KEY='<替换为实际密钥>'\nmagpie serve --web=127.0.0.1:3430"}</code>
          </pre>
          <p>配置 m-pi，从标准输入提供相同的页面密钥：</p>
          <code className="block wrap-anywhere rounded-md bg-[var(--mpi-canvas)] p-2 text-xs">
            npm run set-magpie -- --page-url http://127.0.0.1:3430 --page-key -
          </code>
          <p>配置完成后需要重启 m-pi。</p>
        </>
      ) : null}
      {status?.configured === true && status.embedUrl !== undefined ? (
        <p>
          从别的电脑登录订阅时，授权后浏览器会停在打不开的 localhost 地址，这是正常的——复制那条完整地址，粘回 magpie 的「Callback URL」框。
        </p>
      ) : null}
      {status?.configured === true ? (
        <p>新模型会在新会话或重连后出现在模型选择器中。运行中的 pi 不会重新读取 models.json。</p>
      ) : null}
      {status !== undefined && status.foreignProviders > 0 ? (
        <p>
          原有 {status.foreignProviders} 个供应商仍在 models.json 里（pi 继续可用）；要修改它们，在 magpie 里重建，或直接编辑该文件。
        </p>
      ) : null}
    </>
  );
}

/**
 * 手机端 magpie 嵌入页：顶部只有返回、标题与信息按钮，iframe 撑满剩余高度。
 * 主屏只有一行状态（在线/离线/未配置）＋未配置时的空态卡片；
 * 所有说明段落、刷新失败提示与刷新动作都收进信息弹层。
 */
export function MagpieScreen({ onBack }: MagpieScreenProps) {
  const [{ status, reloadToken, refreshError }, setResult] = useState<StatusResult>({
    status: undefined,
    reloadToken: 0,
    refreshError: null,
  });
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [infoOpen, setInfoOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchMagpieStatus().then(
      (nextStatus) => {
        if (cancelled) return;
        setResult((previous) => {
          // 从离线恢复时换一个 key 重载同一 URL：浏览器还留着上一次的 502 页面。
          const recovered = !previous.status?.pageReachable &&
            nextStatus.pageReachable === true && nextStatus.embedUrl !== undefined;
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

  function reloadPage(): void {
    setResult((previous) => ({ ...previous, reloadToken: previous.reloadToken + 1 }));
  }

  const embedUrl = status?.configured === true ? status.embedUrl : undefined;
  const online = status?.pageReachable === true;
  const unconfigured = status?.configured === false;
  const initialFailure = status === undefined && refreshError !== null;
  const notice = initialFailure ? "magpie 未运行；无法读取状态，请重试。" : status?.notice;
  // 未配置时的说明就是信息弹层里的配置步骤，不重复一遍状态提示。
  const shownNotice = unconfigured ? undefined : notice;
  const statusLabel = unconfigured ? "magpie 未配置" : online ? "magpie 在线" : "magpie 离线";

  // 顶栏只留返回、标题与信息按钮；状态刷新、重载 iframe、新标签页打开收在信息弹层底部。
  const infoActions = (
    <>
      <button type="button" className={SHEET_ACTION} disabled={loading} onClick={refreshStatus}>
        刷新状态
      </button>
      {embedUrl === undefined ? null : (
        <>
          <button type="button" className={SHEET_ACTION} onClick={reloadPage}>
            重新加载页面
          </button>
          <a href={embedUrl} target="_blank" rel="noopener noreferrer" className={SHEET_ACTION}>
            在新标签页打开 <span aria-hidden="true">↗</span>
          </a>
        </>
      )}
    </>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-[var(--mpi-border)] px-2">
        <button
          type="button"
          onClick={onBack}
          className="flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-sm text-[var(--mpi-focus)] active:bg-[var(--mpi-hover)]"
        >
          <ArrowLeft {...ICON_PROPS} data-icon="back" />
          设置
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--mpi-strong)]">模型与供应商</h1>
        <button
          type="button"
          aria-label="关于这个页面"
          onClick={() => setInfoOpen(true)}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
        >
          <Info {...ICON_PROPS} size={18} data-icon="info" />
        </button>
      </header>

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {status === undefined && !initialFailure ? (
          <p role="status" className="px-3 py-2 text-sm text-[var(--mpi-muted)]">正在读取 magpie 状态…</p>
        ) : (
          // 主屏只留一行状态：说明文字与重试都在信息按钮的弹层里。
          <p
            role="status"
            className={`shrink-0 border-b border-[var(--mpi-border)] px-3 py-2 text-xs ${
              online || unconfigured ? "text-[var(--mpi-muted)]" : "text-[var(--mpi-warn)]"
            }`}
          >
            {statusLabel}
          </p>
        )}

        {unconfigured ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="rounded-xl border border-dashed border-[var(--mpi-border)] bg-[var(--mpi-surface)] p-4">
              <h2 className="text-sm font-semibold text-[var(--mpi-strong)]">magpie 尚未配置</h2>
              <button
                type="button"
                onClick={() => setInfoOpen(true)}
                className="mt-3 min-h-10 rounded-lg border border-[var(--mpi-border)] px-3 text-sm text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)]"
              >
                查看配置方法
              </button>
            </div>
          </div>
        ) : embedUrl === undefined ? null : (
          <iframe
            key={`${embedUrl}#${reloadToken}`}
            data-reload-token={reloadToken}
            src={embedUrl}
            title="magpie 供应商与模型"
            className="min-h-0 w-full flex-1 border-0"
          />
        )}
      </main>

      <InfoSheet open={infoOpen} title="关于这个页面" actions={infoActions} onClose={() => setInfoOpen(false)}>
        {infoContent(status, online, shownNotice, refreshError)}
      </InfoSheet>
    </div>
  );
}
