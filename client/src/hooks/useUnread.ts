import { useEffect, useMemo, useState } from "react";
import type { SessionSnapshot } from "@shared/session.js";
import { isUnread, type SessionSummary } from "@shared/types.js";
import { useAppStore } from "../store/app.js";

const MARK_READ_DELAY_MS = 1000;

export interface UseUnreadOptions {
  sessions: SessionSummary[];
  selectedId: string | null;
  snapshot: SessionSnapshot | null;
}

export interface UnreadState {
  unreadCount: number;
}

function documentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/**
 * 未读计数、页面标题与“可见且选中 1 秒后标记已读”。
 *
 * 只有当前会话的快照已到达（对话已渲染）并且页面可见时才标记已读；
 * 页面隐藏期间完成仍保持未读，避免把通知与已读同时闪一下。
 */
export function useUnread({ sessions, selectedId, snapshot }: UseUnreadOptions): UnreadState {
  const unreadCount = useMemo(() => sessions.filter(isUnread).length, [sessions]);
  const [visible, setVisible] = useState(documentVisible);
  const snapshotSessionId = snapshot?.sessionId ?? null;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = (): void => setVisible(documentVisible());
    document.addEventListener("visibilitychange", onChange);
    // 挂载时同步一次，覆盖测试或恢复页面时已经变化的状态。
    onChange();
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = unreadCount > 0 ? `(${unreadCount}) m-pi` : "m-pi";
  }, [unreadCount]);

  useEffect(() => {
    if (!visible || selectedId === null) return;
    if (snapshotSessionId !== selectedId) return;
    const session = sessions.find((item) => item.id === selectedId);
    if (session === undefined || !isUnread(session)) return;

    const timer = setTimeout(() => {
      // 计时期间页面可能再次隐藏，到时再检查一次。
      if (!documentVisible()) return;
      void useAppStore.getState().markRead(selectedId).catch(() => {
        // 标记已读失败时保留未读标识，等下一次可见/切换时再试。
      });
    }, MARK_READ_DELAY_MS);

    return () => clearTimeout(timer);
  }, [visible, selectedId, snapshotSessionId, sessions]);

  return { unreadCount };
}
