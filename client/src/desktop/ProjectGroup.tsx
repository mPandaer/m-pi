import { useEffect, useState } from "react";
import { isUnread, type Project, type SessionSummary } from "@shared/types.js";
import { DisclosureIcon } from "../core/ui/DisclosureIcon.js";
import { ICON_PROPS, Plus, Settings, Trash2 } from "../core/ui/icons.js";
import { SessionRow } from "./SessionRow.js";

export interface ProjectGroupProps {
  project: Project;
  sessions: SessionSummary[];
  selectedId: string | null;
  collapsed: boolean;
  needsActionIds?: ReadonlySet<string>;
  onSelect(id: string): void;
  onToggle(): void;
  onNewSession(): void;
  onSettings?(project: Project): void;
  onRemove?(project: Project): void;
  onRenameSession?(session: SessionSummary): void;
  onCloseSession?(session: SessionSummary): void;
  onRemoveSession?(session: SessionSummary): void;
}

interface MenuPosition {
  x: number;
  y: number;
}

export function ProjectGroup({
  project,
  sessions,
  selectedId,
  collapsed,
  needsActionIds,
  onSelect,
  onToggle,
  onNewSession,
  onSettings,
  onRemove,
  onRenameSession,
  onCloseSession,
  onRemoveSession,
}: ProjectGroupProps) {
  const [menu, setMenu] = useState<MenuPosition | null>(null);
  const unreadCount = sessions.filter(isUnread).length;

  useEffect(() => {
    if (menu === null) return;
    const close = () => setMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  return (
    <section className="py-1">
      <div
        title={project.path}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        className="group flex items-center gap-1 rounded-md px-1 hover:bg-[var(--mpi-hover)] focus-within:bg-[var(--mpi-hover)]"
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1.5 text-left text-[13px] font-semibold text-[var(--mpi-strong)]"
        >
          <DisclosureIcon />
          <svg aria-hidden="true" focusable="false" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" className="size-4 shrink-0 text-[var(--mpi-muted)]">
            <path d="M2 4h4l2 2h6v7H2z" />
          </svg>
          <span className="truncate">{project.name}</span>
          {unreadCount > 0 ? (
            <span
              aria-label={`${unreadCount} 个未读`}
              title={`${unreadCount} 个未读`}
              className="shrink-0 rounded-full bg-amber-400 px-1.5 text-[10px] font-semibold leading-4 text-neutral-950"
            >
              {unreadCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onNewSession}
          aria-label={`在 ${project.name} 中新建会话`}
          title={`在 ${project.name} 中新建会话`}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-raised)] hover:text-[var(--mpi-strong)]"
        >
          <Plus {...ICON_PROPS} size={14} data-icon="new-session" />
        </button>
      </div>

      {collapsed ? null : (
        <ul className="ml-3 mt-0.5 space-y-0.5 border-l border-[var(--mpi-border)] pl-2.5">
          {sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              selected={session.id === selectedId}
              needsAction={needsActionIds?.has(session.id) ?? false}
              onSelect={onSelect}
              onRename={onRenameSession}
              onCloseProcess={onCloseSession}
              onRemove={onRemoveSession}
            />
          ))}
        </ul>
      )}

      {menu === null ? null : (
        <div
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
          style={{ position: "fixed", left: menu.x, top: menu.y, zIndex: 50 }}
          className="min-w-36 rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-surface)] py-1 text-sm shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--mpi-hover)]"
            onClick={() => {
              setMenu(null);
              onSettings?.(project);
            }}
          >
            <Settings {...ICON_PROPS} data-icon="project-settings" />
            项目设置
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-[var(--mpi-hover)]"
            onClick={() => {
              setMenu(null);
              onRemove?.(project);
            }}
          >
            <Trash2 {...ICON_PROPS} data-icon="remove" />
            移除项目
          </button>
        </div>
      )}
    </section>
  );
}
