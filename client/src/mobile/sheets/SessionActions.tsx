import type { SessionSummary } from "@shared/types.js";
import { useAppStore } from "../../core/store/app.js";
import { useSessionStore } from "../../core/store/session.js";
import { ActionSheet, type ActionSheetItem } from "../ActionSheet.js";
import { Download, ICON_PROPS, Pencil, Power, Trash2 } from "../../core/ui/icons.js";

export interface SessionActionsProps {
  /** 打开动作表的会话；`null` 表示关闭。 */
  session: SessionSummary | null;
  onClose(): void;
}

function reportFailure(error: unknown): void {
  window.alert(error instanceof Error && error.message ? error.message : "操作失败，请重试");
}

/** 会话动作表：重命名 / 关闭进程 / 导出会话 / 从列表移除。 */
export function SessionActions({ session, onClose }: SessionActionsProps) {
  const renameSession = useAppStore((state) => state.renameSession);
  const removeSession = useAppStore((state) => state.removeSession);
  const closeSession = useSessionStore((state) => state.closeSession);

  if (session === null) return null;

  const items: ActionSheetItem[] = [
    {
      label: "重命名",
      icon: <Pencil {...ICON_PROPS} data-icon="rename" />,
      onSelect: () => {
        onClose();
        const title = window.prompt("新的会话名称", session.title);
        if (title === null || title.trim() === "") return;
        void renameSession(session.id, title.trim()).catch(reportFailure);
      },
    },
    {
      label: "关闭进程",
      icon: <Power {...ICON_PROPS} data-icon="close-session" />,
      onSelect: () => {
        onClose();
        if (!window.confirm(`确定结束会话“${session.title}”的 pi 进程？对话内容已保存在磁盘上。`)) return;
        closeSession(session.id);
      },
    },
    {
      label: "导出会话",
      icon: <Download {...ICON_PROPS} data-icon="export" />,
      onSelect: () => {
        onClose();
        window.open(
          `/api/sessions/${encodeURIComponent(session.id)}/export?format=html`,
          "_blank",
          "noopener,noreferrer",
        );
      },
    },
    {
      label: "从列表移除",
      icon: <Trash2 {...ICON_PROPS} data-icon="remove" />,
      danger: true,
      onSelect: () => {
        onClose();
        if (!window.confirm(`确定从列表移除会话“${session.title}”？pi 会话文件会保留在磁盘上。`)) return;
        void removeSession(session.id).catch(reportFailure);
      },
    },
  ];

  return <ActionSheet open title={session.title} items={items} onClose={onClose} />;
}
