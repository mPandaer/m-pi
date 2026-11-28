import { useEffect, useState } from "react";
import { isUnread, type SessionSummary } from "@shared/types.js";
import type { SessionStatus } from "@shared/session.js";

const STATUS_DOT: Record<SessionStatus, string> = {
  running: "bg-blue-500",
  "completed-unread": "bg-amber-400",
  "completed-read": "bg-neutral-500",
};

export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  running: "运行中",
  "completed-unread": "已完成未读",
  "completed-read": "已完成已读",
};

export function sessionStatus(session: SessionSummary): SessionStatus {
  if (session.running) return "running";
  return isUnread(session) ? "completed-unread" : "completed-read";
}

export interface SessionRowProps {
  session: SessionSummary;
  selected: boolean;
  /** 有待回答的扩展弹窗；由 WebSocket 状态派生，不新增会话状态。 */
  needsAction?: boolean;
  onSelect(id: string): void;
  onRename?(session: SessionSummary): void;
  onCloseProcess?(session: SessionSummary): void;
  onRemove?(session: SessionSummary): void;
}

interface MenuPosition {
  x: number;
  y: number;
}

export function SessionRow({ session, selected, needsAction = false, onSelect, onRename, onCloseProcess, onRemove }: SessionRowProps) {
  const [menu, setMenu] = useState<MenuPosition | null>(null);
  const status = sessionStatus(session);
  const unread = status === "completed-unread";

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

  function run(action: ((session: SessionSummary) => void) | undefined): void {
    setMenu(null);
    action?.(session);
  }

  return (
    <li className="relative">
      <button
        type="button"
        onClick={() => onSelect(session.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        aria-current={selected ? "true" : undefined}
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition hover:bg-neutral-800 ${
          selected ? "bg-neutral-800" : ""
        }`}
      >
        <span
          aria-label={SESSION_STATUS_LABEL[status]}
          title={SESSION_STATUS_LABEL[status]}
          className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[status]}`}
        />
        <span className={`truncate ${unread ? "font-semibold text-neutral-50" : "text-neutral-300"}`}>
          {session.title}
        </span>
        {needsAction ? (
          <span className="shrink-0 rounded bg-blue-900 px-1.5 text-[10px] font-medium leading-4 text-blue-200">
            需要操作
          </span>
        ) : null}
        {session.lastError ? <span aria-label="会话错误" title={session.lastError} className="text-red-400">!</span> : null}
      </button>

      {menu === null ? null : (
        <div
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
          style={{ position: "fixed", left: menu.x, top: menu.y, zIndex: 50 }}
          className="min-w-36 rounded-md border border-neutral-700 bg-neutral-900 py-1 text-sm shadow-xl"
        >
          <button type="button" role="menuitem" className="block w-full px-3 py-1.5 text-left hover:bg-neutral-800" onClick={() => run(onRename)}>
            重命名
          </button>
          <button type="button" role="menuitem" className="block w-full px-3 py-1.5 text-left hover:bg-neutral-800" onClick={() => run(onCloseProcess)}>
            关闭进程
          </button>
          <button type="button" role="menuitem" className="block w-full px-3 py-1.5 text-left text-red-400 hover:bg-neutral-800" onClick={() => run(onRemove)}>
            从列表移除
          </button>
        </div>
      )}
    </li>
  );
}
