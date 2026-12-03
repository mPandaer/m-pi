import { useEffect, useRef, type ReactNode } from "react";

export interface InfoSheetProps {
  open: boolean;
  title: string;
  /** 说明正文；调用方按当前状态决定渲染哪几段。 */
  children?: ReactNode;
  /** 说明下方、分隔线之后的操作区；调用方按当前状态决定给哪几个。 */
  actions?: ReactNode;
  onClose(): void;
}

/**
 * 「关于这个页面」底部弹层：手机端只把说明收在这里，页面上不再铺段落。
 * 遮罩、Esc 与底部按钮都能关闭；打开时焦点落在弹层上，不主动拉起软键盘。
 */
export function InfoSheet({ open, title, children, actions, onClose }: InfoSheetProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus({ preventScroll: true });

    function onKeyDown(event: KeyboardEvent): void {
      // 中文输入法组合期间的 Esc 属于输入法。
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <>
      <div
        data-testid="info-sheet-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 z-[49] bg-black/60"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-testid="info-sheet"
        className="absolute inset-x-0 bottom-0 z-50 flex max-h-[70%] flex-col rounded-t-2xl border-t border-[var(--mpi-border)] bg-[var(--mpi-surface)] pb-[env(safe-area-inset-bottom)] outline-none"
      >
        <div aria-hidden="true" className="mx-auto my-2 h-1 w-9 shrink-0 rounded-full bg-[#55585e]" />
        <h2 className="shrink-0 px-4 pb-2 text-sm font-semibold text-[var(--mpi-strong)]">{title}</h2>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-2 text-[13px] leading-relaxed text-[var(--mpi-text)]">
          {children}
        </div>
        <div className="shrink-0 border-t border-[var(--mpi-border)] p-3">
          {actions === undefined ? null : <div className="mb-2 flex flex-col gap-1">{actions}</div>}
          <button
            type="button"
            onClick={onClose}
            className="min-h-12 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] text-[15px] text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)]"
          >
            知道了
          </button>
        </div>
      </div>
    </>
  );
}
