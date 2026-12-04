import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

export interface ActionSheetItem {
  label: string;
  /** 条目前的矢量图标，例如 <Pencil {...ICON_PROPS} />。 */
  icon?: ReactNode;
  /** 第二行说明，例如项目路径。 */
  description?: string;
  /** 破坏性操作：红色文字。 */
  danger?: boolean;
  onSelect(): void;
}

export interface ActionSheetProps {
  open: boolean;
  title: string;
  items: readonly ActionSheetItem[];
  /** 打开时焦点落在哪里：第一个条目（默认）或底部「取消」。 */
  initialFocus?: "first" | "cancel";
  /** 条目上方的自定义内容，例如只读的完整路径。 */
  children?: ReactNode;
  /** 底部关闭键的文字；默认「取消」。只读浮层用「关闭」。 */
  cancelLabel?: string;
  footerAction?: ReactNode;
  onClose(): void;
}

/**
 * 底部动作表：标题 + 条目 + 底部「取消」。遮罩、Esc 与取消都能关闭。
 * 打开时焦点进入第一个条目，Tab/Shift+Tab 在表内循环（`aria-modal` 不能只是声明），
 * 关闭后焦点回到打开它的元素（手机上没有键盘时靠这一条找回位置）。
 * 危险操作用 `initialFocus="cancel"`：长按 Enter 先落在「取消」上，不会直接确认。
 */
export function ActionSheet({ open, title, items, initialFocus = "first", children, cancelLabel = "取消", footerAction, onClose }: ActionSheetProps) {
  const restoreFocus = useRef<HTMLElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    restoreFocus.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

    const controls = (): HTMLElement[] => {
      const sheet = sheetRef.current;
      return sheet === null ? [] : Array.from(sheet.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled)",
      ));
    };
    const list = controls();
    (initialFocus === "cancel" ? sheetRef.current?.querySelector<HTMLButtonElement>("[data-sheet-cancel]") : list[0])?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const list = controls();
      const first = list[0];
      const last = list[list.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && list.includes(active);
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const target = restoreFocus.current;
      restoreFocus.current = null;
      if (target !== null && target.isConnected) target.focus();
    };
  }, [open, initialFocus]);

  if (!open) return null;

  return (
    <>
      <div
        data-testid="action-sheet-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 z-[49] bg-black/60"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="absolute inset-x-0 bottom-0 z-50 flex max-h-[84%] flex-col rounded-t-2xl border-t border-[var(--mpi-border)] bg-[var(--mpi-surface)] pb-[env(safe-area-inset-bottom)]"
      >
        <div aria-hidden="true" className="mx-auto my-2 h-1 w-9 shrink-0 rounded-full bg-[#55585e]" />
        <h2 className="shrink-0 px-4 pb-2 text-sm font-semibold text-[var(--mpi-strong)]">{title}</h2>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {children === undefined ? null : <div className="px-4 pb-2">{children}</div>}
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={item.onSelect}
              className={`flex min-h-12 w-full items-center gap-3 border-t border-[var(--mpi-border)] px-4 py-3 text-left text-[15px] active:bg-[var(--mpi-hover)] ${
                item.danger === true ? "text-[var(--mpi-danger)]" : "text-[var(--mpi-strong)]"
              }`}
            >
              {item.icon === undefined ? null : (
                <span aria-hidden="true" className="flex w-5 shrink-0 justify-center opacity-80">
                  {item.icon}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block">{item.label}</span>
                {item.description === undefined ? null : (
                  <span className="mt-0.5 block text-xs text-[var(--mpi-muted)]">{item.description}</span>
                )}
              </span>
            </button>
          ))}
        </div>
        <div className="flex shrink-0 gap-2 border-t border-[var(--mpi-border)] p-3">
          <button
            type="button"
            data-sheet-cancel=""
            onClick={onClose}
            className="min-h-12 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] text-[15px] text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)]"
          >
            {cancelLabel}
          </button>
          {footerAction}
        </div>
      </div>
    </>
  );
}
