import { useEffect, useMemo, useState } from "react";
import type { SessionSnapshot } from "@shared/session.js";
import { isUnread, type SessionSummary } from "@shared/types.js";
import { useAppStore } from "../store/app.js";
import { useSessionStore } from "../store/session.js";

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
  const selectedUnread = useMemo(() => {
    if (selectedId === null) return false;
    const session = sessions.find((item) => item.id === selectedId);
    return session !== undefined && isUnread(session);
  }, [sessions, selectedId]);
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
    if (!visible || selectedId === null || !selectedUnread) return;
    if (snapshotSessionId !== selectedId) return;

    const timer = setTimeout(() => {
      // 计时期间页面可能再次隐藏，到时再检查一次。
      if (!documentVisible()) return;
      void useAppStore
        .getState()
        .markRead(selectedId)
        .then((session) => {
          // 头部状态优先读快照；标记已读后同步推进快照，避免仍显示“已完成未读”。
          const sessionStore = useSessionStore.getState();
          const current = sessionStore.snapshot;
          if (current === null || current.sessionId !== selectedId) return;
          useSessionStore.setState({
            snapshot: {
              ...current,
              state: {
                ...current.state,
                status: current.state.status === "running" ? "running" : "completed-read",
                lastReadAt: session.lastReadAt ?? current.state.lastReadAt,
              },
            },
          });
        })
        .catch(() => {
          // 标记已读失败时保留未读标识，等下一次可见/切换时再试。
        });
    }, MARK_READ_DELAY_MS);

    return () => clearTimeout(timer);
    // 依赖派生的 selectedUnread 布尔值而不是 sessions 数组：Hub 会为所有会话推送
    // sessionUpdate，其它会话的流式活动不能让选中会话的 1 秒计时不断重置。
  }, [visible, selectedId, selectedUnread, snapshotSessionId]);

  return { unreadCount };
}
