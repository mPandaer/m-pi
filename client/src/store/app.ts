import { create } from "zustand";
import { api } from "../lib/api.js";
import type { Project, SessionSummary } from "@shared/types.js";

const SELECTED_SESSION_KEY = "m-pi.selectedSessionId";

function readStoredSelection(): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(SELECTED_SESSION_KEY);
}

function writeStoredSelection(id: string | null): void {
  if (typeof localStorage === "undefined") return;
  if (id === null) localStorage.removeItem(SELECTED_SESSION_KEY);
  else localStorage.setItem(SELECTED_SESSION_KEY, id);
}

export interface AppStore {
  projects: Project[];
  sessions: SessionSummary[];
  selectedSessionId: string | null;
  selectedProjectPath: string | null;
  /** 会话是否有待回答的扩展弹窗；来自 WebSocket，仅存在内存里，不新增会话状态。 */
  needsAction: Record<string, boolean>;
  loadLists(): Promise<void>;
  patchSession(id: string, patch: Partial<Omit<SessionSummary, "id">>): void;
  setNeedsAction(id: string, value: boolean): void;
  markRead(id: string): Promise<void>;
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

export const useAppStore = create<AppStore>()((set, get) => ({
  projects: [],
  sessions: [],
  selectedSessionId: readStoredSelection(),
  selectedProjectPath: null,
  needsAction: {},

  async loadLists() {
    const [projectsResponse, sessionsResponse] = await Promise.all([
      api<{ projects: Project[] }>("GET", "/api/projects"),
      api<{ sessions: SessionSummary[] }>("GET", "/api/sessions"),
    ]);
    const sessions = sessionsResponse.sessions;
    const selectedSessionId = get().selectedSessionId;
    const selected = selectedSessionId === null
      ? undefined
      : sessions.find((session) => session.id === selectedSessionId);

    if (selectedSessionId !== null && selected === undefined) {
      writeStoredSelection(null);
      set({
        projects: projectsResponse.projects,
        sessions,
        selectedSessionId: null,
        selectedProjectPath: null,
      });
      return;
    }

    set({
      projects: projectsResponse.projects,
      sessions,
      selectedProjectPath: selected?.projectPath ?? get().selectedProjectPath,
    });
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
    await get().loadLists();
    if (get().selectedProjectPath === path) set({ selectedProjectPath: null });
  },

  async createSession(projectPath) {
    const { session } = await api<{ session: SessionSummary }>("POST", "/api/sessions", { projectPath });
    await get().loadLists();
    get().selectSession(session.id);
    return session;
  },

  async renameSession(id, title) {
    await api<{ session: SessionSummary }>("PATCH", `/api/sessions/${encodeURIComponent(id)}`, { title });
    await get().loadLists();
  },

  async removeSession(id) {
    await api<void>("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
    await get().loadLists();
    if (get().selectedSessionId === id) {
      writeStoredSelection(null);
      set({ selectedSessionId: null, selectedProjectPath: null });
    }
  },
}));
