// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry, SessionSnapshot, TurnState } from "@shared/session.js";
import type { SessionSummary } from "@shared/types.js";
import type { ClientMessage } from "@shared/ws.js";
import { useAppStore } from "../../client/src/core/store/app.js";
import { chatDisclosureFor, resetChatDisclosure, setChatDisclosure } from "../../client/src/core/chat-disclosure.js";
import { localImageBlobs, localImageUrls } from "../../client/src/core/session-images.js";
import { applyPatch, createSessionStore, QUEUE_REQUEST_TIMEOUT_MS, useSessionStore, viewFromSnapshot, type SessionView } from "../../client/src/core/store/session.js";
import type { ConnectionStatus, SessionSocket, SocketHandlers } from "../../client/src/core/socket.js";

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

/** 带一条轮次条目的快照，用来断言停止请求的同一轮证据。 */
function makeSnapshotWithTurn(
  turnState: TurnState,
  revision = 1,
  turnId = "turn-1",
  sessionId = "s1",
): SessionSnapshot {
  const snapshot = makeSnapshot(revision);
  const entry: ChatEntry = { id: turnId, type: "turn", text: "", turnState };
  return { ...snapshot, sessionId, entries: [entry] };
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
    send: (message) => { sent.push(message); return true; },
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

/** 记录 socket 回调，用来模拟链路断开与恢复。 */
function createStoreWithStatus(sent: ClientMessage[] = []) {
  const status: { current: ((value: ConnectionStatus) => void) | null } = { current: null };
  const store = createSessionStore({
    createSocket: (handlers: SocketHandlers) => {
      status.current = handlers.onStatus;
      return fakeSocket(sent);
    },
  });
  return { store, status };
}

beforeEach(() => {
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    commandResult: null,
    stopRequest: null,
    stopRequests: new Map(),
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
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(3) });

  const view = store.getState().views.get("s1");
  expect(view?.revision).toBe(3);
  expect(view?.status).toBe("synced");
  expect(view?.entries).toEqual([]);
});

it("patch 应用到对应视图；revision 不连续时请求 resync", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(1) });

  store.getState().handleMessage({
    type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "新标题" } }],
  });
  expect(store.getState().views.get("s1")?.state.title).toBe("新标题");
  expect(store.getState().views.get("s1")?.revision).toBe(2);

  store.getState().handleMessage({
    type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 99, revision: 100,
    ops: [{ op: "state.patch", state: { title: "跳过" } }],
  });
  expect(store.getState().views.get("s1")?.state.title).toBe("新标题");
  expect(store.getState().views.get("s1")?.status).toBe("stale");
  // 补丁链断掉时本地视图不可信：不带 knownRevision，必须换一份完整快照。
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
  });
  expect(store.getState().views.size).toBe(0);

  store.getState().connect();
  expect(created).toBe(2);
});

it("session.invalidate 标记 stale，可见会话立即 resync", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(1) });

  store.getState().handleMessage({
    type: "session.invalidate",
    sessionId: "s1",
    reason: "queue-overflow",
  });

  expect(store.getState().views.get("s1")?.status).toBe("stale");
  // 恢复型 resync 带上本地 revision，服务器可以只回确认。
  expect(sent).toContainEqual({ type: "resync", sessionId: "s1", knownRevision: 1 });
});

it.each(["process-closed", "view-rebuilt"] as const)("%s 失效只清掉名单，完整快照恢复名单", (reason) => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  const snapshot = makeSnapshotWithTurn("completed");
  const agents = [{ id: "a1", agent: "explorer" }];
  snapshot.state.subagents = agents;
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...snapshot });

  const token = reason === "view-rebuilt" ? { token: 2 } : {};
  store.getState().handleMessage({ type: "session.invalidate", sessionId: "s1", reason, ...token });

  expect(store.getState().views.get("s1")).toMatchObject({
    status: "stale",
    entries: snapshot.entries,
    state: { subagents: [] },
  });
  expect(sent).toContainEqual({ type: "resync", sessionId: "s1", ...token });

  store.getState().handleMessage({
    type: "snapshot", protocolVersion: 3, ...snapshot, revision: 2,
  });
  expect(store.getState().views.get("s1")).toMatchObject({ status: "synced", state: { subagents: agents } });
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

it("淘汰一个热视图保留两个会话的待确认提交和其他会话的排队图片", () => {
  let urlSequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++urlSequence}`);
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  const session = store.getState();
  const images = [{ mimeType: "image/gif" as const, data: "eA==" }];
  const snapshot = makeSnapshot();
  store.setState({ connection: "open" });

  function sendQueuedAndPending(sessionId: string) {
    session.subscribe(sessionId);
    session.handleMessage({ ...snapshot, sessionId, type: "snapshot", protocolVersion: 3 });
    const queuedBlob = new Blob([`${sessionId}-queued`], { type: "image/gif" });
    const queuedId = session.sendMessage("", images, "queue", [queuedBlob]) as string;
    const queued: ChatEntry = { id: queuedId, type: "user", text: "", queued: true, images: [{ mimeType: "image/gif", bytes: queuedBlob.size }] };
    session.handleMessage({ type: "patch", sessionId, protocolVersion: 3, baseRevision: 1, revision: 2, ops: [{ op: "entry.upsert", entry: queued }] });
    const pendingBlob = new Blob([`${sessionId}-pending`], { type: "image/gif" });
    const pendingId = session.sendMessage("", images, "queue", [pendingBlob]) as string;
    return { queued, queuedBlob, pendingId, pendingBlob };
  }

  try {
    const evicted = sendQueuedAndPending("s1");
    const retained = sendQueuedAndPending("s2");
    const [retainedUrl] = localImageUrls(retained.queued.id)!;
    for (const id of ["s3", "s4", "s5", "s6"]) {
      session.subscribe(id);
      session.handleMessage({ ...snapshot, sessionId: id, type: "snapshot", protocolVersion: 3 });
    }
    expect(store.getState().views.has("s1")).toBe(false);
    expect(store.getState().views.has("s2")).toBe(true);
    expect(sent.filter((message) => message.type === "watch").at(-1)?.sessions.map(({ sessionId }) => sessionId))
      .toEqual(["s2", "s3", "s4", "s5"]);
    expect(store.getState().submissions.get("s1")).toMatchObject({ entryId: evicted.pendingId, outcome: "pending" });
    expect(localImageBlobs(evicted.pendingId)).toEqual([evicted.pendingBlob]);
    expect(store.getState().submissions.get("s2")).toMatchObject({ entryId: retained.pendingId, outcome: "pending" });
    expect(localImageBlobs(retained.pendingId)).toEqual([retained.pendingBlob]);
    expect(localImageBlobs(retained.queued.id)).toEqual([retained.queuedBlob]);
    expect(localImageUrls(retained.queued.id)).toEqual([retainedUrl]);
    expect(revokeUrl).not.toHaveBeenCalledWith(retainedUrl);

    session.subscribe("s1");
    session.handleMessage({ ...snapshot, type: "snapshot", protocolVersion: 3, revision: 3, entries: [
      evicted.queued, { ...evicted.queued, id: evicted.pendingId },
    ] });
    expect(store.getState().submissions.get("s1")?.outcome).toBe("accepted");
    expect(localImageBlobs(evicted.pendingId)).toEqual([evicted.pendingBlob]);
    expect(localImageUrls(evicted.pendingId)).toHaveLength(1);
    expect(localImageBlobs(evicted.queued.id)).toBeUndefined();
  } finally {
    session.disconnect();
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
    type: "patch", protocolVersion: 3, sessionId: "s2", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "s2 新标题" } }],
  });

  expect(store.getState().visibleId).toBe("s1");
  expect(store.getState().views.get("s2")?.state.title).toBe("s2 新标题");
});

it("失效编号随 resync 带回，回复与失效一一对应", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(1) });

  store.getState().handleMessage({
    type: "session.invalidate", sessionId: "s1", reason: "view-rebuilt", token: 7,
  });

  expect(sent).toContainEqual({
    type: "resync", sessionId: "s1", knownRevision: 1, token: 7,
  });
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
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(7) });
  store.getState().subscribe("s1");

  expect(store.getState().visibleId).toBe("s1");
  expect(store.getState().views.get("s1")?.revision).toBe(7);
  expect(sent).toContainEqual({ type: "subscribe", sessionId: "s1", knownRevision: 7 });
});

it("运行中也可发送，成功后返回乐观条目 id", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshot(1) });
  expect(store.getState().sendMessage("运行中")).toEqual(expect.any(String));
  expect(sent).toContainEqual({
    type: "prompt",
    sessionId: "s1",
    text: "运行中",
    clientMessageId: expect.any(String),
  });

  const idle = makeSnapshot(2);
  store.getState().handleMessage({ ...idle, type: "snapshot", protocolVersion: 3,
    entries: [{ id: `user-${sent.find((message) => message.type === "prompt")!.clientMessageId}`, type: "user", text: "运行中", queued: true }],
    state: { ...idle.state, status: "completed-read" },
  });
  const entryId = store.getState().sendMessage("空闲");
  expect(entryId).toEqual(expect.any(String));
  expect(sent).toContainEqual({
    type: "prompt",
    sessionId: "s1",
    text: "空闲",
    clientMessageId: expect.any(String),
  });
});

it("图文提交绑定当前可见会话并带上发送方式", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  const snapshot = makeSnapshot();
  setStoreView(store, { ...snapshot, sessionId: "s2", state: { ...snapshot.state, status: "completed-read" } });
  store.setState({ connection: "open" });
  const images = [{ mimeType: "image/png" as const, data: "AQ==" }];

  expect(store.getState().sendMessage("当前会话图文", images, "queue")).toEqual(expect.any(String));
  store.getState().disconnect();
  expect(sent).toEqual([expect.objectContaining({ type: "prompt", sessionId: "s2", images, send: "queue" })]);
});

it("图片数据未通过共享校验时不提交 prompt", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  const snapshot = makeSnapshot();
  setStoreView(store, { ...snapshot, state: { ...snapshot.state, status: "completed-read" } });
  store.setState({ connection: "open" });
  const images = Array.from({ length: 5 }, () => ({ mimeType: "image/png" as const, data: "AQ==" }));

  expect(store.getState().sendMessage("五张图", images)).toBe(false);
  expect(sent).toHaveLength(0);
});

it("WebSocket 拒绝发送时 sendMessage 返回 false", () => {
  const socket = { ...fakeSocket([]), send: vi.fn(() => false) };
  const store = createSessionStore({ createSocket: () => socket });
  const snapshot = makeSnapshot();
  setStoreView(store, { ...snapshot, state: { ...snapshot.state, status: "completed-read" } });
  store.setState({ connection: "open" });

  expect(store.getState().sendMessage("还在草稿里")).toBe(false);
  expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({ type: "prompt" }));
});

it("连接打开但 WebSocket 拒绝发送时 sendExtensionResponse 返回 false", () => {
  const socket = { ...fakeSocket([]), send: vi.fn(() => false) };
  const store = createSessionStore({ createSocket: () => socket });
  setStoreView(store, makeSnapshot());
  store.setState({ connection: "open" });

  // 连接状态是 open，但这一帧没写出去：报成功会让 sheet 误判已回答并关掉重试。
  expect(store.getState().sendExtensionResponse("r1", { confirmed: true })).toBe(false);
  expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({
    type: "extensionResponse",
    sessionId: "s1",
    requestId: "r1",
  }));

  socket.send.mockReturnValue(true);
  expect(store.getState().sendExtensionResponse("r1", { confirmed: true })).toBe(true);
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

it("停止请求只发送一次，断线标记未知，同步后按同一轮证据清理", () => {
  const sent: ClientMessage[] = [];
  const { store, status } = createStoreWithStatus(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });

  expect(store.getState().abort()).toBe(true);
  expect(store.getState().stopRequest).toEqual({
    sessionId: "s1", turnId: "turn-1", status: "requested",
  });
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);

  // 同一轮还在停止中：重复点击不再发送。
  expect(store.getState().abort()).toBe(false);
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);

  // 服务端还没把这一轮标成 stopping：无关补丁不清掉等待中的请求。
  store.getState().handleMessage({
    type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "改名" } }],
  });
  expect(store.getState().stopRequest).toMatchObject({ turnId: "turn-1", status: "requested" });

  status.current?.("reconnecting");
  expect(store.getState().stopRequest).toMatchObject({ turnId: "turn-1", status: "unknown" });

  // 连接恢复但还没拿到权威视图：仍是未知，也不会自动重发。
  status.current?.("open");
  expect(store.getState().stopRequest).toMatchObject({ status: "unknown" });
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);

  // 快照给出同一轮的服务器状态：停止已收束，请求清空。
  store.getState().handleMessage({
    type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("stopped", 5),
  });
  expect(store.getState().stopRequest).toBeNull();
});

it("停止与发送都要求连接打开且视图已同步", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });
  // 连接未打开：停止不发送。
  expect(store.getState().abort()).toBe(false);
  expect(sent.filter((message) => message.type === "abort")).toEqual([]);

  // 已连接但视图失效：发送与停止都不做，等快照同步。
  setStoreView(store, { ...makeSnapshot(2), state: { ...makeSnapshot(2).state, status: "completed-read" } });
  store.setState({
    connection: "open",
    views: new Map([["s1", { ...store.getState().views.get("s1")!, status: "stale" }]]),
  });
  expect(store.getState().sendMessage("还没同步")).toBe(false);
  expect(sent.filter((message) => message.type === "prompt")).toEqual([]);

  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 3) });
  store.setState({
    views: new Map([["s1", { ...store.getState().views.get("s1")!, status: "stale" }]]),
  });
  expect(store.getState().abort()).toBe(false);
  expect(sent.filter((message) => message.type === "abort")).toEqual([]);
});

it("其他会话的快照与补丁不接管当前会话的停止请求", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });
  expect(store.getState().abort()).toBe(true);

  store.getState().handleMessage({
    type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1, "turn-2"), sessionId: "s2",
  });
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", turnId: "turn-1" });

  store.getState().handleMessage({
    type: "patch", protocolVersion: 3, sessionId: "s2", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "s2 标题" } }],
  });
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", turnId: "turn-1" });
});

it("连接恢复但还没确认视图时不能发送或停止", () => {
  const sent: ClientMessage[] = [];
  const { store, status } = createStoreWithStatus(sent);
  store.setState({ connection: "open" });
  store.getState().connect();
  const idle = makeSnapshot(1);
  store.getState().handleMessage({
    type: "snapshot", protocolVersion: 3, ...idle, state: { ...idle.state, status: "completed-read" },
  });
  status.current?.("reconnecting");
  status.current?.("open");

  // 链路回来了，但这份缓存视图还没被服务器确认。
  expect(store.getState().views.get("s1")?.status).toBe("stale");
  expect(store.getState().sendMessage("恢复后")).toBe(false);
  expect(sent.filter((message) => message.type === "prompt")).toEqual([]);

  store.getState().handleMessage({ type: "subscribed", sessionId: "s1", revision: 1 });
  expect(store.getState().views.get("s1")?.status).toBe("synced");
  expect(store.getState().sendMessage("恢复后")).toEqual(expect.any(String));
});

it("没有视图的会话不能发送", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  store.setState({ connection: "open", visibleId: "s1" });

  expect(store.getState().sendMessage("无视图")).toBe(false);
  expect(sent).toEqual([]);
});

it("切回缓存会话时视图要等服务器确认才可操作", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  const first = viewFromSnapshot(makeSnapshot(1));
  const second = viewFromSnapshot({
    ...makeSnapshot(1),
    sessionId: "s2",
    state: { ...makeSnapshot(1).state, status: "completed-read" },
  });
  store.setState({
    connection: "open",
    views: new Map([["s1", first], ["s2", second]]),
    visibleId: "s1",
    hot: ["s1", "s2"],
  });

  store.getState().subscribe("s2");
  expect(store.getState().views.get("s2")?.status).toBe("stale");
  expect(store.getState().sendMessage("切回就发")).toBe(false);

  store.getState().handleMessage({ type: "subscribed", sessionId: "s2", revision: 1 });
  expect(store.getState().views.get("s2")?.status).toBe("synced");
  expect(store.getState().sendMessage("切回就发")).toEqual(expect.any(String));
});

it("其他会话的权威同步不会解除等待中的停止", () => {
  const sent: ClientMessage[] = [];
  const { store, status } = createStoreWithStatus(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });
  expect(store.getState().abort()).toBe(true);

  status.current?.("reconnecting");
  status.current?.("open");
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", status: "unknown" });

  // s2 的快照与确认与 s1 的停止无关，不能把它当成已同步。
  store.getState().handleMessage({
    type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("completed", 1, "turn-2", "s2"),
  });
  store.getState().handleMessage({ type: "subscribed", sessionId: "s2", revision: 1 });
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", status: "unknown" });

  // s1 的普通补丁也不能把它变回“正在停止”。
  store.getState().handleMessage({
    type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2,
    ops: [{ op: "state.patch", state: { title: "改名" } }],
  });
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", status: "unknown" });

  // 只有 s1 自己的权威视图才能给出结论。
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("stopping", 3) });
  expect(store.getState().stopRequest).toEqual({
    sessionId: "s1", turnId: "turn-1", status: "requested",
  });
});

it("停止等待中切换会话：两边各自保留请求，切回后不重复发送", () => {
  const sent: ClientMessage[] = [];
  const { store } = createStoreWithStatus(sent);
  store.setState({
    connection: "open",
    views: new Map([
      ["s1", viewFromSnapshot(makeSnapshotWithTurn("running", 1))],
      ["s2", viewFromSnapshot({ ...makeSnapshotWithTurn("running", 1, "turn-2"), sessionId: "s2" })],
    ]),
    visibleId: "s1",
    hot: ["s1", "s2"],
  });
  expect(store.getState().abort()).toBe(true);

  store.getState().subscribe("s2");
  store.getState().handleMessage({ type: "subscribed", sessionId: "s2", revision: 1 });

  // s1 还在等确认，但 s2 的停止不受影响，也不会覆盖 s1 的记录。
  expect(store.getState().stopRequest).toBeNull();
  expect(store.getState().abort()).toBe(true);
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s2", turnId: "turn-2" });
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(2);

  // 切回 s1：它自己的请求仍在，且不会重复发送。
  store.getState().subscribe("s1");
  store.getState().handleMessage({ type: "subscribed", sessionId: "s1", revision: 1 });
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", turnId: "turn-1" });
  expect(store.getState().abort()).toBe(false);
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(2);
});

it("恢复后的权威视图显示仍在运行：停止请求清空，允许手动重试", () => {
  const sent: ClientMessage[] = [];
  const { store, status } = createStoreWithStatus(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });
  expect(store.getState().abort()).toBe(true);

  // abort 在断线时丢了：恢复后的权威视图里同一轮仍在运行。
  status.current?.("reconnecting");
  status.current?.("open");
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 4) });

  expect(store.getState().stopRequest).toBeNull();
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);
  // 用户可手动重试，不会自动重发。
  expect(store.getState().abort()).toBe(true);
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(2);
});

it("停止请求收到同会话错误时定向重同步，恢复视图允许手动重试且不重发", () => {
  const sent: ClientMessage[] = [];
  const { store } = createStoreWithStatus(sent);
  store.setState({ connection: "open" });
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 1) });
  expect(store.getState().abort()).toBe(true);

  store.getState().handleMessage({
    type: "error", sessionId: "s1", code: "internal", message: "pi 进程未能退出",
  });

  expect(store.getState().error).toBe("pi 进程未能退出");
  expect(sent).toContainEqual({ type: "resync", sessionId: "s1", knownRevision: 1 });
  // 结果未知，不能停在“正在停止”，也不自动重发。
  expect(store.getState().stopRequest).toMatchObject({ sessionId: "s1", status: "unknown" });
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);

  // 重同步回来的权威视图仍显示同一轮在运行：停止没有生效，可以手动重试。
  store.getState().handleMessage({ type: "snapshot", protocolVersion: 3, ...makeSnapshotWithTurn("running", 4) });
  expect(store.getState().stopRequest).toBeNull();
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(1);
  expect(store.getState().abort()).toBe(true);
  expect(sent.filter((message) => message.type === "abort")).toHaveLength(2);
});

it.each([false, true])("权威快照使用同会话唯一调用证据迁移展开与行键，歧义=%s", (ambiguous) => {
  const store = createStore();
  const turn = (id: string, messageId: string, toolId: string): ChatEntry[] => [
    { id, type: "turn", text: "", turnState: "completed" },
    { id: messageId, type: "assistant", text: "先查看", thinking: "思考", assistantEnd: "tool", turnId: id },
    { id: toolId, type: "tool", toolCallId: "stable-call", text: "bash", turnId: id, toolPhase: "finished" },
  ];
  const old = { ...makeSnapshot(1), sessionId: "disclosure-test", entries: turn("live", "live-message", "live-tool") };
  setStoreView(store, old);
  setChatDisclosure(old.sessionId, "process-live", true);
  setChatDisclosure(old.sessionId, "live-tool", true);
  const entries = turn("saved", "saved-message", "saved-tool");
  if (ambiguous) entries.push(...turn("other", "other-message", "other-tool"));
  try {
    store.getState().handleMessage({ ...old, type: "snapshot", protocolVersion: 3, revision: 2, entries });
    const expanded = chatDisclosureFor(old.sessionId);
    expect(expanded.has("process-saved")).toBe(!ambiguous);
    expect(expanded.has("saved-tool")).toBe(!ambiguous);
    expect(expanded.has("process-other")).toBe(false);
    const rows = store.getState().views.get(old.sessionId)!.rebuiltRowIds;
    expect(rows?.get("process-live:live-message")).toBe(ambiguous ? undefined : "process-saved:saved-message");
    expect(rows?.get("process-live:live-tool")).toBe(ambiguous ? undefined : "process-saved:saved-tool");
  } finally {
    resetChatDisclosure();
  }
});

it("withdrawQueued 发送 queue.withdraw 且带 requestId，回执写入对应会话草稿", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  setStoreView(store, makeSnapshot(1));
  store.setState({ connection: "open" });
  localStorage.setItem("m-pi:draft:s1", "已有草稿");

  store.getState().withdrawQueued("user-c2");
  const request = sent.find((message) => message.type === "queue.withdraw");
  if (request?.type !== "queue.withdraw") throw new Error("未发送 queue.withdraw");
  expect(request).toMatchObject({ sessionId: "s1", entryId: "user-c2", requestId: expect.any(String) });

  store.getState().handleMessage({
    type: "commandResult",
    sessionId: "s1",
    requestId: request.requestId,
    ok: true,
    data: { text: "撤回的文字", imageCount: 1 },
  });

  expect(localStorage.getItem("m-pi:draft:s1")).toBe("已有草稿\n撤回的文字");
  expect(store.getState().takeQueueFeedback("s1")).toEqual([{ imageCount: 1, blobs: [], focus: true }]);
});

it("撤回回填时草稿为空则直接填入", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  setStoreView(store, makeSnapshot(1));
  store.setState({ connection: "open" });
  localStorage.removeItem("m-pi:draft:s1");

  store.getState().withdrawQueued("user-c2");
  const request = sent.find((message) => message.type === "queue.withdraw");
  if (request?.type !== "queue.withdraw") throw new Error("未发送 queue.withdraw");

  store.getState().handleMessage({
    type: "commandResult",
    sessionId: "s1",
    requestId: request.requestId,
    ok: true,
    data: { text: "撤回的文字", imageCount: 0 },
  });

  expect(localStorage.getItem("m-pi:draft:s1")).toBe("撤回的文字");
});

it("promoteQueued 发送 queue.promote 且带 requestId", () => {
  const sent: ClientMessage[] = [];
  const store = createStore(sent);
  setStoreView(store, makeSnapshot(1));
  store.setState({ connection: "open" });

  store.getState().promoteQueued("user-c2");

  expect(sent).toEqual([expect.objectContaining({
    type: "queue.promote",
    sessionId: "s1",
    entryId: "user-c2",
    requestId: expect.any(String),
  })]);
  store.getState().disconnect();
});


it("重连按原 requestId 恢复撤回回执，不覆盖当前应用命令结果", () => {
  const sent: ClientMessage[] = [];
  const { store, status } = createStoreWithStatus(sent);
  setStoreView(store, makeSnapshot(1));
  store.setState({ connection: "open" });
  localStorage.removeItem("m-pi:draft:s1");
  store.getState().withdrawQueued("user-c2");
  const withdraw = sent.find((message) => message.type === "queue.withdraw")!;
  status.current?.("reconnecting");
  expect(store.getState().takeQueueFeedback("s1")).toEqual([{ notice: "连接已断开，排队操作结果未知" }]);
  status.current?.("open");
  store.getState().handleMessage({ type: "hello", protocolVersion: 3 });
  expect(sent).toContainEqual({ ...withdraw, recoverOnly: true });
  store.getState().runCommand("/help", "");
  const command = sent.find((message) => message.type === "runCommand")!;
  store.getState().handleMessage({ type: "commandResult", sessionId: "s1", requestId: command.requestId, ok: true });
  const validResult = store.getState().commandResult;
  store.getState().handleMessage({
    type: "commandResult", sessionId: "s1", requestId: withdraw.requestId, ok: true,
    data: { text: "恢复的草稿", imageCount: 0 },
  });
  expect(store.getState().commandResult).toBe(validResult);
  expect(localStorage.getItem("m-pi:draft:s1")).toBe("恢复的草稿");
});

it.each(["withdrawQueued", "promoteQueued"] as const)("%s 未连接或发送失败时提示且忽略回执", (action) => {
  const sent: ClientMessage[] = [];
  const store = createSessionStore({ createSocket: () => ({
    ...fakeSocket(sent), send(message) { sent.push(message); return false; },
  }) });
  setStoreView(store, makeSnapshot(1));
  store.getState()[action]("user-c2");
  expect(sent).toHaveLength(0);
  expect(store.getState().takeQueueFeedback("s1")).toEqual([{ notice: "连接不可用，排队操作未发送" }]);
  store.setState({ connection: "open" });
  store.getState()[action]("user-c2");
  const request = sent.find((message) => message.type === "queue.withdraw" || message.type === "queue.promote")!;
  expect(store.getState().takeQueueFeedback("s1")).toEqual([{ notice: "连接不可用，排队操作未发送" }]);
  store.getState().handleMessage({ type: "commandResult", sessionId: "s1", requestId: request.requestId, ok: false });
  expect(store.getState().commandResult).toBeNull();
  expect(store.getState().takeQueueFeedback("s1")).toEqual([]);
});

it("队列操作回执必须匹配会话，已消费和超时的回执都忽略", () => {
  vi.useFakeTimers();
  try {
    const sent: ClientMessage[] = [];
    const store = createStore(sent);
    setStoreView(store, makeSnapshot(1));
    store.setState({ connection: "open" });
    localStorage.removeItem("m-pi:draft:s1");
    store.getState().withdrawQueued("user-c2");
    const request = sent.find((message) => message.type === "queue.withdraw")!;
    const response = {
      type: "commandResult" as const, sessionId: "s1", requestId: request.requestId,
      ok: true, data: { text: "撤回的文字", imageCount: 0 },
    };
    store.getState().handleMessage({ ...response, sessionId: "s2" });
    expect(localStorage.getItem("m-pi:draft:s1")).toBeNull();
    store.getState().handleMessage(response);
    store.getState().handleMessage({ ...response, ok: false, error: "重复回执" });
    expect(localStorage.getItem("m-pi:draft:s1")).toBe("撤回的文字");
    expect(store.getState().takeQueueFeedback("s1")).toHaveLength(1);
    expect(store.getState().commandResult).toBeNull();
    store.getState().promoteQueued("user-c3");
    const promote = sent.find((message) => message.type === "queue.promote")!;
    vi.advanceTimersByTime(QUEUE_REQUEST_TIMEOUT_MS);
    expect(store.getState().takeQueueFeedback("s1")).toEqual([{ notice: "等待排队操作回执超时，结果未知" }]);
    store.getState().handleMessage({ ...response, ok: false, requestId: promote.requestId });
    expect(store.getState().takeQueueFeedback("s1")).toEqual([]);
    expect(store.getState().commandResult).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});


it("派发时按执行顺序移动稳定 id，等待气泡始终在末尾", () => {
  const b: ChatEntry = { id: "b", type: "user", text: "B", queued: true };
  const c: ChatEntry = { id: "c", type: "user", text: "C", queued: true };
  const view = viewFromSnapshot({ ...makeSnapshot(), entries: [b, c] });
  expect(applyPatch(view, { type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision: 1, revision: 2,
    ops: [
      { op: "entry.upsert", entry: { id: "a-final", type: "assistant", text: "A 的回复" } },
      { op: "entry.upsert", entry: { ...c, queued: undefined, turnId: "turn-c" } },
      { op: "entry.upsert", entry: { id: "tool-c", type: "tool", text: "read", turnId: "turn-c" } },
    ],
  })).toBe("ok");
  expect(view.entries.map((entry) => entry.id)).toEqual(["a-final", "c", "tool-c", "b"]);
  expect(view.entriesById.get("tool-c")?.turnId).toBe(view.entriesById.get("c")?.turnId);
});


it("撤回提示超时后仍接收迟到的成功并仅回填一次", () => {
  vi.useFakeTimers();
  try {
    const sent: ClientMessage[] = [];
    const store = createStore(sent);
    setStoreView(store, makeSnapshot());
    store.setState({ connection: "open" });
    localStorage.removeItem("m-pi:draft:s1");
    store.getState().withdrawQueued("user-c2");
    const request = sent.find((message) => message.type === "queue.withdraw")!;
    vi.advanceTimersByTime(QUEUE_REQUEST_TIMEOUT_MS);
    expect(store.getState().takeQueueFeedback("s1")[0]).toMatchObject({ notice: expect.stringContaining("超时") });
    const response = { type: "commandResult" as const, sessionId: "s1", requestId: request.requestId,
      ok: true, data: { text: "迟到的草稿", imageCount: 0 } };
    store.getState().handleMessage(response);
    store.getState().handleMessage(response);
    expect(localStorage.getItem("m-pi:draft:s1")).toBe("迟到的草稿");
  } finally {
    vi.useRealTimers();
  }
});
