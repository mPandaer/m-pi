import type { SessionStatus } from "@shared/session.js";
import { useAppStore } from "../core/store/app.js";
import { useSessionStore } from "../core/store/session.js";
import { SessionScreen } from "./SessionScreen.js";

/**
 * 手机壳：一屏固定布局，高度跟随 `useAppHeight` 写进根元素的
 * `--mpi-app-height`，软键盘弹出时整壳收缩而不是把输入区顶出屏幕。
 * 标题暂固定为 `m-pi`；会话数据、抽屉与动作表由后续任务接入。
 */
export function MobileShell() {
  const sessions = useAppStore((state) => state.sessions);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const view = useSessionStore((state) =>
    state.visibleId === null ? null : state.views.get(state.visibleId) ?? null,
  );

  const selectedSession = selectedSessionId === null
    ? undefined
    : sessions.find((session) => session.id === selectedSessionId);
  // 选中会话有权威视图时以视图为准，否则用列表里的运行状态。
  const syncedView = view !== null && selectedSessionId !== null && view.sessionId === selectedSessionId
    ? view
    : null;
  const status: SessionStatus = syncedView !== null
    ? syncedView.state.status
    : selectedSession?.running === true ? "running" : "completed-read";
  const error = syncedView !== null ? syncedView.state.error : selectedSession?.lastError ?? null;

  return (
    <div
      data-testid="mobile-shell"
      className="fixed inset-0 overflow-hidden bg-[var(--mpi-canvas)] text-[var(--mpi-text)]"
      style={{
        height: "var(--mpi-app-height, 100dvh)",
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
    >
      <SessionScreen title="m-pi" status={status} error={error} />
    </div>
  );
}
