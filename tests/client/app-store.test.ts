// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../client/src/store/app.js";
import type { SessionSummary } from "../../src/shared/types.js";

function summary(id: string, lastActivityAt: string, title = id): SessionSummary {
  return {
    id, sessionFile: null, projectPath: "/p/a", title, createdAt: lastActivityAt,
    lastActivityAt, lastCompletedAt: null, lastReadAt: null,
    running: false, lastError: null, titleSyncPending: false,
  };
}

function stubLists(serverSessions: SessionSummary[]): void {
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    const body = path.startsWith("/api/projects") ? { projects: [] } : { sessions: serverSessions };
    return new Response(JSON.stringify(body), { status: 200 });
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({
    projects: [], sessions: [], selectedSessionId: null, optimisticIds: [],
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

it("关闭进程后摘掉标记，下一次刷新不再保留", async () => {
  useAppStore.getState().addSession(summary("s-new", "2026-12-02T00:00:00.000Z"));
  useAppStore.getState().forgetOptimistic("s-new");
  stubLists([]);
  await useAppStore.getState().loadLists();
  expect(useAppStore.getState().sessions).toEqual([]);
});
