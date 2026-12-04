import type { Project } from "@shared/types.js";
import { ActionSheet, type ActionSheetItem } from "../ActionSheet.js";

export interface ProjectPickerProps {
  open: boolean;
  projects: readonly Project[];
  onPick(path: string): void;
  onClose(): void;
}

/** 浮动新建按钮弹出的项目列表：选中在哪个项目里新建会话。 */
export function ProjectPicker({ open, projects, onPick, onClose }: ProjectPickerProps) {
  const items: ActionSheetItem[] = projects.map((project) => ({
    label: project.name,
    description: project.path,
    onSelect: () => onPick(project.path),
  }));

  return <ActionSheet open={open} title="在哪个项目里新建？" items={items} onClose={onClose} />;
}
