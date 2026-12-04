import { useEffect, useRef, useState } from "react";
import { isUnread, type SessionSummary } from "@shared/types.js";
import type { SessionStatus } from "@shared/session.js";
import { SESSION_STATUS_DOT, SESSION_STATUS_LABEL, sessionStatus } from "../core/session-status.js";
import { useCollapsedProjects } from "../core/hooks/useCollapsedProjects.js";
import { ChevronDown, ChevronRight, ICON_PROPS, MoreHorizontal, Plus, Settings, X } from "../core/ui/icons.js";
import { useAppStore } from "../core/store/app.js";
import { ProjectActions } from "./sheets/ProjectActions.js";
import { ProjectPicker } from "./sheets/ProjectPicker.js";
import type { TopLayerControl } from "./useTopLayer.js";

export interface DrawerProps {
  open: boolean;
  onClose(): void;
  onSelectSession(id: string): void;
  /** 在指定项目里新建会话；失败时抽屉留在原地显示原因。 */
  onCreateSessionIn(path: string): Promise<void>;
  /** 进入设置页；抽屉由调用方随会话屏一起收起。 */
  onOpenSettings(): void;
  /** 手机壳的单一浮层状态：抽屉里的动作表与项目列表都开在这一层上。 */
  topLayer: TopLayerControl;
  listError: string | null;
  loadingLists: boolean;
  reloadLists(): Promise<void>;
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

/** 抽屉里的时间：一分钟内「刚刚」，一小时内「N 分钟前」，今天/昨天带时刻，更早只写日期。 */
function formatRelativeTime(iso: string): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const now = new Date();
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const clock = `${pad(then.getHours())}:${pad(then.getMinutes())}`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (then.getTime() >= startOfToday) return `今天 ${clock}`;
  if (then.getTime() >= startOfToday - 86_400_000) return `昨天 ${clock}`;
  return `${then.getMonth() + 1} 月 ${then.getDate()} 日`;
}

/**
 * 手机端抽屉：项目折叠组 + 两行会话 + 行尾动作按钮 + 末尾「设置」+ 右下浮动新建按钮。
 * 关闭时整块 `inert` + `aria-hidden`，只剩滑出动画占位；焦点由调用方还给 `☰`。
 */
export function Drawer({
  open,
  onClose,
  onSelectSession,
  onCreateSessionIn,
  onOpenSettings,
  topLayer,
  listError,
  loadingLists,
  reloadLists,
}: DrawerProps) {
  const projects = useAppStore((state) => state.projects);
  const sessions = useAppStore((state) => state.sessions);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const needsAction = useAppStore((state) => state.needsAction);
  const { collapsed, toggle } = useCollapsedProjects();

  const [error, setError] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) closeButtonRef.current?.focus();
  }, [open]);

  function createSessionIn(path: string): void {
    topLayer.close();
    setError(null);
    void onCreateSessionIn(path).catch((cause: unknown) => {
      setError(cause instanceof Error && cause.message ? cause.message : "新建会话失败");
    });
  }

  return (
    <>
      {open ? (
        <div
          data-testid="mobile-drawer-backdrop"
          aria-hidden="true"
          onClick={onClose}
          className="absolute inset-0 z-[39] bg-black/60"
        />
      ) : null}

      <aside
        data-testid="mobile-drawer"
        aria-label="项目与会话"
        aria-hidden={!open}
        inert={!open}
        style={{ width: "min(320px, 84vw)", top: "var(--mpi-safe-top)", bottom: "var(--mpi-safe-bottom)" }}
        className={`absolute inset-y-0 left-0 z-40 flex flex-col border-r border-[var(--mpi-border)] bg-[var(--mpi-sidebar)] transition-transform duration-200 motion-reduce:transition-none ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex h-11 shrink-0 items-center justify-between pl-3">
          <span className="text-sm font-semibold tracking-tight text-[var(--mpi-strong)]">m-pi</span>
          <button
            type="button"
            ref={closeButtonRef}
            aria-label="关闭项目列表"
            onClick={onClose}
            className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
          >
            <X {...ICON_PROPS} size={20} data-icon="close" />
          </button>
        </div>

        {error === null ? null : (
          <p role="alert" className="shrink-0 px-3 pb-2 text-xs text-[var(--mpi-danger)]">{error}</p>
        )}

        <div
          data-testid="drawer-list"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2"
          // 96px 让滚动到底的最后一行越过浮动新建按钮；再加安全区，横屏缩短时同一行仍可点。
          style={{ paddingBottom: "calc(96px + env(safe-area-inset-bottom, 0px))" }}
        >
          {listError === null ? null : (
            <div className="flex items-center justify-between gap-2 px-2 text-xs text-[var(--mpi-danger)]">
              <span role="alert" className="min-w-0 break-words">{listError}</span>
              <button type="button" disabled={loadingLists} onClick={() => void reloadLists()}
                className="min-h-11 min-w-11 shrink-0 text-[var(--mpi-focus)]">重试</button>
            </div>
          )}
          {projects.length === 0 ? (
            <p className="px-2 py-8 text-center text-sm text-[var(--mpi-muted)]">还没有项目</p>
          ) : (
            projects.map((project) => {
              const projectSessions = sessions.filter((session) => session.projectPath === project.path);
              const unreadCount = projectSessions.filter(isUnread).length;
              const isCollapsed = collapsed.has(project.path);
              return (
                <section key={project.path} className="py-1">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => toggle(project.path)}
                      aria-expanded={!isCollapsed}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-2 text-left text-[13px] font-semibold text-[var(--mpi-strong)]"
                    >
                      <span aria-hidden="true" className="flex w-3 shrink-0 justify-center text-[var(--mpi-muted)]">
                        {isCollapsed
                          ? <ChevronRight {...ICON_PROPS} size={12} data-icon="collapsed" />
                          : <ChevronDown {...ICON_PROPS} size={12} data-icon="expanded" />}
                      </span>
                      <span className="truncate">{project.name}</span>
                      {unreadCount > 0 ? (
                        <span
                          aria-label={`${unreadCount} 个未读`}
                          className="shrink-0 rounded-full bg-amber-400 px-1.5 text-[10px] font-semibold leading-4 text-neutral-950"
                        >
                          {unreadCount}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      aria-label={`项目操作：${project.name}`}
                      onClick={() => topLayer.open({ kind: "project-actions", project })}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
                    >
                      <MoreHorizontal {...ICON_PROPS} size={20} data-icon="more" />
                    </button>
                  </div>

                  {isCollapsed ? null : (
                    <ul className="ml-2 border-l border-[var(--mpi-border)] pl-1.5">
                      {projectSessions.map((session) => (
                        <SessionRowItem
                          key={session.id}
                          session={session}
                          selected={session.id === selectedSessionId}
                          needsAction={needsAction[session.id] === true}
                          onSelect={onSelectSession}
                          onOpenActions={(target) => topLayer.open({ kind: "session-actions", session: target })}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })
          )}

          {/* 列表末尾留白，避开浮动新建按钮。 */}
          <div className="mt-2 border-t border-[var(--mpi-border)] pt-1">
            <button type="button" onClick={() => topLayer.open({ kind: "add-project" })}
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-1 text-left text-[13px] text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]">
              <span aria-hidden="true" className="flex w-4 shrink-0 justify-center">
                <Plus {...ICON_PROPS} data-icon="plus" />
              </span>
              添加项目
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-1 text-left text-[13px] text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
            >
              <span aria-hidden="true" className="flex w-4 shrink-0 justify-center">
                <Settings {...ICON_PROPS} data-icon="settings" />
              </span>
              <span>设置</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          aria-label="新建会话"
          onClick={() => topLayer.open(projects.length === 0 ? { kind: "add-project" } : { kind: "project-picker" })}
          className="absolute bottom-4 right-4 z-10 flex size-14 items-center justify-center rounded-full bg-[var(--mpi-action)] text-white shadow-lg active:bg-[#3c68bf]"
        >
          <Plus {...ICON_PROPS} size={24} data-icon="new-session" />
        </button>
      </aside>

      {topLayer.layer.kind === "project-actions" || topLayer.layer.kind === "add-project" ? (
        <ProjectActions
          key={topLayer.layer.kind === "project-actions" ? topLayer.layer.project.path : "add"}
          project={topLayer.layer.kind === "project-actions" ? topLayer.layer.project : null}
          onClose={topLayer.close}
          onCreateSessionIn={createSessionIn}
        />
      ) : null}
      <ProjectPicker
        open={topLayer.layer.kind === "project-picker"}
        projects={projects}
        onPick={createSessionIn}
        onClose={topLayer.close}
      />
    </>
  );
}

interface SessionRowItemProps {
  session: SessionSummary;
  selected: boolean;
  needsAction: boolean;
  onSelect(id: string): void;
  onOpenActions(session: SessionSummary): void;
}

function SessionRowItem({
  session,
  selected,
  needsAction,
  onSelect,
  onOpenActions,
}: SessionRowItemProps) {
  const status: SessionStatus = sessionStatus(session);
  return (
    <li
      className={`mt-0.5 flex items-start rounded-md ${selected ? "bg-[var(--mpi-selected)]" : ""}`}
    >
      <button
        type="button"
        onClick={() => onSelect(session.id)}
        aria-current={selected ? "true" : undefined}
        className="flex min-h-11 min-w-0 flex-1 flex-col items-start py-2 pl-2 text-left"
      >
        <span className="flex w-full items-center gap-1.5">
          <span
            aria-hidden="true"
            className={`h-[7px] w-[7px] shrink-0 rounded-full ${SESSION_STATUS_DOT[status]}`}
          />
          <span
            title={session.title}
            className={`min-w-0 flex-1 truncate text-[13px] ${
              selected ? "font-medium text-[var(--mpi-strong)]" : "text-[var(--mpi-text)]"
            }`}
          >
            {session.title}
          </span>
        </span>
        <span className="flex items-center gap-1 pl-[13px] text-[11px] text-[var(--mpi-muted)]">
          {needsAction ? (
            <span className="rounded bg-blue-900 px-1 text-[10px] font-medium leading-4 text-blue-200">
              需要操作
            </span>
          ) : null}
          <span>{SESSION_STATUS_LABEL[status]}</span>
          <span aria-hidden="true">·</span>
          <span>{formatRelativeTime(session.lastActivityAt)}</span>
          {session.lastError === null ? null : (
            <span className="text-[var(--mpi-danger)]" title={session.lastError}>出错</span>
          )}
        </span>
      </button>
      <button
        type="button"
        aria-label={`会话操作：${session.title}`}
        onClick={() => onOpenActions(session)}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--mpi-muted)] active:bg-[var(--mpi-hover)]"
      >
        <MoreHorizontal {...ICON_PROPS} size={20} data-icon="more" />
      </button>
    </li>
  );
}
