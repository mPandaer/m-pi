import { useEffect, useState } from "react";
import type { SessionStatus } from "@shared/session.js";
import type { StopStatus } from "../core/store/session.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import type { ModelAnchor } from "./ModelPicker.js";
import { SESSION_STATUS_LABEL } from "../core/session-status.js";
import { Download, ICON_PROPS, MoreHorizontal, Pencil, Power, Trash2 } from "../core/ui/icons.js";

export interface SessionHeaderProps {
  title: string;
  projectPath: string;
  status: SessionStatus;
  /** 会话异常退出时由快照携带；非空且不在运行时显示“重新连接”。 */
  error?: string | null;
  /** 打开模型与思考级别选择器；参数为按钮的视口位置。 */
  onOpenModel?(anchor: ModelAnchor): void;
  /** 当前会话的停止状态；`null` 表示没有待确认的停止请求。 */
  stopStatus?: StopStatus | null;
  /** 视图已同步且连接可用；不可用时停止与发送都不可操作。 */
  stopReady?: boolean;
  onStop?(): void;
  onReconnect?(): void;
  onRename?(): void;
  onCloseProcess?(): void;
  onRemove?(): void;
  onExport?(): void;
}

type PendingAction = "rename" | "close" | "remove";

export function SessionHeader({
  title,
  projectPath,
  status,
  error = null,
  onOpenModel,
  stopStatus = null,
  stopReady = true,
  onStop,
  onReconnect,
  onRename,
  onCloseProcess,
  onRemove,
  onExport,
}: SessionHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const running = status === "running";
  const reconnectable = !running && error !== null && error !== "";
  const stopLabel = stopStatus === "unknown"
    ? "停止状态未知"
    : stopStatus === "requested" ? "正在停止" : "停止";

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  function choose(action: () => void): void {
    setMenuOpen(false);
    action();
  }

  function confirmPending(): void {
    const action = pending;
    setPending(null);
    if (action === "rename") onRename?.();
    else if (action === "close") onCloseProcess?.();
    else if (action === "remove") onRemove?.();
  }

  const actions = (
    <div className="relative flex shrink-0 items-center gap-2">
      {onOpenModel === undefined ? null : (
        <button
          type="button"
          aria-label="模型与思考级别"
          aria-haspopup="dialog"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenModel({
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height,
              trigger: event.currentTarget,
            });
          }}
          className="rounded-md border border-[var(--mpi-border)] px-2.5 py-1 text-xs text-neutral-200 transition hover:bg-[var(--mpi-hover)]"
        >
          模型
        </button>
      )}
      {running ? (
        <button
          type="button"
          onClick={onStop}
          disabled={stopStatus !== null || !stopReady}
          className="rounded-md border border-[var(--mpi-border)] px-2.5 py-1 text-xs text-neutral-200 transition hover:bg-[var(--mpi-hover)] disabled:cursor-not-allowed disabled:text-[var(--mpi-muted)]"
        >
          {stopLabel}
        </button>
      ) : reconnectable ? (
        <button
          type="button"
          onClick={onReconnect}
          className="rounded-md border border-amber-700 px-2.5 py-1 text-xs text-amber-200 transition hover:bg-amber-900/50"
        >
          重新连接
        </button>
      ) : null}

      <button
        type="button"
        aria-label="会话操作"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
        className="flex items-center justify-center rounded-md border border-[var(--mpi-border)] px-2 py-1 text-xs text-neutral-300 transition hover:bg-[var(--mpi-hover)]"
      >
        <MoreHorizontal {...ICON_PROPS} size={14} data-icon="more" />
      </button>

      {menuOpen ? (
        <div
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
          className="absolute right-0 top-full z-40 mt-1 min-w-32 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] py-1 text-sm shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--mpi-hover)]"
            onClick={() => choose(() => setPending("rename"))}
          >
            <Pencil {...ICON_PROPS} data-icon="rename" />
            重命名
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--mpi-hover)]"
            onClick={() => choose(() => setPending("close"))}
          >
            <Power {...ICON_PROPS} data-icon="close-session" />
            关闭进程
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--mpi-hover)]"
            onClick={() => choose(() => onExport?.())}
          >
            <Download {...ICON_PROPS} data-icon="export" />
            导出
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-[var(--mpi-hover)]"
            onClick={() => choose(() => setPending("remove"))}
          >
            <Trash2 {...ICON_PROPS} data-icon="remove" />
            从列表移除
          </button>
        </div>
      ) : null}
    </div>
  );

  const dialogs = (
    <>
      {pending === "rename" ? (
        <ConfirmDialog
          title="重命名会话"
          message={`确定重命名会话“${title}”？`}
          confirmLabel="重命名"
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      ) : null}

      {pending === "close" ? (
        <ConfirmDialog
          title="关闭进程"
          message={`确定结束会话“${title}”的 pi 进程？对话内容已保存在磁盘上。`}
          confirmLabel="关闭进程"
          danger
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      ) : null}

      {pending === "remove" ? (
        <ConfirmDialog
          title="移除会话"
          message={`确定从列表移除会话“${title}”？pi 会话文件会保留在磁盘上。`}
          confirmLabel="移除"
          danger
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      ) : null}
    </>
  );

  return (
    <div className="flex items-start gap-3 border-b border-[var(--mpi-border)] px-4 py-3">
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-base font-semibold text-[var(--mpi-strong)]">{title}</h1>
        <p className="truncate text-xs text-[var(--mpi-muted)]">{projectPath}</p>
        <p className="text-xs text-[var(--mpi-muted)]">{SESSION_STATUS_LABEL[status]}</p>
        {error !== null && error !== "" ? (
          <p className="mt-1 whitespace-pre-wrap break-words text-xs text-red-300">{error}</p>
        ) : null}
      </div>
      {actions}
      {dialogs}
    </div>
  );
}
