// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../client/src/core/store/app.js";
import { createSessionStore } from "../../client/src/core/store/session.js";
import type { SessionSummary } from "../../src/shared/types.js";

const SELECTED_SESSION_KEY = "m-pi.selectedSessionId";

function summary(id: string, lastActivityAt: string, title = id): SessionSummary {
  return {
    id, sessionFile: null, projectPath: "/p/a", title, createdAt: lastActivityAt,
    lastActivityAt, lastCompletedAt: null, lastReadAt: null,
    running: false, lastError: null, titleSyncPending: false,
  };
}

function stubLists(serverSessions: SessionSummary[], deleteResponse?: Response) {
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE" && deleteResponse !== undefined) return deleteResponse;
    const path = String(url);
    const body = path.startsWith("/api/projects") ? { projects: [] } : { sessions: serverSessions };
    return Response.json(body);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  useAppStore.setState({
    projects: [], sessions: [], selectedSessionId: null, selectedProjectPath: null, optimisticIds: [],
    initialSelectionResolved: false,
  });
});

it("createSession 在列表刷新完成前选中新会话并写入 localStorage", async () => {
  const previous = summary("s-old", "2026-12-01T00:00:00.000Z");
  const created = summary("s-new", "2026-12-02T00:00:00.000Z");
  useAppStore.setState({ sessions: [previous], initialSelectionResolved: true });
  useAppStore.getState().selectSession(previous.id);

  let finishRefresh!: () => void;
  const refresh = new Promise<void>((resolve) => { finishRefresh = resolve; });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/sessions" && init?.method === "POST") return Response.json({ session: created });
    await refresh;
    return Response.json(url === "/api/projects" ? { projects: [] } : { sessions: [previous] });
  });
  vi.stubGlobal("fetch", fetch);

  const creation = useAppStore.getState().createSession(created.projectPath);
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/sessions", expect.objectContaining({ method: "GET" })));
    expect(useAppStore.getState().selectedSessionId).toBe(created.id);
    expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(created.id);
  } finally {
    finishRefresh();
    await creation;
  }
  expect(useAppStore.getState().selectedSessionId).toBe(created.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(created.id);
});

it("loadLists 不让新建时的旧响应清掉首次 prompt 后已落库的会话选择", async () => {
  const created = summary("s-new", "2026-12-02T00:00:00.000Z");
  const saved = { ...created, sessionFile: "/p/a/s-new.jsonl" };
  useAppStore.setState({ initialSelectionResolved: true });

  let finishOldProjects!: (response: Response) => void;
  const oldProjects = new Promise<Response>((resolve) => { finishOldProjects = resolve; });
  let persisted = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/sessions" && init?.method === "POST") return Response.json({ session: created });
    if (url === "/api/projects") return persisted ? Response.json({ projects: [] }) : oldProjects;
    return Response.json({ sessions: persisted ? [saved] : [] });
  });
  vi.stubGlobal("fetch", fetch);

  const creation = useAppStore.getState().createSession(created.projectPath);
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/sessions", expect.objectContaining({ method: "GET" })));
    expect(useAppStore.getState().optimisticIds).toEqual([created.id]);

    persisted = true;
    await useAppStore.getState().loadLists();
    expect(useAppStore.getState().sessions).toEqual([saved]);
    expect(useAppStore.getState().optimisticIds).toEqual([]);
  } finally {
    finishOldProjects(Response.json({ projects: [] }));
    await creation;
  }
  expect(useAppStore.getState().selectedSessionId).toBe(saved.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(saved.id);
  expect(useAppStore.getState().sessions).toEqual([saved]);
});

it("createSession 在 POST 成功但列表 GET 失败后仍返回已选中的乐观会话", async () => {
  const created = summary("s-new", "2026-12-02T00:00:00.000Z");
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/sessions" && init?.method === "POST") return Response.json({ session: created });
    if (url === "/api/projects") return Response.json({ projects: [] });
    return Response.json({ error: { code: "internal" } }, { status: 500 });
  });
  vi.stubGlobal("fetch", fetch);

  await expect(useAppStore.getState().createSession(created.projectPath)).resolves.toEqual(created);
  expect(fetch).toHaveBeenCalledWith("/api/sessions", expect.objectContaining({ method: "GET" }));
  expect(useAppStore.getState().sessions).toEqual([created]);
  expect(useAppStore.getState().optimisticIds).toEqual([created.id]);
  expect(useAppStore.getState().selectedSessionId).toBe(created.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(created.id);
});

it("服务端列表没有的本地新建会话在刷新后仍然保留", async () => {
  const saved = summary("s-saved", "2026-12-01T00:00:00.000Z");
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  stubLists([saved]);
  await useAppStore.getState().loadLists();
  const ids = useAppStore.getState().sessions.map((session) => session.id);
  expect(ids).toEqual(["s-new", "s-saved"]);
  expect(useAppStore.getState().optimisticIds).toEqual(["s-new"]);
});

it("服务端出现同 id 后摘掉乐观标记", async () => {
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  stubLists([summary("s-saved", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z"), summary("s-saved", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().optimisticIds).toEqual([]);
});

it("关闭请求被拒绝时，旧列表不能写回，但替代刷新可以读取已落库会话", async () => {
  const local = summary("s-new", "2026-12-02T00:00:00.000Z");
  const saved = { ...local, sessionFile: "/p/a/s-new.jsonl", title: "服务端标题" };
  useAppStore.getState().addSession(local);
  useAppStore.getState().selectSession(local.id);

  let finishOldRead!: () => void;
  let finishReplacement!: () => void;
  const oldProjects = new Promise<void>((resolve) => { finishOldRead = resolve; });
  const replacementProjects = new Promise<void>((resolve) => { finishReplacement = resolve; });
  let projectReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/sessions") return Response.json({ sessions: [saved] });
    await (projectReads++ === 0 ? oldProjects : replacementProjects);
    return Response.json({ projects: [] });
  }));
  const oldRead = useAppStore.getState().loadLists();
  const send = vi.fn(() => true);
  const store = createSessionStore({ createSocket: () => ({ send, connect: vi.fn(), close: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() }) });
  try {
    expect(store.getState().closeSession(local.id)).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: "closeSession", sessionId: local.id });
    store.getState().handleMessage({ type: "error", code: "internal", sessionId: local.id, message: "pi 进程未能退出" });
    expect(store.getState().error).toBe("pi 进程未能退出");

    finishOldRead();
    await oldRead;
    expect(useAppStore.getState().initialSelectionResolved).toBe(false);
    expect(useAppStore.getState().optimisticIds).toEqual([local.id]);
    expect(useAppStore.getState().sessions).toEqual([local]);
    expect(useAppStore.getState().selectedSessionId).toBe(local.id);
    expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(local.id);
  } finally {
    finishOldRead();
    finishReplacement();
  }
  await vi.waitFor(() => expect(useAppStore.getState().sessions).toEqual([saved]));
  expect(useAppStore.getState().optimisticIds).toEqual([]);
  expect(useAppStore.getState().selectedSessionId).toBe(local.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(local.id);
});

it.each(["internal", "session-not-found"] as const)("关闭或打开失败（%s）不是草稿消失的证据", async (code) => {
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  useAppStore.getState().addSession(draft);
  useAppStore.getState().selectSession(draft.id);
  stubLists([]);
  const store = createSessionStore({ createSocket: () => ({ send: () => true, connect: vi.fn(), close: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() }) });
  expect(store.getState().closeSession(draft.id)).toBe(true);
  store.getState().handleMessage({ type: "error", code, sessionId: draft.id, message: "pi 进程未能退出" });
  await useAppStore.getState().loadLists();
  expect(store.getState().error).toBe("pi 进程未能退出");
  expect(useAppStore.getState().optimisticIds).toEqual([draft.id]);
  expect(useAppStore.getState().sessions).toEqual([draft]);
  expect(useAppStore.getState().selectedSessionId).toBe(draft.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(draft.id);
});

it.each([204, 404])("DELETE 返回 %i 时立即移除该行和选择，刷新失败也不应用旧列表", async (status) => {
  const session = summary("s-test", "2026-12-02T00:00:00.000Z");
  const deleteResponse = status === 204
    ? new Response(null, { status })
    : Response.json({ error: { code: "not-found", message: "会话不存在" } }, { status });
  const saved = { ...session, sessionFile: "/p/a/s-test.jsonl" };
  if (status === 404) useAppStore.getState().addSession(session);
  else useAppStore.setState({ sessions: [saved] });
  useAppStore.getState().selectSession(session.id);

  let finishOldRead!: (response: Response) => void;
  const oldSessions = new Promise<Response>((resolve) => { finishOldRead = resolve; });
  let sessionReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return deleteResponse;
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (sessionReads++ === 0) return oldSessions;
    return Response.json({ error: { code: "internal" } }, { status: 500 });
  }));
  const oldRead = useAppStore.getState().loadLists();
  try {
    await expect(useAppStore.getState().removeSession(session.id)).resolves.toBeUndefined();
    expect(useAppStore.getState().optimisticIds).toEqual([]);
    expect(useAppStore.getState().sessions).toEqual([]);
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();

    await expect(useAppStore.getState().loadLists()).rejects.toMatchObject({ status: 500 });
  } finally {
    finishOldRead(Response.json({ sessions: status === 204 ? [saved] : [] }));
    await oldRead;
  }
  expect(useAppStore.getState().sessions).toEqual([]);
  expect(useAppStore.getState().initialSelectionResolved).toBe(false);
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
});

it("确认删除项目后立即剪掉项目行与该项目的全部会话和选择，不等待刷新", async () => {
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  const secondDraft = { ...draft, id: "s-second" };
  const saved = { ...draft, id: "s-saved", sessionFile: "/p/a/s-saved.jsonl" };
  const otherDraft = { ...draft, id: "s-other", projectPath: "/p/b" };
  useAppStore.setState({
    sessions: [saved],
    projects: [
      { path: "/p/a", name: "a", trustProject: false, addedAt: "2026-12-01T00:00:00.000Z" },
      { path: "/p/b", name: "b", trustProject: false, addedAt: "2026-12-01T00:00:00.000Z" },
    ],
  });
  useAppStore.getState().addSession(draft);
  useAppStore.getState().addSession(secondDraft);
  useAppStore.getState().addSession(otherDraft);
  useAppStore.getState().selectSession(draft.id);
  const fetch = stubLists([], new Response(null, { status: 204 }));

  await useAppStore.getState().removeProject(draft.projectPath);
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["/api/projects/%2Fp%2Fa", "DELETE"]]);
  // 服务端连带删掉该项目的会话行，本地立刻同步：抽屉不再显示点了就 404 的行。
  expect(useAppStore.getState().sessions).toEqual([otherDraft]);
  expect(useAppStore.getState().optimisticIds).toEqual([otherDraft.id]);
  expect(useAppStore.getState().projects.map((project) => project.path)).toEqual(["/p/b"]);
  expect(useAppStore.getState().selectedProjectPath).toBeNull();
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
});

it("移除项目时作废在途的列表读取，迟到的响应不会把项目加回来", async () => {
  const removed = { path: "/p/a", name: "a", trustProject: false, addedAt: "2026-12-01T00:00:00.000Z" };
  const kept = { path: "/p/b", name: "b", trustProject: false, addedAt: "2026-12-01T00:00:00.000Z" };
  const addedLater = { path: "/p/c", name: "c", trustProject: false, addedAt: "2026-12-02T00:00:00.000Z" };
  useAppStore.setState({ projects: [removed, kept], initialSelectionResolved: true });

  // 删除前发出的列表读受控延迟，响应里仍带着即将被删的项目。
  let finishStaleRead!: () => void;
  const staleProjects = new Promise<void>((resolve) => { finishStaleRead = resolve; });
  let projectReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (url === "/api/projects") {
      if (projectReads++ === 0) {
        await staleProjects;
        return Response.json({ projects: [removed, kept] });
      }
      return Response.json({ projects: [kept, addedLater] });
    }
    return Response.json({ sessions: [] });
  }));

  const staleRead = useAppStore.getState().loadLists();
  await vi.waitFor(() => expect(projectReads).toBe(1));
  await useAppStore.getState().removeProject(removed.path);
  expect(useAppStore.getState().projects.map((project) => project.path)).toEqual([kept.path]);

  finishStaleRead();
  await staleRead;
  expect(useAppStore.getState().projects.map((project) => project.path)).toEqual([kept.path]);

  // 桌面端 removeProject 后还会 reloadLists()：作废只影响在途读，新读照常写回。
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().projects.map((project) => project.path)).toEqual([kept.path, addedLater.path]);
});

it.each([
  { marked: true, status: 500, code: "internal" },
  { marked: true, status: 404, code: "http-error" },
  { marked: false, status: 404, code: "not-found" },
])("删除失败时保留会话并传播错误：%j", async ({ marked, status, code }) => {
  const session = summary("s-test", "2026-12-02T00:00:00.000Z");
  if (marked) useAppStore.getState().addSession(session);
  else useAppStore.setState({ sessions: [session] });
  useAppStore.getState().selectSession(session.id);
  const fetch = stubLists([], Response.json({ error: { code } }, { status }));

  await expect(useAppStore.getState().removeSession(session.id)).rejects.toMatchObject({ status, code });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().sessions).toEqual([session]);
  expect(useAppStore.getState().optimisticIds).toEqual(marked ? [session.id] : []);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(session.id);
});

it.each([
  { type: "error", code: "session-not-found", message: "会话不存在：s-gone" },
  { type: "error", code: "session-not-found", message: "会话缺少 pi 会话文件：s-gone" },
  { type: "session.invalidate", reason: "process-closed" },
] as const)("WebSocket 确认乐观会话消失时刷新并移除该行，保留其他草稿：%j", async (message) => {
  const missing = summary("s-gone", "2026-12-01T00:00:00.000Z");
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  useAppStore.getState().addSession(missing);
  useAppStore.getState().addSession(draft);
  useAppStore.getState().selectSession(missing.id);
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().optimisticIds).toEqual([missing.id, draft.id]);

  createSessionStore().getState().handleMessage({ ...message, sessionId: missing.id });
  await vi.waitFor(() => expect(useAppStore.getState().sessions).toEqual([draft]));
  expect(useAppStore.getState().optimisticIds).toEqual([draft.id]);
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(useAppStore.getState().selectedProjectPath).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
});

it("WebSocket 报告非乐观会话不存在时不修改列表或选择", () => {
  const saved = summary("s-saved", "2026-12-02T00:00:00.000Z");
  useAppStore.setState({ sessions: [saved] });
  useAppStore.getState().selectSession(saved.id);
  const fetch = stubLists([]);

  createSessionStore().getState().handleMessage({
    type: "error", code: "session-not-found", sessionId: saved.id, message: "无法打开会话",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState().sessions).toEqual([saved]);
  expect(useAppStore.getState().selectedSessionId).toBe(saved.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(saved.id);
});

it("首次加载没有已存选择时选中最近活动的会话并写入 localStorage", async () => {
  stubLists([summary("s-old", "2026-12-01T00:00:00.000Z"), summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
  expect(localStorage.getItem("m-pi.selectedSessionId")).toBe("s-new");
});

it("首次加载已存选择有效时保持不动", async () => {
  localStorage.setItem("m-pi.selectedSessionId", "s-old");
  useAppStore.setState({ selectedSessionId: "s-old" });
  stubLists([summary("s-old", "2026-12-01T00:00:00.000Z"), summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-old");
});

it("首次加载已存选择已失效时回落到最近会话", async () => {
  localStorage.setItem("m-pi.selectedSessionId", "s-gone");
  useAppStore.setState({ selectedSessionId: "s-gone" });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
});

it("首次成功加载为空时，后续首次有数据也不自动选中会话", async () => {
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().initialSelectionResolved).toBe(true);
  expect(useAppStore.getState().selectedSessionId).toBeNull();

  const saved = summary("s-saved", "2026-12-02T00:00:00.000Z");
  stubLists([saved]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().sessions).toEqual([saved]);
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
});

it("非首次刷新不会把选择换成最新会话", async () => {
  useAppStore.setState({ selectedSessionId: "s-old", initialSelectionResolved: true });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z"), summary("s-old", "2026-12-01T00:00:00.000Z")]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().selectedSessionId).toBe("s-old");
});

it("localStorage 写入抛错时不阻塞加载", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
  stubLists([summary("s-new", "2026-12-02T00:00:00.000Z")]);
  await expect(useAppStore.getState().loadLists()).resolves.toBeUndefined();
  expect(useAppStore.getState().selectedSessionId).toBe("s-new");
  setItem.mockRestore();
});

it("首次加载的兜底选择跳过未落库的乐观会话", async () => {
  const saved = summary("s-saved", "2026-12-01T00:00:00.000Z");
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  useAppStore.getState().addSession(draft);
  stubLists([saved]);

  await useAppStore.getState().loadLists();

  expect(useAppStore.getState().sessions).toEqual([draft, saved]);
  expect(useAppStore.getState().selectedSessionId).toBe(saved.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(saved.id);
});
