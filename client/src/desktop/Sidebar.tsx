import { useRef } from "react";
import { useScrollActivity } from "../core/hooks/useScrollActivity.js";
import { ICON_PROPS, Plus, Settings } from "../core/ui/icons.js";
import type { Project, SessionSummary } from "@shared/types.js";
import { EmptyState } from "./EmptyState.js";
import { ProjectGroup } from "./ProjectGroup.js";

export interface SidebarProps {
  projects: Project[];
  sessions: SessionSummary[];
  selectedId: string | null;
  collapsed: ReadonlySet<string>;
  needsActionIds?: ReadonlySet<string>;
  onSelect(id: string): void;
  onToggleProject(path: string): void;
  onAddProject(): void;
  onNewSession(projectPath: string): void;
  onProjectSettings?(project: Project): void;
  onRemoveProject?(project: Project): void;
  onRenameSession?(session: SessionSummary): void;
  onCloseSession?(session: SessionSummary): void;
  onRemoveSession?(session: SessionSummary): void;
  onOpenSettings?(): void;
}

export function Sidebar({
  projects,
  sessions,
  selectedId,
  collapsed,
  needsActionIds,
  onSelect,
  onToggleProject,
  onAddProject,
  onNewSession,
  onProjectSettings,
  onRemoveProject,
  onRenameSession,
  onCloseSession,
  onRemoveSession,
  onOpenSettings,
}: SidebarProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const onScroll = useScrollActivity(scrollRef);

  return (
    <nav aria-label="项目与会话" className="flex h-full flex-col">
      <div ref={scrollRef} onScroll={onScroll} data-testid="sidebar-scroll" role="region" aria-label="会话列表" tabIndex={0} className="mpi-scroll-y min-h-0 flex-1 px-2 py-2">
        {projects.length === 0 ? (
          <EmptyState
            className="px-2 py-8"
            title="还没有项目"
            description="添加项目后即可在其中新建会话。"
          />
        ) : (
          projects.map((project) => (
            <ProjectGroup
              key={project.path}
              project={project}
              sessions={sessions.filter((session) => session.projectPath === project.path)}
              selectedId={selectedId}
              collapsed={collapsed.has(project.path)}
              needsActionIds={needsActionIds}
              onSelect={onSelect}
              onToggle={() => onToggleProject(project.path)}
              onNewSession={() => onNewSession(project.path)}
              onSettings={onProjectSettings}
              onRemove={onRemoveProject}
              onRenameSession={onRenameSession}
              onCloseSession={onCloseSession}
              onRemoveSession={onRemoveSession}
            />
          ))
        )}
      </div>

      <div className="border-t border-[var(--mpi-border)] p-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onAddProject}
            className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-2 text-left text-sm text-neutral-400 transition hover:bg-[var(--mpi-hover)] hover:text-neutral-100"
          >
            <Plus {...ICON_PROPS} data-icon="plus" />
            添加项目…
          </button>
          {onOpenSettings === undefined ? null : (
            <button
              type="button"
              aria-label="设置"
              title="设置"
              onClick={onOpenSettings}
              className="flex shrink-0 items-center justify-center rounded-md p-2.5 text-neutral-400 transition hover:bg-[var(--mpi-hover)] hover:text-neutral-100"
            >
              <Settings {...ICON_PROPS} data-icon="settings" />
            </button>
          )}
        </div>
      </div>
    </nav>
  );
}
