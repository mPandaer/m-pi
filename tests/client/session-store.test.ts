import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "@shared/session.js";
import type { SessionSummary } from "@shared/types.js";
import type { ClientMessage } from "@shared/ws.js";
import { useAppStore } from "../../client/src/store/app.js";
import { createSessionStore, useSessionStore, viewFromSnapshot, type SessionView } from "../../client/src/store/session.js";
import type { SessionSocket } from "../../client/src/lib/socket.js";

function setStoreView(
  store: ReturnType<typeof createSessionStore>,
  snapshot: SessionSnapshot,
): void {
  const view = viewFromSnapshot(snapshot);
  store.setState({
    views: new Map([[view.sessionId, view]]),
    visibleId: view.sessionId,
    hot: [view.sessionId],
  });
}

function makeSnapshot(revision = 1, title = "标题"): SessionSnapshot {
  return {
    sessionId: "s1",
    revision,
    state: {
      status: "running",
      title,
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: null,
      lastReadAt: null,
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
  };
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s1",
    sessionFile: "/s.jsonl",
    projectPath: "/p/a",
    title: "旧标题",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    lastCompletedAt: null,
    lastReadAt: null,
    running: false,
    lastError: null,
    titleSyncPending: false,
    ...overrides,
  };
}

function fakeSocket(sent: ClientMessage[], closes: { count: number } = { count: 0 }): SessionSocket {
  return {
    connect: () => {},
    close: () => { closes.count += 1; },
    send: (message) => { sent.push(message); },
    subscribe: (sessionId, knownRevision) => {
      sent.push({
        type: "subscribe",
        sessionId,
        ...(knownRevision === undefined ? {} : { knownRevision }),
      });
    },
    unsubscribe: () => {},
  };
}

function createStore(sent: ClientMessage[] = []) {
  return createSessionStore({ createSocket: () => fakeSocket(sent) });
}

beforeEach(() => {
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
  useAppStore.setState({
    projects: [],
    sessions: [makeSummary()],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("snapshot 消息建立会话视图", () => {
  const store = createStore();
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 2, ...makeSnapshot(3) });

  const view = store.getState().views.get("s1");
  expect(view?.revision).toBe(3);
  expect(view?.status).toBe("synced");
  expect(view?.entries).toEqual([]);
});

it("patch 应用到对应视图；revision 不连续时请求 resync", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 2, ...makeSnapshot(1) });

  store.getState().handleMessage({
    type: "patch", protocolVersion: 2, sessionId: "s1", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "新标题" } }],
  });
  expect(store.getState().views.get("s1")?.state.title).toBe("新标题");
  expect(store.getState().views.get("s1")?.revision).toBe(2);

  store.getState().handleMessage({
    type: "patch", protocolVersion: 2, sessionId: "s1", baseRevision: 99, revision: 100,
    ops: [{ op: "state.patch", state: { title: "跳过" } }],
  });
  expect(store.getState().views.get("s1")?.state.title).toBe("新标题");
  expect(store.getState().views.get("s1")?.status).toBe("stale");
  expect(sent).toContainEqual({ type: "resync", sessionId: "s1" });
});

it("sessionUpdate 更新对应 sessions 行的状态、标题与未读时间", () => {
  const store = createStore();
  store.getState().handleMessage({
    type: "sessionUpdate",
    sessionId: "s1",
    status: "completed-unread",
    needsAction: false,
    title: "新标题",
    lastActivityAt: "2026-01-03T00:00:00.000Z",
    lastCompletedAt: "2026-01-03T00:00:00.000Z",
    lastReadAt: null,
    error: null,
  });

  const row = useAppStore.getState().sessions.find((session) => session.id === "s1");
  expect(row).toMatchObject({
    title: "新标题",
    running: false,
    lastActivityAt: "2026-01-03T00:00:00.000Z",
    lastCompletedAt: "2026-01-03T00:00:00.000Z",
  });
});

it("sessionsChanged 触发 loadLists", () => {
  const store = createStore();
  const loadLists = vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
  store.getState().handleMessage({ type: "sessionsChanged" });
  expect(loadLists).toHaveBeenCalledTimes(1);
});

it("disconnect 关闭 socket、清空视图，下一次 connect 使用新 socket", () => {
  const closes = { count: 0 };
  let created = 0;
  const store = createSessionStore({
    createSocket: () => { created += 1; return fakeSocket([], closes); },
  });
  store.getState().connect();
  setStoreView(store, makeSnapshot());
  store.getState().disconnect();

  expect(closes.count).toBe(1);
  expect(store.getState()).toMatchObject({
    connection: "closed",
    visibleId: null,
    hot: [],
    error: null,
    pendingPromptUnknown: false,
  });
  expect(store.getState().views.size).toBe(0);

  store.getState().connect();
  expect(created).toBe(2);
});

it("session.invalidate 标记 stale，可见会话立即 resync", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 2, ...makeSnapshot(1) });

  store.getState().handleMessage({
    type: "session.invalidate",
    sessionId: "s1",
    reason: "queue-overflow",
  });

  expect(store.getState().views.get("s1")?.status).toBe("stale");
  expect(sent).toContainEqual({ type: "resync", sessionId: "s1" });
});

it("热会话最多 5 个，优先淘汰非 running 的最久未用", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  const views = new Map<string, SessionView>();
  for (const id of ["a", "b", "c", "d", "e"]) {
    const base = makeSnapshot(1);
    views.set(id, viewFromSnapshot({
      ...base,
      sessionId: id,
      state: { ...base.state, status: id === "a" ? "running" : "completed-read" },
    }));
  }
  store.setState({ views });
  for (const id of ["a", "b", "c", "d", "e"]) store.getState().touchHot(id);
  store.getState().touchHot("f");

  expect(store.getState().hot).toEqual(["a", "c", "d", "e", "f"]);
  expect(store.getState().views.has("b")).toBe(false);
  const watch = sent.filter((message) => message.type === "watch").at(-1);
  expect(watch?.type).toBe("watch");
  if (watch?.type === "watch") {
    expect(watch.sessions.some((item) => item.sessionId === "f")).toBe(true);
  }
});

it("非可见热会话的 patch 更新其视图，不改变 visibleId", () => {
  const store = createStore();
  const first = makeSnapshot(1);
  const second = makeSnapshot(1);
  store.setState({
    views: new Map([
      ["s1", viewFromSnapshot(first)],
      ["s2", viewFromSnapshot({ ...second, sessionId: "s2" })],
    ]),
    visibleId: "s1",
    hot: ["s2", "s1"],
  });

  store.getState().handleMessage({
    type: "patch", protocolVersion: 2, sessionId: "s2", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "s2 新标题" } }],
  });

  expect(store.getState().visibleId).toBe("s1");
  expect(store.getState().views.get("s2")?.state.title).toBe("s2 新标题");
});

it("热会话失效只标记 stale，不立即 resync", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({
    connection: "open",
    views: new Map([["s1", viewFromSnapshot(makeSnapshot(1))]]),
    visibleId: "s2",
    hot: ["s1", "s2"],
  });

  store.getState().handleMessage({
    type: "session.invalidate", sessionId: "s1", reason: "queue-overflow",
  });

  expect(store.getState().views.get("s1")?.status).toBe("stale");
  expect(sent.some((message) => message.type === "resync" && message.sessionId === "s1")).toBe(false);
});

it("subscribe 保留已有视图，并带上 knownRevision", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 2, ...makeSnapshot(7) });
  store.getState().subscribe("s1");

  expect(store.getState().visibleId).toBe("s1");
  expect(store.getState().views.get("s1")?.revision).toBe(7);
  expect(sent).toContainEqual({ type: "subscribe", sessionId: "s1", knownRevision: 7 });
});

it("运行中的会话不发送 prompt，空闲时发送", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 2, ...makeSnapshot(1) });
  expect(store.getState().sendMessage("运行中")).toBe(false);
  expect(sent.filter((message) => message.type === "prompt")).toEqual([]);

  setStoreView(store, { ...makeSnapshot(2), state: { ...makeSnapshot(2).state, status: "completed-read" } });
  expect(store.getState().sendMessage("空闲")).toBe(true);
  expect(sent).toContainEqual({
    type: "prompt",
    sessionId: "s1",
    text: "空闲",
    clientMessageId: expect.any(String),
  });
});

it("连接未打开时 sendMessage 返回 false 且不发送", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  setStoreView(store, { ...makeSnapshot(1), state: { ...makeSnapshot(1).state, status: "completed-read" } });
  expect(store.getState().sendMessage("还没连上")).toBe(false);
  expect(sent).toEqual([]);
});

it("commandResult 按 requestId 关联命令，消费后清空待处理项", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  setStoreView(store, makeSnapshot(1));
  store.setState({ connection: "open" });
  store.getState().runCommand("/export", "");

  const request = sent.find((message) => message.type === "runCommand");
  if (request?.type !== "runCommand") throw new Error("未发送 runCommand");

  store.getState().handleMessage({
    type: "commandResult",
    sessionId: "s1",
    requestId: request.requestId,
    ok: true,
    data: { url: "/api/sessions/s1/export?format=html" },
  });
  expect(store.getState().commandResult).toEqual({
    requestId: request.requestId,
    name: "/export",
    ok: true,
    data: { url: "/api/sessions/s1/export?format=html" },
    error: null,
  });
  store.getState().clearCommandResult();
  expect(store.getState().commandResult).toBeNull();
});
