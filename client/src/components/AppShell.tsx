import { useEffect, useMemo, useState } from "react";
import type { Project, SessionSummary } from "@shared/types.js";
import { useNotifications } from "../hooks/useNotifications.js";
import { useUnread } from "../hooks/useUnread.js";
import { ApiError } from "../lib/api.js";
import { useAppStore } from "../store/app.js";
import { useSessionStore } from "../store/session.js";
import { ExtensionModals } from "./ExtensionModals.js";
import { ProjectDialog, type ProjectDialogSubmit } from "./ProjectDialog.js";
import { Sidebar } from "./Sidebar.js";
import { sessionStatus, SESSION_STATUS_LABEL } from "./SessionRow.js";
import { TakeoverBanner } from "./TakeoverBanner.js";

const SIDEBAR_WIDTH = 280;

type DialogState = { mode: "add" } | { mode: "edit"; project: Project } | null;

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试";
}

export function AppShell() {
  const projects = useAppStore((state) => state.projects);
  const sessions = useAppStore((state) => state.sessions);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const selectSession = useAppStore((state) => state.selectSession);
  const loadLists = useAppStore((state) => state.loadLists);
  const createProject = useAppStore((state) => state.createProject);
  const updateProject = useAppStore((state) => state.updateProject);
  const removeProject = useAppStore((state) => state.removeProject);
  const createSession = useAppStore((state) => state.createSession);
  const renameSession = useAppStore((state) => state.renameSession);
  const removeSession = useAppStore((state) => state.removeSession);

  const connection = useSessionStore((state) => state.connection);
  const sessionError = useSessionStore((state) => state.error);
  const snapshot = useSessionStore((state) => state.snapshot);
  const pendingPromptUnknown = useSessionStore((state) => state.pendingPromptUnknown);
  const connectSession = useSessionStore((state) => state.connect);
  const subscribeSession = useSessionStore((state) => state.subscribe);
  const disconnectSession = useSessionStore((state) => state.disconnect);
  const clearSessionError = useSessionStore((state) => state.clearError);
  const sendExtensionResponse = useSessionStore((state) => state.sendExtensionResponse);
  const needsAction = useAppStore((state) => state.needsAction);

  const needsActionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, value] of Object.entries(needsAction)) {
      if (value) ids.add(id);
    }
    return ids;
  }, [needsAction]);

  useUnread({ sessions, selectedId: selectedSessionId, snapshot });
  useNotifications({ sessions, selectedId: selectedSessionId, needsActionIds });

  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadLists().catch((err: unknown) => setError(messageOf(err)));
  }, [loadLists]);

  useEffect(() => {
    connectSession();
    // 页面卸载（如退出登录）时释放单连接，避免留下无人查看的活动连接。
    return () => disconnectSession();
  }, [connectSession, disconnectSession]);

  useEffect(() => {
    if (selectedSessionId === null) return;
    subscribeSession(selectedSessionId);
  }, [selectedSessionId, subscribeSession]);

  const connectionNotice =
    connection === "reconnecting" ? "连接断开，正在重连…" : null;
  const shownError = error ?? sessionError;

  function dismissError(): void {
    setError(null);
    clearSessionError();
  }

  const selectedSession = selectedSessionId === null
    ? undefined
    : sessions.find((session) => session.id === selectedSessionId);

  function toggleProject(path: string): void {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  async function handleNewSession(projectPath: string): Promise<void> {
    try {
      await createSession(projectPath);
      setError(null);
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
    void removeSession(session.id).catch((err: unknown) => setError(messageOf(err)));
  }

  function handleCloseSession(_session: SessionSummary): void {
    // 关闭进程需要活动会话的 WebSocket 控制通道，Task 8/9 接入。
  }

  function handleRemoveProject(project: Project): void {
    const confirmed = window.confirm(
      `确定移除项目“${project.name}”？该项目下正在运行的会话会先被结束，pi 会话文件保留在磁盘上。`,
    );
    if (!confirmed) return;
    void removeProject(project.path).catch((err: unknown) => setError(messageOf(err)));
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

  return (
    <div className="flex h-screen overflow-hidden bg-neutral-950 text-neutral-100">
      <aside
        style={{ width: SIDEBAR_WIDTH, minWidth: SIDEBAR_WIDTH }}
        className="flex h-full flex-col border-r border-neutral-800 bg-neutral-900/60"
      >
        <div className="flex items-center justify-between px-3 py-3">
          <span className="text-sm font-semibold tracking-tight text-neutral-200">m-pi</span>
        </div>
        <div className="min-h-0 flex-1">
          <Sidebar
            projects={projects}
            sessions={sessions}
            selectedId={selectedSessionId}
            collapsed={collapsed}
            needsActionIds={needsActionIds}
            onSelect={selectSession}
            onToggleProject={toggleProject}
            onAddProject={() => setDialog({ mode: "add" })}
            onNewSession={(projectPath) => void handleNewSession(projectPath)}
            onProjectSettings={(project) => setDialog({ mode: "edit", project })}
            onRemoveProject={handleRemoveProject}
            onRenameSession={handleRenameSession}
            onCloseSession={handleCloseSession}
            onRemoveSession={handleRemoveSession}
          />
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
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

        {shownError ? (
          <div role="alert" className="flex items-center justify-between gap-3 bg-red-950/70 px-4 py-2 text-sm text-red-200">
            <span>{shownError}</span>
            <button type="button" onClick={dismissError} className="rounded px-2 py-0.5 hover:bg-red-900">
              关闭
            </button>
          </div>
        ) : null}

        {selectedSession ? (
          <div className="border-b border-neutral-800 px-4 py-3">
            <h1 className="truncate text-sm font-medium text-neutral-100">{selectedSession.title}</h1>
            <p className="truncate text-xs text-neutral-500">{selectedSession.projectPath}</p>
            <p className="text-xs text-neutral-500">{SESSION_STATUS_LABEL[sessionStatus(selectedSession)]}</p>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-neutral-500">
          {selectedSession ? "对话界面待实现。" : "从左侧选择一个会话，或新建一个会话。"}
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

      <ExtensionModals
        requests={snapshot?.pendingExtensions ?? []}
        onRespond={sendExtensionResponse}
      />
    </div>
  );
}
