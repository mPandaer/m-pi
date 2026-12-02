// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../client/src/store/app.js";
import { createSessionStore } from "../../client/src/store/session.js";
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
  localStorage.clear();
  useAppStore.setState({
    projects: [], sessions: [], selectedSessionId: null, selectedProjectPath: null, optimisticIds: [],
  });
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

it.each([true, false])("关闭仍有乐观标记的会话，刷新后根据是否已落库（%s）保留选择", async (persisted) => {
  const local = summary("s-new", "2026-12-02T00:00:00.000Z");
  const saved = { ...local, sessionFile: "/p/a/s-new.jsonl", title: "服务端标题" };
  useAppStore.getState().addSession(local);
  useAppStore.getState().selectSession(local.id);
  useAppStore.getState().forgetOptimistic(local.id);

  expect(useAppStore.getState().optimisticIds).toEqual([]);
  expect(useAppStore.getState().sessions).toEqual([local]);
  expect(useAppStore.getState().selectedSessionId).toBe(local.id);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(local.id);

  stubLists(persisted ? [saved] : []);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().sessions).toEqual(persisted ? [saved] : []);
  expect(useAppStore.getState().selectedSessionId).toBe(persisted ? local.id : null);
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBe(persisted ? local.id : null);
});

it.each([204, 404])("DELETE 返回 %i 时直接移除该行和选择，不等待刷新", async (status) => {
  const session = summary("s-test", "2026-12-02T00:00:00.000Z");
  const deleteResponse = status === 204
    ? new Response(null, { status })
    : Response.json({ error: { code: "not-found", message: "会话不存在" } }, { status });
  if (status === 404) useAppStore.getState().addSession(session);
  else useAppStore.setState({ sessions: [session] });
  useAppStore.getState().selectSession(session.id);
  const fetch = stubLists([], deleteResponse);

  await expect(useAppStore.getState().removeSession(session.id)).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().optimisticIds).toEqual([]);
  expect(useAppStore.getState().sessions).toEqual([]);
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
});

it("确认删除项目后立即清理该项目的乐观会话和选择，不等待刷新", async () => {
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  const secondDraft = { ...draft, id: "s-second" };
  const saved = { ...draft, id: "s-saved", sessionFile: "/p/a/s-saved.jsonl" };
  const otherDraft = { ...draft, id: "s-other", projectPath: "/p/b" };
  useAppStore.setState({ sessions: [saved] });
  useAppStore.getState().addSession(draft);
  useAppStore.getState().addSession(secondDraft);
  useAppStore.getState().addSession(otherDraft);
  useAppStore.getState().selectSession(draft.id);
  const fetch = stubLists([], new Response(null, { status: 204 }));

  await useAppStore.getState().removeProject(draft.projectPath);
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["/api/projects/%2Fp%2Fa", "DELETE"]]);
  expect(useAppStore.getState().sessions).toEqual([saved, otherDraft]);
  expect(useAppStore.getState().optimisticIds).toEqual([otherDraft.id]);
  expect(useAppStore.getState().selectedProjectPath).toBeNull();
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem(SELECTED_SESSION_KEY)).toBeNull();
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

it("WebSocket 报告乐观会话不存在时刷新并移除该行，保留未被报告的草稿", async () => {
  const missing = summary("s-gone", "2026-12-01T00:00:00.000Z");
  const draft = summary("s-draft", "2026-12-02T00:00:00.000Z");
  useAppStore.getState().addSession(missing);
  useAppStore.getState().addSession(draft);
  useAppStore.getState().selectSession(missing.id);
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().optimisticIds).toEqual([missing.id, draft.id]);

  createSessionStore().getState().handleMessage({
    type: "error", code: "session-not-found", sessionId: missing.id, message: "无法打开会话",
  });
  await vi.waitFor(() => expect(useAppStore.getState().sessions).toEqual([draft]));
  expect(useAppStore.getState().optimisticIds).toEqual([draft.id]);
  expect(useAppStore.getState().selectedSessionId).toBeNull();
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
