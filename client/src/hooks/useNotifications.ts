import { useEffect, useRef } from "react";
import type { SessionSummary } from "@shared/types.js";
import { isUnread } from "@shared/types.js";

const MERGE_WINDOW_MS = 5000;
const NO_ACTIONS: ReadonlySet<string> = new Set();

export interface UseNotificationsOptions {
  sessions: SessionSummary[];
  selectedId: string | null;
  /** 有待回答扩展弹窗的会话 id；来自 WebSocket 的 sessionUpdate / snapshot。 */
  needsActionIds?: ReadonlySet<string>;
}

function canNotify(): boolean {
  return typeof window !== "undefined"
    && window.isSecureContext === true
    && typeof Notification !== "undefined";
}

function pageHidden(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "visible";
}

/**
 * 浏览器系统通知：只在安全上下文尝试；不可用或被拒绝时静默降级为未读标识。
 *
 * - 会话进入“已完成（未读）”且页面不可见或未选中时通知；
 * - 5 秒内的多个完成合并成一条“N 个会话已完成”；
 * - 有待回答扩展弹窗时立即发“需要操作”。
 */
export function useNotifications({
  sessions,
  selectedId,
  needsActionIds = NO_ACTIONS,
}: UseNotificationsOptions): void {
  const permission = useRef<NotificationPermission>("default");
  const completionBaseline = useRef(false);
  const completedAt = useRef(new Map<string, string | null>());
  const actionBaseline = useRef(false);
  const actionSeen = useRef(new Set<string>());
  const pending = useRef(new Map<string, string>());
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function show(title: string, body: string): void {
    if (!canNotify() || permission.current !== "granted") return;
    try {
      new Notification(title, { body });
    } catch {
      // 某些浏览器在权限撤回后构造通知会抛错，静默忽略。
    }
  }

  function flush(): void {
    flushTimer.current = null;
    const entries = [...pending.current.entries()];
    pending.current.clear();
    if (entries.length === 0) return;
    const title = entries.length === 1 ? "会话已完成" : `${entries.length} 个会话已完成`;
    show(title, entries.map(([, sessionTitle]) => sessionTitle).join("、"));
  }

  useEffect(() => {
    if (!canNotify()) return;
    permission.current = Notification.permission;
    if (Notification.permission !== "default") return;
    try {
      void Promise.resolve(Notification.requestPermission())
        .then((value) => {
          permission.current = value;
        })
        .catch(() => {
          // 权限申请失败：只依赖未读标识，不报错。
        });
    } catch {
      // 旧浏览器可能同步抛错。
    }
  }, []);

  useEffect(() => {
    if (!completionBaseline.current) {
      for (const session of sessions) completedAt.current.set(session.id, session.lastCompletedAt);
      completionBaseline.current = true;
      return;
    }

    let queued = false;
    for (const session of sessions) {
      const previous = completedAt.current.get(session.id);
      if (previous === session.lastCompletedAt) continue;
      completedAt.current.set(session.id, session.lastCompletedAt);
      // 首次发现且尚无完成记录：可能是重连/刷新后新拉到的列表，不补发通知。
      if (previous === undefined || session.lastCompletedAt === null) continue;
      if (!isUnread(session)) continue;
      if (!pageHidden() && session.id === selectedId) continue;

      pending.current.set(session.id, session.title);
      queued = true;
    }

    if (queued && flushTimer.current === null) {
      flushTimer.current = setTimeout(flush, MERGE_WINDOW_MS);
    }
  }, [sessions, selectedId]);

  useEffect(() => {
    if (!actionBaseline.current) {
      actionSeen.current = new Set(needsActionIds);
      actionBaseline.current = true;
      return;
    }

    for (const id of needsActionIds) {
      if (actionSeen.current.has(id)) continue;
      actionSeen.current.add(id);
      if (!pageHidden() && id === selectedId) continue;
      const session = sessions.find((item) => item.id === id);
      show("需要操作", session?.title ?? "");
    }
    for (const id of [...actionSeen.current]) {
      if (!needsActionIds.has(id)) actionSeen.current.delete(id);
    }
  }, [needsActionIds, sessions, selectedId]);

  useEffect(() => {
    return () => {
      if (flushTimer.current !== null) {
        clearTimeout(flushTimer.current);
        flushTimer.current = null;
      }
    };
  }, []);
}
