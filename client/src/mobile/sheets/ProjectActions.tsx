import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { Project } from "@shared/types.js";
import { useAppStore } from "../../core/store/app.js";
import { ActionSheet } from "../ActionSheet.js";
import { ICON_PROPS, Plus, Settings, Trash2 } from "../../core/ui/icons.js";
import { ProjectDirectoryPicker } from "./ProjectDirectoryPicker.js";

interface ProjectActionsProps {
  /** 添加时传 null，其余操作使用打开动作表时的项目。 */
  project: Project | null;
  onClose(): void;
  onCreateSessionIn(path: string): void;
}

/** 添加、编辑与移除共用一个浮层。关闭后把焦点还给抽屉里的入口。 */
export function ProjectActions({ project, onClose, onCreateSessionIn }: ProjectActionsProps) {
  const [mode, setMode] = useState<"add" | "menu" | "edit" | "remove">(project === null ? "add" : "menu");
  const [path, setPath] = useState(project?.path ?? "");
  const [name, setName] = useState(project?.name ?? "");
  const [trustProject, setTrustProject] = useState(project?.trustProject ?? false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const formId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;
    const trimmedPath = path.trim();
    const trimmedName = name.trim();
    if (mode === "add" && !trimmedPath.startsWith("/")) {
      setError("请输入项目绝对路径");
      return;
    }
    if (mode === "edit" && trimmedName === "") {
      setError("项目名称不能为空");
      return;
    }
    setError(null);
    setPending(true);
    try {
      const store = useAppStore.getState();
      if (project === null) await store.createProject({ path: trimmedPath, trustProject });
      else if (mode === "edit") await store.updateProject(project.path, { name: trimmedName, trustProject });
      // 移除项目时 store 已同步剪掉项目行与会话行，不再依赖列表刷新。
      else await store.removeProject(project.path);
      if (mounted.current) onClose();
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error && cause.message ? cause.message : "操作失败，请重试");
        setPending(false);
      }
    }
  }

  if (mode === "menu" && project !== null) {
    return (
      <ActionSheet open title={project.name} onClose={onClose} items={[
        { label: "新建会话", icon: <Plus {...ICON_PROPS} data-icon="new-session" />, onSelect: () => onCreateSessionIn(project.path) },
        { label: "项目设置", icon: <Settings {...ICON_PROPS} data-icon="project-settings" />, onSelect: () => setMode("edit") },
        { label: "移除项目", icon: <Trash2 {...ICON_PROPS} data-icon="remove" />, danger: true, onSelect: () => setMode("remove") },
      ]} />
    );
  }

  const removing = mode === "remove";
  const title = mode === "add" ? "添加项目" : removing ? "移除项目" : "项目设置";
  return (
    <ActionSheet open title={title} items={[]} initialFocus="cancel" onClose={() => { if (!pending) onClose(); }}
      footerAction={(
        <button type="submit" form={formId} disabled={pending}
          className={`min-h-12 w-full rounded-lg text-white disabled:opacity-50 ${removing ? "bg-[var(--mpi-danger)]" : "bg-[var(--mpi-action)]"}`}>
          {removing ? "确认移除" : project === null ? "添加项目" : "保存"}
        </button>
      )}>
      <form id={formId} onSubmit={(event) => void save(event)} className="space-y-3 text-sm">
        {removing && project !== null ? (
          <p>确定移除项目“{project.name}”？该项目下正在运行的会话会先被结束，pi 会话文件保留在磁盘上。</p>
        ) : (
          <>
            {project === null ? (
              <>
                <label className="block">
                  项目路径
                  <input value={path} onChange={(event) => setPath(event.target.value)} disabled={pending}
                    placeholder="/home/me/projects/example" autoCapitalize="none" spellCheck={false}
                    className="mt-1 block min-h-11 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-3 text-base" />
                </label>
                <ProjectDirectoryPicker path={path} onNavigate={setPath} />
              </>
            ) : (
              <label className="block">
                项目名称
                <input value={name} onChange={(event) => setName(event.target.value)} disabled={pending}
                  className="mt-1 block min-h-11 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] px-3 text-base" />
              </label>
            )}
            <div>
              <label className="flex min-h-11 items-center gap-2">
                <input type="checkbox" checked={trustProject} onChange={(event) => setTrustProject(event.target.checked)} disabled={pending} />
                信任并加载该项目的 .pi 配置、技能与扩展
              </label>
              <p className="text-xs text-[var(--mpi-muted)]">
                默认不信任。项目里的 AGENTS.md、CLAUDE.md 等上下文文件无论是否信任都会加载。
                信任设置只影响之后启动的会话；已在运行的会话保持启动时的信任状态。
              </p>
            </div>
          </>
        )}
        {error === null ? null : <p role="alert" className="text-[var(--mpi-danger)]">{error}</p>}
      </form>
    </ActionSheet>
  );
}
