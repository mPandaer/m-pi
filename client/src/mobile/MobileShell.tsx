import { useEffect, useRef, useState } from "react";
import type { SessionStatus } from "@shared/session.js";
import { useCommandResults } from "../core/hooks/useCommandResults.js";
import { useUnread } from "../core/hooks/useUnread.js";
import { useWorkspaceSession } from "../core/hooks/useWorkspaceSession.js";
import { useAppStore } from "../core/store/app.js";
import { useSessionStore } from "../core/store/session.js";
import { ImageLightbox } from "../core/ui/ImageLightbox.js";
import { ChatFeed } from "./ChatFeed.js";
import { Composer } from "./Composer.js";
import { Drawer } from "./Drawer.js";
import { ExtensionSheet } from "./ExtensionSheet.js";
import { MagpieScreen } from "./MagpieScreen.js";
import { ModelSheet } from "./ModelSheet.js";
import { PathSheet } from "./PathSheet.js";
import { SessionScreen } from "./SessionScreen.js";
import { SettingsScreen } from "./SettingsScreen.js";
import { SessionActions } from "./sheets/SessionActions.js";
import { useTopLayer } from "./useTopLayer.js";

type Screen = "sessions" | "settings" | "magpie";

/**
 * 手机壳：一屏固定布局，高度跟随 `useAppHeight` 写进根元素的
 * `--mpi-app-height`，软键盘弹出时整壳收缩而不是把输入区顶出屏幕。
 * 顶栏、抽屉与动作表在这里接线；设置与 magpie 是整屏替换会话屏的两级视图。
 */
export function MobileShell() {
  const sessions = useAppStore((state) => state.sessions);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const selectSession = useAppStore((state) => state.selectSession);
  const addSession = useAppStore((state) => state.addSession);
  const createSession = useAppStore((state) => state.createSession);
  const view = useSessionStore((state) =>
    state.visibleId === null ? null : state.views.get(state.visibleId) ?? null,
  );
  const promoteQueued = useSessionStore((state) => state.promoteQueued);
  const withdrawQueued = useSessionStore((state) => state.withdrawQueued);
  const reconnectSession = useSessionStore((state) => state.reconnectSession);
  const sendMessage = useSessionStore((state) => state.sendMessage);
  const runCommand = useSessionStore((state) => state.runCommand);
  const sendExtensionResponse = useSessionStore((state) => state.sendExtensionResponse);
  const abort = useSessionStore((state) => state.abort);
  const connection = useSessionStore((state) => state.connection);
  const protocol = useSessionStore((state) => state.protocol);
  const stopRequest = useSessionStore((state) => state.stopRequest);

  const workspace = useWorkspaceSession(selectedSessionId);

  // 设置与 magpie 是整屏替换会话屏的两级视图，不是浮层。
  const [screen, setScreen] = useState<Screen>("sessions");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  // 图片预览的焦点兜底：缩略图已随会话切走时回到壳上。
  const shellRef = useRef<HTMLDivElement | null>(null);

  // 应用命令的结果和桌面壳同一套还原逻辑，提示先显示在输入区里。
  useCommandResults({
    onNewSession: (session) => {
      addSession(session);
      selectSession(session.id);
    },
    onNotice: setCommandNotice,
  });

  const selectedSession = selectedSessionId === null
    ? undefined
    : sessions.find((session) => session.id === selectedSessionId);
  // 选中会话有权威视图时以视图为准，否则用列表里的运行状态。
  const syncedView = view !== null && selectedSessionId !== null && view.sessionId === selectedSessionId
    ? view
    : null;
  useUnread({ sessions, selectedId: screen === "sessions" && !drawerOpen ? selectedSessionId : null, view: syncedView });
  const status: SessionStatus = syncedView !== null
    ? syncedView.state.status
    : selectedSession?.running === true ? "running" : "completed-read";
  const error = syncedView !== null ? syncedView.state.error : selectedSession?.lastError ?? null;
  const stopped = syncedView !== null
    && syncedView.entries.findLast((entry) => entry.type === "turn")?.turnState === "stopped";
  const pendingExtensionCount = syncedView?.pendingExtensions.length ?? 0;
  // 扩展 sheet 只在会话屏挂载；设置页看不到它，就不能拿它挡设置页的浮层。
  const extensionOnTop = screen === "sessions" && pendingExtensionCount > 0;
  const topLayer = useTopLayer(extensionOnTop);
  const closeTopLayer = topLayer.close;
  const closePalette = topLayer.closePalette;
  const paletteSessionId = topLayer.layer.kind === "palette" ? topLayer.layer.sessionId : null;
  useEffect(() => {
    if (paletteSessionId !== null && paletteSessionId !== syncedView?.sessionId) closePalette();
  }, [paletteSessionId, syncedView?.sessionId, closePalette]);

  const needsRefresh = protocol === "mismatch" || connection === "taken-over";
  const connectionNotice = protocol === "mismatch" ? "前后端协议版本不一致，请刷新页面。"
    : connection === "taken-over" ? "已在另一处打开，本页已停止接收更新"
      : connection === "reconnecting" ? "连接断开，正在重连…" : null;
  // 图片预览属于打开它的会话：切走就收起，不把上一条会话的图盖在新会话上。
  const image = topLayer.layer.kind === "image" && topLayer.layer.sessionId === selectedSessionId
    ? topLayer.layer
    : null;
  useEffect(() => {
    if (topLayer.layer.kind === "image" && image === null) closeTopLayer();
  }, [topLayer.layer, image, closeTopLayer]);

  /**
   * 换屏的唯一入口：抽屉与浮层只属于当前屏，换屏前一律收起。
   * 少了这一步，设置页打开的退出确认会在返回会话、再进设置时自己重新弹出。
   */
  function goToScreen(next: Screen): void {
    setDrawerOpen(false);
    topLayer.close();
    setScreen(next);
  }

  function closeDrawer(): void {
    // 先把焦点移出抽屉再收起：焦点还留在 aria-hidden 子树里时浏览器会拒绝隐藏。
    openerRef.current?.focus();
    setDrawerOpen(false);
  }

  async function createSessionIn(projectPath: string): Promise<void> {
    await createSession(projectPath);
    closeDrawer();
  }

  return (
    <div
      ref={shellRef}
      tabIndex={-1}
      data-testid="mobile-shell"
      className="mpi-workspace mpi-mobile-safe-area fixed inset-0 overflow-hidden bg-[var(--mpi-canvas)] text-[var(--mpi-text)]"
      style={{
        top: "var(--mpi-app-top, 0px)",
        bottom: "auto",
        height: "var(--mpi-app-height, 100dvh)",
      }}
    >
      {screen === "settings" ? (
        <SettingsScreen
          onBack={() => goToScreen("sessions")}
          onOpenMagpie={() => goToScreen("magpie")}
          topLayer={topLayer}
        />
      ) : screen === "magpie" ? (
        <MagpieScreen onBack={() => goToScreen("settings")} />
      ) : (
        <>
          <SessionScreen
            title={selectedSession?.title ?? "m-pi"}
            status={status}
            stopped={stopped}
            error={error}
            drawerOpenerRef={openerRef}
            onOpenDrawer={() => { closePalette(); setDrawerOpen(true); }}
            {...(selectedSession === undefined
              ? {}
              : { onSessionActions: () => topLayer.open({ kind: "session-actions", session: selectedSession }) })}
          >
            {connectionNotice === null ? null : (
              <div id="mobile-connection-notice" role={needsRefresh ? "alert" : "status"}
                className={`flex shrink-0 items-center justify-between gap-2 px-3 py-1 text-xs ${protocol === "mismatch" ? "bg-red-950/70 text-red-200" : "bg-amber-950/70 text-amber-200"}`}>
                <span>{connectionNotice}{needsRefresh ? "" : " 发送、排队与停止暂不可用。"}</span>
                {needsRefresh ? (
                  <button type="button" onClick={() => window.location.reload()} className="min-h-11 min-w-11 shrink-0 underline">刷新</button>
                ) : null}
              </div>
            )}
            {selectedSession === undefined ? (
              <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-[var(--mpi-muted)]">
                打开项目列表，选择或新建会话
              </div>
            ) : syncedView === null ? (
              <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-[var(--mpi-muted)]">
                正在加载会话…
              </div>
            ) : (
              <>
                <ChatFeed
                  sessionId={syncedView.sessionId}
                  entries={syncedView.entries}
                  error={syncedView.state.error}
                  onReconnect={() => reconnectSession(syncedView.sessionId)}
                  onPromote={promoteQueued}
                  onWithdraw={withdrawQueued}
                  onOpenPath={(path) => topLayer.open({ kind: "path", path })}
                  onOpenImage={(preview) => topLayer.open({ kind: "image", ...preview })}
                />
                <Composer
                  sessionId={syncedView.sessionId}
                  status={status}
                  onSend={sendMessage}
                  onRunCommand={runCommand}
                  onOpenModel={() => topLayer.open({ kind: "model" })}
                  commandNotice={commandNotice}
                  onDismissCommandNotice={() => setCommandNotice(null)}
                  onStop={() => { abort(); }}
                  stopStatus={stopRequest?.status ?? null}
                  connected={connection === "open" && !needsRefresh}
                  connectionNoticeId={connectionNotice === null ? undefined : "mobile-connection-notice"}
                  topLayer={topLayer}
                  synced={syncedView.status === "synced"}
                  contextUsage={syncedView.state.contextUsage ?? null}
                  {...(syncedView.state.subagents === undefined ? {} : { subagents: syncedView.state.subagents })}
                />
              </>
            )}
          </SessionScreen>
          <Drawer
            open={drawerOpen}
            onClose={closeDrawer}
            onSelectSession={(id) => {
              selectSession(id);
              closeDrawer();
            }}
            onCreateSessionIn={createSessionIn}
            onOpenSettings={() => goToScreen("settings")}
            topLayer={topLayer}
            {...workspace}
          />
          <SessionActions
            session={topLayer.layer.kind === "session-actions" ? topLayer.layer.session : null}
            onClose={topLayer.close}
          />
          {topLayer.layer.kind === "path" ? <PathSheet path={topLayer.layer.path} onClose={topLayer.close} /> : null}
          {image === null ? null : (
            <ImageLightbox
              source={image.source}
              alt={image.alt}
              trigger={image.trigger}
              fallbackFocus={shellRef}
              onClose={topLayer.close}
            />
          )}
          {topLayer.layer.kind === "model" && syncedView !== null ? (
            <ModelSheet sessionId={syncedView.sessionId} onClose={topLayer.close} />
          ) : null}
          <ExtensionSheet
            requests={syncedView?.pendingExtensions ?? []}
            onRespond={sendExtensionResponse}
            connection={connection}
          />
        </>
      )}
    </div>
  );
}
