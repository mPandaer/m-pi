import type { ReactNode, RefObject } from "react";
import type { SessionStatus } from "@shared/session.js";
import { ICON_PROPS, Menu, MoreHorizontal } from "../core/ui/icons.js";

export interface SessionScreenProps {
  title: string;
  status: SessionStatus;
  /** 最新一轮已停止；运行时忽略。 */
  stopped?: boolean;
  /** 会话异常退出的原因；非空时顶栏显示“出错”。 */
  error?: string | null;
  onOpenDrawer?(): void;
  onSessionActions?(): void;
  /** 抽屉关闭后把焦点还给抽屉入口（左上角的菜单按钮）。 */
  drawerOpenerRef?: RefObject<HTMLButtonElement | null>;
  children?: ReactNode;
}

/** 手机端会话屏：一行顶栏 + 内容区。内容区由调用方填充。 */
export function SessionScreen({
  title,
  status,
  stopped = false,
  error = null,
  onOpenDrawer,
  onSessionActions,
  drawerOpenerRef,
  children,
}: SessionScreenProps) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--mpi-border)] px-2">
        <button
          type="button"
          ref={drawerOpenerRef}
          aria-label="打开项目列表"
          onClick={onOpenDrawer}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--mpi-text)] transition active:bg-[var(--mpi-hover)]"
        >
          <Menu {...ICON_PROPS} size={20} data-icon="menu" />
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--mpi-strong)]">
          {title}
        </h1>
        {status === "running" ? (
          <span className="shrink-0 text-xs text-[var(--mpi-muted)]">运行中</span>
        ) : null}
        {error !== null && error !== "" ? (
          <span className="shrink-0 text-xs text-[var(--mpi-danger)]">出错</span>
        ) : stopped ? (
          <span className="shrink-0 text-xs text-[var(--mpi-muted)]">已停止</span>
        ) : null}
        <button
          type="button"
          aria-label="会话操作"
          onClick={onSessionActions}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--mpi-text)] transition active:bg-[var(--mpi-hover)]"
        >
          <MoreHorizontal {...ICON_PROPS} size={20} data-icon="more" />
        </button>
      </header>
      {/* 内容区是列向 flex：对话流用 flex-1 撑满，输入区固定在底部。
          纵向溢出在这里裁切，页面本身不滚动；命令面板走 fixed 定位，不受这里裁切。 */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>
    </div>
  );
}
