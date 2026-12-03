import { isUnread, type SessionSummary } from "@shared/types.js";
import type { SessionStatus } from "@shared/session.js";

/** 状态点的配色；两端共用，桌面用 class、手机行内联或 class 均可。 */
export const SESSION_STATUS_DOT: Record<SessionStatus, string> = {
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
