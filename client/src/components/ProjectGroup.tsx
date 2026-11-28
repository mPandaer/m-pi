import { useEffect, useState } from "react";
import { isUnread, type Project, type SessionSummary } from "@shared/types.js";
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
        className="group flex items-center gap-1 rounded-md px-1"
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1.5 text-left text-sm font-medium text-neutral-200 hover:text-neutral-50"
        >
          <span aria-hidden="true" className="w-3 shrink-0 text-xs text-neutral-500">
            {collapsed ? "▸" : "▾"}
          </span>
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
          className="shrink-0 rounded px-1.5 py-0.5 text-neutral-400 opacity-0 transition hover:bg-neutral-800 hover:text-neutral-100 group-hover:opacity-100 focus:opacity-100"
        >
          ＋
        </button>
      </div>

      {collapsed ? null : (
        <ul className="mt-0.5 space-y-0.5 pl-4">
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
          className="min-w-36 rounded-md border border-neutral-700 bg-neutral-900 py-1 text-sm shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left hover:bg-neutral-800"
            onClick={() => {
              setMenu(null);
              onSettings?.(project);
            }}
          >
            项目设置
          </button>
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left text-red-400 hover:bg-neutral-800"
            onClick={() => {
              setMenu(null);
              onRemove?.(project);
            }}
          >
            移除项目
          </button>
        </div>
      )}
    </section>
  );
}
