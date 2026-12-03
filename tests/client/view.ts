import type { SessionSnapshot } from "@shared/session.js";
import { useSessionStore, viewFromSnapshot } from "../../client/src/core/store/session.js";

/** 测试用：把一份快照安装成当前可见视图。 */
export function setVisibleView(snapshot: SessionSnapshot): void {
  const view = viewFromSnapshot(snapshot);
  useSessionStore.setState({
    views: new Map([[view.sessionId, view]]),
    visibleId: view.sessionId,
    hot: [view.sessionId],
  });
}
