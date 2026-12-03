import { create } from "zustand";
import { ApiError, api } from "../api.js";
import type { Project, SessionSummary } from "@shared/types.js";

const SELECTED_SESSION_KEY = "m-pi.selectedSessionId";
const CREATE_SESSION_TIMEOUT_MS = 15_000;

let listRequestGeneration = 0;
let appliedListGeneration = 0;

function readStoredSelection(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(SELECTED_SESSION_KEY);
  } catch {
    return null;
  }
}

function writeStoredSelection(id: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (id === null) localStorage.removeItem(SELECTED_SESSION_KEY);
    else localStorage.setItem(SELECTED_SESSION_KEY, id);
  } catch {
    // 存储不可用时仍保留内存中的选择。
  }
}

export interface AppStore {
  projects: Project[];
  sessions: SessionSummary[];
  optimisticIds: string[];
  selectedSessionId: string | null;
  selectedProjectPath: string | null;
  initialSelectionResolved: boolean;
  creatingSession: boolean;
  /** 会话是否有待回答的扩展弹窗；来自 WebSocket，仅存在内存里，不新增会话状态。 */
  needsAction: Record<string, boolean>;
  loadLists(): Promise<void>;
  /** 空会话首次 prompt 前不落库，创建后先乐观加入列表。 */
  addSession(session: SessionSummary): void;
  invalidateListReads(): void;
  /** 已确认进程关闭或会话不存在；下一次列表刷新仍保留已落库的行。 */
  forgetOptimistic(id: string): boolean;
  patchSession(id: string, patch: Partial<Omit<SessionSummary, "id">>): void;
  setNeedsAction(id: string, value: boolean): void;
  markRead(id: string): Promise<SessionSummary>;
  selectSession(id: string): void;
  createProject(input: { path: string; trustProject: boolean }): Promise<Project>;
  updateProject(path: string, patch: { name?: string; trustProject?: boolean }): Promise<Project>;
  removeProject(path: string): Promise<void>;
  createSession(projectPath: string): Promise<SessionSummary>;
  renameSession(id: string, title: string): Promise<void>;
  removeSession(id: string): Promise<void>;
}

function projectUrl(path: string): string {
  return `/api/projects/${encodeURIComponent(path)}`;
}

function removeConfirmedSessionRows(state: AppStore, ids: ReadonlySet<string>): Partial<AppStore> {
  if (ids.size === 0) return {};
  const removed = {
    sessions: state.sessions.filter((session) => !ids.has(session.id)),
    optimisticIds: state.optimisticIds.filter((id) => !ids.has(id)),
  };
  if (state.selectedSessionId !== null && ids.has(state.selectedSessionId)) {
    writeStoredSelection(null);
    return { ...removed, selectedSessionId: null, selectedProjectPath: null };
  }
  return removed;
}

export const useAppStore = create<AppStore>()((set, get) => ({
  projects: [],
  sessions: [],
  optimisticIds: [],
  selectedSessionId: readStoredSelection(),
  selectedProjectPath: null,
  initialSelectionResolved: false,
  creatingSession: false,
  needsAction: {},

  async loadLists() {
    const generation = ++listRequestGeneration;
    const [projectsResponse, sessionsResponse] = await Promise.all([
      api<{ projects: Project[] }>("GET", "/api/projects"),
      api<{ sessions: SessionSummary[] }>("GET", "/api/sessions"),
    ]);
    if (generation < appliedListGeneration) return;

    const serverSessions = sessionsResponse.sessions;
    const known = new Set(serverSessions.map((session) => session.id));
    const optimisticIds = get().optimisticIds.filter((id) => !known.has(id));
    const localOnly = get().sessions.filter((session) => optimisticIds.includes(session.id));
    const sessions = [...serverSessions, ...localOnly].sort(
      (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt),
    );
    const selectedSessionId = get().selectedSessionId;
    const selected = selectedSessionId === null
      ? undefined
      : sessions.find((session) => session.id === selectedSessionId);

    let nextSelectedId = selectedSessionId;
    let nextProjectPath = selected?.projectPath ?? get().selectedProjectPath;
    if (selected === undefined) {
      const fallback = !get().initialSelectionResolved
        ? sessions.find((session) => known.has(session.id))
        : undefined;
      nextSelectedId = fallback?.id ?? null;
      nextProjectPath = fallback?.projectPath ?? (selectedSessionId === null ? nextProjectPath : null);
      if (nextSelectedId === null && selectedSessionId !== null) writeStoredSelection(null);
      if (nextSelectedId !== null) writeStoredSelection(nextSelectedId);
    }

    appliedListGeneration = generation;
    set({
      projects: projectsResponse.projects,
      sessions,
      optimisticIds,
      selectedSessionId: nextSelectedId,
      selectedProjectPath: nextProjectPath,
      initialSelectionResolved: true,
    });
  },

  addSession(session) {
    set((state) => state.sessions.some((item) => item.id === session.id)
      ? state
      : {
          sessions: [...state.sessions, session],
          optimisticIds: state.optimisticIds.includes(session.id)
            ? state.optimisticIds
            : [...state.optimisticIds, session.id],
        });
  },

  invalidateListReads() {
    // 不等下一次刷新返回：已在途的列表快照不能再写回。
    appliedListGeneration = ++listRequestGeneration;
  },

  forgetOptimistic(id) {
    const { optimisticIds } = get();
    if (!optimisticIds.includes(id)) return false;
    get().invalidateListReads();
    set({ optimisticIds: optimisticIds.filter((optimisticId) => optimisticId !== id) });
    return true;
  },

  patchSession(id, patch) {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, ...patch } : session,
      ),
    }));
  },

  setNeedsAction(id, value) {
    if ((get().needsAction[id] ?? false) === value) return;
    set((state) => {
      const needsAction = { ...state.needsAction };
      if (value) needsAction[id] = true;
      else delete needsAction[id];
      return { needsAction };
    });
  },

  async markRead(id) {
    const { session } = await api<{ session: SessionSummary }>(
      "POST",
      `/api/sessions/${encodeURIComponent(id)}/read`,
    );
    set((state) => ({
      sessions: state.sessions.map((item) => (item.id === id ? { ...item, ...session } : item)),
    }));
    return session;
  },

  selectSession(id) {
    const session = get().sessions.find((candidate) => candidate.id === id);
    writeStoredSelection(id);
    set({
      selectedSessionId: id,
      selectedProjectPath: session?.projectPath ?? get().selectedProjectPath,
    });
  },

  async createProject(input) {
    const { project } = await api<{ project: Project }>("POST", "/api/projects", input);
    await get().loadLists();
    set({ selectedProjectPath: project.path });
    return project;
  },

  async updateProject(path, patch) {
    const { project } = await api<{ project: Project }>("PATCH", projectUrl(path), patch);
    await get().loadLists();
    return project;
  },

  async removeProject(path) {
    await api<void>("DELETE", projectUrl(path));
    // 服务端删除项目时级联删掉该项目的全部会话行；本地同步剪掉，
    // 这样抽屉不依赖随后的列表刷新——刷新失败也不会留下点了就 404 的项目行。
    // 删除前发出的列表读仍带着被删的行，作废它，避免迟到响应把项目加回来。
    get().invalidateListReads();
    const state = get();
    const ids = new Set(state.sessions
      .filter((session) => session.projectPath === path)
      .map((session) => session.id));
    set({
      projects: state.projects.filter((project) => project.path !== path),
      ...removeConfirmedSessionRows(state, ids),
      ...(state.selectedProjectPath === path ? { selectedProjectPath: null } : {}),
    });
  },

  async createSession(projectPath) {
    if (get().creatingSession) throw new Error("正在新建会话");
    set({ creatingSession: true });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CREATE_SESSION_TIMEOUT_MS);
    let session: SessionSummary;
    try {
      ({ session } = await api<{ session: SessionSummary }>("POST", "/api/sessions", { projectPath }, controller.signal));
      // 空会话在首次 prompt 前不落库，先乐观加入列表，让选中项在刷新时保留。
      get().addSession(session);
      get().selectSession(session.id);
    } catch (error) {
      if (controller.signal.aborted) throw new Error("新建会话超时");
      throw error;
    } finally {
      clearTimeout(timeout);
      set({ creatingSession: false });
    }
    try {
      await get().loadLists();
    } catch {
      // 会话已创建并选中；列表刷新失败不影响创建结果。
    }
    return session;
  },

  async renameSession(id, title) {
    await api<{ session: SessionSummary }>("PATCH", `/api/sessions/${encodeURIComponent(id)}`, { title });
    await get().loadLists();
  },

  async removeSession(id) {
    try {
      await api<void>("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
    } catch (error) {
      // 空会话的进程已结束；没有数据库记录时，删除接口仍返回 404。
      if (!(error instanceof ApiError && error.status === 404 && error.code === "not-found"
        && get().optimisticIds.includes(id))) throw error;
    }
    get().invalidateListReads();
    set(removeConfirmedSessionRows(get(), new Set([id])));
  },
}));
