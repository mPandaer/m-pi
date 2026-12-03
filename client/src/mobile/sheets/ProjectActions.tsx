import type { Project } from "@shared/types.js";
import { useAppStore } from "../../core/store/app.js";
import { ActionSheet, type ActionSheetItem } from "../ActionSheet.js";

export interface ProjectActionsProps {
  /** 打开动作表的项目；`null` 表示关闭。 */
  project: Project | null;
  onClose(): void;
  onCreateSessionIn(path: string): Promise<void>;
}

function reportFailure(error: unknown): void {
  window.alert(error instanceof Error && error.message ? error.message : "操作失败，请重试");
}

/** 项目动作表：新建会话 / 项目设置 / 移除项目。 */
export function ProjectActions({ project, onClose, onCreateSessionIn }: ProjectActionsProps) {
  const updateProject = useAppStore((state) => state.updateProject);
  const removeProject = useAppStore((state) => state.removeProject);

  if (project === null) return null;

  const items: ActionSheetItem[] = [
    {
      label: "新建会话",
      onSelect: () => {
        onClose();
        void onCreateSessionIn(project.path).catch(reportFailure);
      },
    },
    {
      label: "项目设置",
      onSelect: () => {
        onClose();
        const name = window.prompt("项目名称", project.name);
        if (name === null || name.trim() === "" || name.trim() === project.name) return;
        void updateProject(project.path, { name: name.trim() }).catch(reportFailure);
      },
    },
    {
      label: "移除项目",
      danger: true,
      onSelect: () => {
        onClose();
        if (!window.confirm(
          `确定移除项目“${project.name}”？该项目下正在运行的会话会先被结束，pi 会话文件保留在磁盘上。`,
        )) return;
        void removeProject(project.path).catch(reportFailure);
      },
    },
  ];

  return <ActionSheet open title={project.name} items={items} onClose={onClose} />;
}
