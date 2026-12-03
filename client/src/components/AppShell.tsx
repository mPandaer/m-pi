import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import type { Project, SessionSummary } from "@shared/types.js";
import type { SessionStatus } from "@shared/session.js";
import { useCollapsedProjects } from "../hooks/useCollapsedProjects.js";
import { useNotifications } from "../hooks/useNotifications.js";
import { useSidebarWidth } from "../hooks/useSidebarWidth.js";
import { useUnread } from "../hooks/useUnread.js";
import { ApiError } from "../lib/api.js";
import { useAppStore } from "../store/app.js";
import { useSessionStore } from "../store/session.js";
import { ChatView } from "./ChatView.js";
import { EmptyState } from "./EmptyState.js";
import { ExtensionModals } from "./ExtensionModals.js";
import { ModelPicker, type ModelAnchor, type ModelPickerSection } from "./ModelPicker.js";
import { ProjectDialog, type ProjectDialogSubmit } from "./ProjectDialog.js";
import { SessionHeader } from "./SessionHeader.js";
import { Sidebar } from "./Sidebar.js";
import { sessionStatus } from "./SessionRow.js";
import { TakeoverBanner } from "./TakeoverBanner.js";
import { SettingsShell } from "./settings/SettingsShell.js";

const NARROW_BREAKPOINT = 768;

type DialogState = { mode: "add" } | { mode: "edit"; project: Project } | null;

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试";
}

function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_BREAKPOINT,
  );

  useEffect(() => {
    const onResize = (): void => setNarrow(window.innerWidth < NARROW_BREAKPOINT);
    window.addEventListener("resize", onResize);
    // 挂载时同步一次，覆盖测试或旋转屏幕后已经变化的状态。
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return narrow;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function newSessionFrom(data: unknown): SessionSummary | null {
  const record = asRecord(data);
  const session = record === null ? null : asRecord(record.session);
  if (session === null) return null;
  return typeof session.id === "string"
    && typeof session.projectPath === "string"
    && typeof session.title === "string"
    ? session as unknown as SessionSummary
    : null;
}

function exportUrlFrom(data: unknown): string | null {
  const url = asRecord(data)?.url;
  return typeof url === "string" && url !== "" ? url : null;
}

function copyTextFrom(data: unknown): string {
  const text = asRecord(data)?.text;
  return typeof text === "string" ? text : "";
}

function commandNamesFrom(data: unknown): string[] {
  const commands = asRecord(data)?.commands;
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((item) => {
    const name = asRecord(item)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

function formatSessionStats(data: unknown): string {
  if (data === undefined || data === null) return "会话统计：无数据";
  try {
    return `会话统计：\n${JSON.stringify(data, null, 2)}`;
  } catch {
    return "会话统计：无法显示";
  }
}

/** 复制文本：优先 Clipboard API，失败时退回隐藏 textarea + execCommand。 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试兼容方案。
  }

  try {
    if (typeof document === "undefined") return false;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

export function AppShell() {
  const projects = useAppStore((state) => state.projects);
  const sessions = useAppStore((state) => state.sessions);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const selectSession = useAppStore((state) => state.selectSession);
  const loadLists = useAppStore((state) => state.loadLists);
  const addSession = useAppStore((state) => state.addSession);
  const createProject = useAppStore((state) => state.createProject);
  const updateProject = useAppStore((state) => state.updateProject);
  const removeProject = useAppStore((state) => state.removeProject);
  const createSession = useAppStore((state) => state.createSession);
  const renameSession = useAppStore((state) => state.renameSession);
  const removeSession = useAppStore((state) => state.removeSession);

  const connection = useSessionStore((state) => state.connection);
  const sessionError = useSessionStore((state) => state.error);
  const view = useSessionStore((state) =>
    state.visibleId === null ? null : state.views.get(state.visibleId) ?? null,
  );
  const protocol = useSessionStore((state) => state.protocol);
  const pendingPromptUnknown = useSessionStore((state) => state.pendingPromptUnknown);
  const connectSession = useSessionStore((state) => state.connect);
  const subscribeSession = useSessionStore((state) => state.subscribe);
  const disconnectSession = useSessionStore((state) => state.disconnect);
  const clearSessionError = useSessionStore((state) => state.clearError);
  const sendExtensionResponse = useSessionStore((state) => state.sendExtensionResponse);
  const sendMessage = useSessionStore((state) => state.sendMessage);
  const withdrawQueued = useSessionStore((state) => state.withdrawQueued);
  const promoteQueued = useSessionStore((state) => state.promoteQueued);
  const abort = useSessionStore((state) => state.abort);
  const runCommand = useSessionStore((state) => state.runCommand);
  const loadModelState = useSessionStore((state) => state.loadModelState);
  const reconnectSession = useSessionStore((state) => state.reconnectSession);
  const closeSession = useSessionStore((state) => state.closeSession);
  const commandResult = useSessionStore((state) => state.commandResult);
  const clearCommandResult = useSessionStore((state) => state.clearCommandResult);
  const stopRequest = useSessionStore((state) => state.stopRequest);
  const needsAction = useAppStore((state) => state.needsAction);

  const stopStatus = stopRequest !== null && stopRequest.sessionId === selectedSessionId
    ? stopRequest.status
    : null;
  // 视图已同步、且确实是当前选中会话的视图才算可操作：
  // 传输 `open` 只说明链路在，选中会话与已订阅会话也可能不是同一个。
  const viewReady = connection === "open"
    && view !== null
    && view.sessionId === selectedSessionId
    && view.status === "synced";

  const needsActionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, value] of Object.entries(needsAction)) {
      if (value) ids.add(id);
    }
    return ids;
  }, [needsAction]);

  useUnread({ sessions, selectedId: selectedSessionId, view });
  useNotifications({ sessions, selectedId: selectedSessionId, needsActionIds });

  const { width, setWidth } = useSidebarWidth();
  const { collapsed, toggle: toggleProject } = useCollapsedProjects();
  const narrow = useNarrowScreen();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerOpenerRef = useRef<HTMLButtonElement | null>(null);
  const drawerCloseRef = useRef<HTMLButtonElement | null>(null);
  const restoreDrawerFocusOnSelect = useRef(false);
  const [pageView, setPageView] = useState<"sessions" | "settings">("sessions");
  const [modelPicker, setModelPicker] = useState<{ anchor: ModelAnchor; section?: ModelPickerSection } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingLists, setLoadingLists] = useState(true);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const resizeCleanup = useRef<(() => void) | null>(null);

  const reloadLists = useCallback(async (): Promise<void> => {
    setLoadingLists(true);
    try {
      await loadLists();
      setListError(null);
    } catch (err) {
      setListError(messageOf(err));
    } finally {
      setLoadingLists(false);
    }
  }, [loadLists]);

  useEffect(() => {
    void reloadLists();
  }, [reloadLists]);

  useEffect(() => {
    connectSession();
    // 页面卸载（如退出登录）时释放单连接，避免留下无人查看的活动连接。
    return () => disconnectSession();
  }, [connectSession, disconnectSession]);

  useEffect(() => {
    if (selectedSessionId === null) return;
    subscribeSession(selectedSessionId);
  }, [selectedSessionId, subscribeSession]);

  // 宽屏恢复后不再保留窄屏抽屉状态；切换会话时关闭模型选择器。
  useEffect(() => {
    if (!narrow) setDrawerOpen(false);
  }, [narrow]);

  useEffect(() => {
    if (narrow && drawerOpen) drawerCloseRef.current?.focus();
  }, [narrow, drawerOpen]);

  useLayoutEffect(() => {
    if (drawerOpen || !restoreDrawerFocusOnSelect.current) return;
    restoreDrawerFocusOnSelect.current = false;
    if (narrow) drawerOpenerRef.current?.focus();
  }, [narrow, drawerOpen]);

  useEffect(() => {
    setModelPicker(null);
  }, [selectedSessionId]);

  function openModelPicker(anchor?: ModelAnchor, section?: ModelPickerSection): void {
    setModelPicker((open) => {
      if (section === undefined && anchor?.trigger && open?.anchor.trigger === anchor.trigger) return null;
      return {
        anchor: anchor ?? { top: 64, left: 16, width: 0, height: 0 },
        ...(section === undefined ? {} : { section }),
      };
    });
  }

  // 应用命令的结果由 SessionStore 按 requestId 还原出命令名，这里执行界面动作。
  useEffect(() => {
    if (commandResult === null) return;
    const result = commandResult;
    clearCommandResult();

    void (async () => {
      if (!result.ok) {
        setCommandNotice(result.error ?? "命令执行失败");
        return;
      }

      switch (result.name) {
        case "/new": {
          try {
            await loadLists();
          } catch (err) {
            setCommandNotice(messageOf(err));
            return;
          }
          const session = newSessionFrom(result.data);
          if (session !== null) {
            addSession(session);
            selectSession(session.id);
          }
          setCommandNotice("已新建会话");
          return;
        }
        case "/export": {
          const url = exportUrlFrom(result.data);
          if (url === null) {
            setCommandNotice("导出链接无效");
            return;
          }
          window.open(url, "_blank", "noopener,noreferrer");
          return;
        }
        case "/copy": {
          const copied = await copyToClipboard(copyTextFrom(result.data));
          setCommandNotice(copied ? "已复制最近回复" : "复制失败，请手动选择");
          return;
        }
        case "/help": {
          const names = commandNamesFrom(result.data);
          setCommandNotice(names.length > 0 ? `可用命令：${names.join(" ")}` : "没有可用命令");
          return;
        }
        case "/session": {
          setCommandNotice(formatSessionStats(result.data));
          return;
        }
        case "/resume": {
          try {
            await loadLists();
          } catch (err) {
            setCommandNotice(messageOf(err));
            return;
          }
          setCommandNotice("会话列表已刷新");
          return;
        }
        default:
          return;
      }
    })();
  }, [commandResult, clearCommandResult, loadLists, addSession, selectSession]);

  useEffect(() => {
    return () => resizeCleanup.current?.();
  }, []);

  const connectionNotice = connection === "reconnecting" ? "连接断开，正在重连…" : null;
  const shownError = error ?? sessionError;

  function dismissError(): void {
    setError(null);
    clearSessionError();
  }

  const selectedSession = selectedSessionId === null
    ? undefined
    : sessions.find((session) => session.id === selectedSessionId);

  const snapshotMatches =
    view !== null && selectedSessionId !== null && view.sessionId === selectedSessionId;

  const headerStatus: SessionStatus = snapshotMatches
    ? view.state.status
    : selectedSession === undefined
      ? "completed-read"
      : sessionStatus(selectedSession);

  function closeDrawer(): void {
    setDrawerOpen(false);
    if (drawerOpen) drawerOpenerRef.current?.focus();
  }

  function handleSelectSession(id: string): void {
    selectSession(id);
    if (narrow && drawerOpen) {
      // 首次选中会话会换掉空态按钮，等会话头挂载后再恢复焦点。
      restoreDrawerFocusOnSelect.current = true;
      setDrawerOpen(false);
    }
  }

  async function handleNewSession(projectPath: string): Promise<void> {
    if (useAppStore.getState().creatingSession) return;
    try {
      await createSession(projectPath);
      setError(null);
      closeDrawer();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  function handleRenameSession(session: SessionSummary): void {
    const title = window.prompt("新的会话名称", session.title);
    if (title === null) return;
    void renameSession(session.id, title).catch((err: unknown) => setError(messageOf(err)));
  }

  function handleRemoveSession(session: SessionSummary): void {
    const confirmed = window.confirm(
      `确定从列表移除会话“${session.title}”？pi 会话文件会保留在磁盘上。`,
    );
    if (!confirmed) return;
    removeSessionAndReload(session.id);
  }

  // 侧栏会话菜单没有确认步骤，这里先确认再关闭。
  function handleCloseSession(session: SessionSummary): void {
    const confirmed = window.confirm(
      `确定结束会话“${session.title}”的 pi 进程？对话内容已保存在磁盘上。`,
    );
    if (!confirmed) return;
    closeSession(session.id);
  }

  function removeSessionAndReload(id: string): void {
    void removeSession(id).then(reloadLists, (err: unknown) => setError(messageOf(err)));
  }

  function handleExportSession(session: SessionSummary): void {
    window.open(
      `/api/sessions/${encodeURIComponent(session.id)}/export?format=html`,
      "_blank",
      "noopener,noreferrer",
    );
  }

  function handleRemoveProject(project: Project): void {
    const confirmed = window.confirm(
      `确定移除项目“${project.name}”？该项目下正在运行的会话会先被结束，pi 会话文件保留在磁盘上。`,
    );
    if (!confirmed) return;
    void removeProject(project.path).then(reloadLists, (err: unknown) => setError(messageOf(err)));
  }

  async function handleDialogSubmit(input: ProjectDialogSubmit): Promise<void> {
    if (dialog?.mode === "edit") {
      const patch: { name?: string; trustProject?: boolean } = { trustProject: input.trustProject };
      if (input.name !== undefined && input.name !== dialog.project.name) patch.name = input.name;
      await updateProject(dialog.project.path, patch);
    } else {
      await createProject({ path: input.path, trustProject: input.trustProject });
    }
    setError(null);
    setDialog(null);
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    resizeCleanup.current?.();
    const startX = event.clientX;
    const startWidth = width;
    const onMove = (moveEvent: PointerEvent): void => {
      setWidth(startWidth + (moveEvent.clientX - startX));
    };
    const stop = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      resizeCleanup.current = null;
    };
    resizeCleanup.current = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
  }

  function handleResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setWidth(width + (event.key === "ArrowLeft" ? -20 : 20));
  }

  const sidebarStyle = narrow
    ? { width, maxWidth: "85vw" }
    : { width, minWidth: width };

  const sidebarClassName = [
    "flex h-full flex-col border-r border-[var(--mpi-border)] bg-[var(--mpi-sidebar)]",
    narrow
      ? "absolute inset-y-0 left-0 z-40 shadow-2xl transition-transform"
      : "relative",
    narrow && !drawerOpen ? "-translate-x-full pointer-events-none" : "translate-x-0",
  ].join(" ");

  if (pageView === "settings") {
    return <SettingsShell onBack={() => {
      setPageView("sessions");
      if (selectedSessionId !== null) {
        // 刷新当前会话能提供的模型状态，新增模型仍需等 pi 重新读取配置。
        void loadModelState(selectedSessionId).catch(() => {});
      }
    }} />;
  }

  return (
    <div
      className="mpi-workspace fixed inset-x-0 top-0 flex overflow-hidden"
      style={{ top: "var(--mpi-app-top, 0px)", height: "var(--mpi-app-height, 100dvh)", bottom: "auto" }}
    >
      {narrow && drawerOpen ? (
        <div
          data-testid="sidebar-backdrop"
          aria-hidden="true"
          onClick={closeDrawer}
          className="absolute inset-0 z-30 bg-black/60"
        />
      ) : null}

      <aside
        data-testid="sidebar"
        aria-hidden={narrow ? !drawerOpen : undefined}
        inert={narrow && !drawerOpen}
        style={sidebarStyle}
        className={sidebarClassName}
      >
        <div className="flex items-center justify-between px-3 py-3">
          <span className="text-sm font-semibold tracking-tight text-neutral-200">m-pi</span>
          {narrow ? (
            <button
              type="button"
              ref={drawerCloseRef}
              aria-label="关闭项目列表"
              onClick={closeDrawer}
              className="rounded px-2 py-0.5 text-sm text-neutral-400 transition hover:bg-[var(--mpi-hover)] hover:text-neutral-100"
            >
              ×
            </button>
          ) : null}
        </div>
        <div className="min-h-0 flex-1">
          <Sidebar
            projects={projects}
            sessions={sessions}
            selectedId={selectedSessionId}
            collapsed={collapsed}
            needsActionIds={needsActionIds}
            onSelect={handleSelectSession}
            onToggleProject={toggleProject}
            onAddProject={() => setDialog({ mode: "add" })}
            onNewSession={(projectPath) => void handleNewSession(projectPath)}
            onProjectSettings={(project) => setDialog({ mode: "edit", project })}
            onRemoveProject={handleRemoveProject}
            onRenameSession={handleRenameSession}
            onCloseSession={handleCloseSession}
            onRemoveSession={handleRemoveSession}
            onOpenSettings={() => setPageView("settings")}
          />
        </div>

        {narrow ? null : (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度"
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={handleResizeKeyDown}
            className="absolute right-0 top-0 h-full w-1 cursor-col-resize touch-none bg-transparent hover:bg-neutral-600 focus:bg-neutral-500 focus:outline-none"
          />
        )}
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {narrow && selectedSession === undefined ? (
          <div className="flex items-center gap-2 border-b border-[var(--mpi-border)] px-3 py-2">
            <button
              type="button"
              ref={drawerOpenerRef}
              aria-label="打开项目列表"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
              className="rounded-md border border-[var(--mpi-border)] px-2 py-1 text-sm text-neutral-300 transition hover:bg-[var(--mpi-hover)]"
            >
              ☰
            </button>
            <span className="text-sm font-semibold tracking-tight text-neutral-200">m-pi</span>
          </div>
        ) : null}

        <TakeoverBanner connection={connection} />

        {connectionNotice ? (
          <div role="status" className="bg-amber-950/70 px-4 py-2 text-sm text-amber-200">
            {connectionNotice}
          </div>
        ) : null}

        {pendingPromptUnknown ? (
          <div role="status" className="bg-amber-950/70 px-4 py-2 text-sm text-amber-200">
            发送状态未知，重连后以快照为准
          </div>
        ) : null}

        {listError !== null ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 bg-red-950/70 px-4 py-2 text-sm text-red-200"
          >
            <span className="min-w-0 break-words">{listError}</span>
            <button
              type="button"
              onClick={() => void reloadLists()}
              className="shrink-0 rounded border border-red-800 px-2 py-0.5 hover:bg-red-900"
            >
              重试
            </button>
          </div>
        ) : null}

        {shownError !== null ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 bg-red-950/70 px-4 py-2 text-sm text-red-200"
          >
            <span className="min-w-0 break-words">{shownError}</span>
            <button
              type="button"
              onClick={dismissError}
              className="shrink-0 rounded px-2 py-0.5 hover:bg-red-900"
            >
              关闭
            </button>
          </div>
        ) : null}

        {commandNotice !== null ? (
          <div
            role="status"
            className="flex items-start justify-between gap-3 bg-neutral-900 px-4 py-2 text-sm text-neutral-300"
          >
            <span className="min-w-0 whitespace-pre-wrap break-words">{commandNotice}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setCommandNotice(null)}
              className="shrink-0 rounded px-2 py-0.5 text-neutral-400 hover:bg-[var(--mpi-hover)] hover:text-neutral-100"
            >
              关闭
            </button>
          </div>
        ) : null}

        {protocol === "mismatch" ? (
          <div role="alert" className="bg-red-950/70 px-4 py-2 text-sm text-red-200">
            前后端协议版本不一致，请刷新页面。
          </div>
        ) : null}

        {selectedSession === undefined ? null : (
          <SessionHeader
            title={snapshotMatches ? view.state.title : selectedSession.title}
            projectPath={selectedSession.projectPath}
            status={headerStatus}
            stopped={narrow && snapshotMatches && view.entries.findLast((entry) => entry.type === "turn")?.turnState === "stopped"}
            error={snapshotMatches ? view.state.error : selectedSession.lastError}
            onOpenModel={openModelPicker}
            stopStatus={stopStatus}
            stopReady={viewReady}
            onStop={() => abort()}
            onReconnect={() => reconnectSession(selectedSession.id)}
            onRename={() => handleRenameSession(selectedSession)}
            onCloseProcess={() => closeSession(selectedSession.id)}
            onRemove={() => removeSessionAndReload(selectedSession.id)}
            onExport={() => handleExportSession(selectedSession)}
            narrow={narrow}
            onOpenDrawer={() => setDrawerOpen(true)}
            drawerOpenerRef={drawerOpenerRef}
            drawerExpanded={drawerOpen}
          />
        )}

        <div className="flex min-h-0 flex-1 flex-col">
          {selectedSession === undefined ? (
            loadingLists ? (
              <EmptyState title="正在加载项目与会话…" className="flex-1" />
            ) : (
              <EmptyState
                className="flex-1"
                title="添加项目或新建会话"
                description={
                  projects.length === 0
                    ? "先添加一个项目目录，再在项目下新建会话。"
                    : "从左侧项目组新建会话，或在已有会话里继续对话。"
                }
                action={
                  <button
                    type="button"
                    onClick={() => setDialog({ mode: "add" })}
                    className="rounded-md bg-neutral-200 px-3 py-1.5 text-sm font-medium text-neutral-900 transition hover:bg-white"
                  >
                    添加项目
                  </button>
                }
              />
            )
          ) : snapshotMatches ? (
            <ChatView
              sessionId={view.sessionId}
              expectedSessionId={selectedSessionId}
              entries={view.entries}
              rebuiltRowIds={view.rebuiltRowIds}
              status={view.state.status}
              {...(view.state.contextUsage === undefined ? {} : { contextUsage: view.state.contextUsage })}
              {...(viewReady && view.state.subagents !== undefined ? { subagents: view.state.subagents } : {})}
              error={view.state.error}
              commands={view.commands}
              onReconnect={() => reconnectSession(selectedSession.id)}
              onSend={(text, images, send, blobs) => (
                useAppStore.getState().selectedSessionId === view.sessionId
                && useSessionStore.getState().visibleId === view.sessionId
                && sendMessage(text, images, send, blobs)
              )}
              onStop={abort}
              onPromote={promoteQueued}
              onWithdraw={withdrawQueued}
              stopStatus={stopStatus}
              connected={viewReady}
              onRunCommand={runCommand}
              onOpenModel={openModelPicker}
              onOpenThinking={(anchor) => openModelPicker(anchor, "thinking")}
            />
          ) : (
            <EmptyState className="flex-1" title="正在加载会话…" />
          )}
        </div>
      </main>

      {dialog === null ? null : (
        <ProjectDialog
          {...(dialog.mode === "edit"
            ? { initial: { path: dialog.project.path, name: dialog.project.name, trustProject: dialog.project.trustProject } }
            : {})}
          onSubmit={handleDialogSubmit}
          onCancel={() => setDialog(null)}
        />
      )}

      {modelPicker !== null && selectedSessionId !== null ? (
        <ModelPicker
          key={`${selectedSessionId}:${modelPicker.section ?? "summary"}`}
          sessionId={selectedSessionId}
          anchor={modelPicker.anchor}
          {...(modelPicker.section === undefined ? {} : { initialSection: modelPicker.section })}
          onClose={() => setModelPicker(null)}
        />
      ) : null}

      <ExtensionModals
        requests={view?.pendingExtensions ?? []}
        onRespond={sendExtensionResponse}
        connection={connection}
      />
    </div>
  );
}
