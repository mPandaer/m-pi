import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "@shared/session.js";
import type { SessionSummary } from "@shared/types.js";
import type { ClientMessage } from "@shared/ws.js";
import { useAppStore } from "../../client/src/store/app.js";
import { createSessionStore, useSessionStore } from "../../client/src/store/session.js";
import type { SessionSocket } from "../../client/src/lib/socket.js";

function makeSnapshot(revision: number, title = "标题"): SessionSnapshot {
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

beforeEach(() => {
  useSessionStore.setState({
    snapshot: null,
    connection: "connecting",
    activeSessionId: null,
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
  useAppStore.setState({
    projects: [],
    sessions: [makeSummary()],
    selectedSessionId: null,
    selectedProjectPath: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("snapshot 消息替换本地快照", () => {
  const snapshot = makeSnapshot(3);

  useSessionStore.getState().handleMessage({ type: "snapshot", ...snapshot });

  expect(useSessionStore.getState().snapshot).toEqual(snapshot);
  expect(useSessionStore.getState().activeSessionId).toBe("s1");
});

it("event 中 revision 不大于当前快照的重复帧被忽略，更大的 revision 帧替换", () => {
  useSessionStore.getState().handleMessage({ type: "snapshot", ...makeSnapshot(5) });

  useSessionStore.getState().handleMessage({
    type: "event",
    sessionId: "s1",
    seq: 5,
    event: { type: "view", snapshot: makeSnapshot(5, "重复") },
  });
  expect(useSessionStore.getState().snapshot?.revision).toBe(5);
  expect(useSessionStore.getState().snapshot?.state.title).toBe("标题");

  useSessionStore.getState().handleMessage({
    type: "event",
    sessionId: "s1",
    seq: 4,
    event: { type: "view", snapshot: makeSnapshot(4, "更旧") },
  });
  expect(useSessionStore.getState().snapshot?.revision).toBe(5);

  useSessionStore.getState().handleMessage({
    type: "event",
    sessionId: "s1",
    seq: 6,
    event: { type: "view", snapshot: makeSnapshot(6, "更新") },
  });
  expect(useSessionStore.getState().snapshot?.revision).toBe(6);
  expect(useSessionStore.getState().snapshot?.state.title).toBe("更新");
});

it("sessionUpdate 更新对应 sessions 行的状态、标题与未读时间", () => {
  useSessionStore.getState().handleMessage({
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
    lastReadAt: null,
  });
});

it("sessionUpdate 将 running 状态映射为 running=true", () => {
  useSessionStore.getState().handleMessage({
    type: "sessionUpdate",
    sessionId: "s1",
    status: "running",
    needsAction: false,
    title: "运行中",
    lastActivityAt: "2026-01-03T00:00:00.000Z",
    lastCompletedAt: null,
    lastReadAt: null,
    error: "出错了",
  });

  const row = useAppStore.getState().sessions.find((session) => session.id === "s1");
  expect(row?.running).toBe(true);
  expect(row?.lastError).toBe("出错了");
});

it("sessionsChanged 触发 loadLists", () => {
  const loadLists = vi
    .spyOn(useAppStore.getState(), "loadLists")
    .mockResolvedValue(undefined);

  useSessionStore.getState().handleMessage({ type: "sessionsChanged" });

  expect(loadLists).toHaveBeenCalledTimes(1);
});

it("disconnect 关闭 socket、重置连接状态，下一次 connect 使用新 socket", () => {
  let connects = 0;
  let closes = 0;
  let unsubscribes = 0;
  let created = 0;
  const fake: SessionSocket = {
    connect: () => { connects += 1; },
    close: () => { closes += 1; },
    send: () => {},
    subscribe: () => {},
    unsubscribe: () => { unsubscribes += 1; },
  };
  const store = createSessionStore({
    createSocket: () => {
      created += 1;
      return fake;
    },
  });

  store.getState().connect();
  expect(connects).toBe(1);

  store.getState().disconnect();
  expect(closes).toBe(1);
  expect(unsubscribes).toBe(1);
  expect(store.getState()).toMatchObject({
    connection: "closed",
    snapshot: null,
    activeSessionId: null,
    error: null,
    pendingPromptUnknown: false,
  });
  expect(connects).toBe(1);

  store.getState().connect();
  expect(created).toBe(2);
  expect(connects).toBe(2);
});

it("切换到不同会话时立即清空旧快照，避免旧内容显示在新会话下", () => {
  const fake: SessionSocket = {
    connect: () => {},
    close: () => {},
    send: () => {},
    subscribe: () => {},
    unsubscribe: () => {},
  };
  const store = createSessionStore({ createSocket: () => fake });

  store.getState().handleMessage({ type: "snapshot", ...makeSnapshot(5) });
  expect(store.getState().snapshot?.sessionId).toBe("s1");

  store.getState().subscribe("s2");

  expect(store.getState().activeSessionId).toBe("s2");
  expect(store.getState().snapshot).toBeNull();
});

it("运行中的快照不发送 prompt，空闲时发送", () => {
  const sent: ClientMessage[] = [];
  const fake: SessionSocket = {
    connect: () => {},
    close: () => {},
    send: (message) => {
      sent.push(message);
    },
    subscribe: () => {},
    unsubscribe: () => {},
  };
  const store = createSessionStore({ createSocket: () => fake });
  store.setState({ connection: "open" });

  store.getState().handleMessage({ type: "snapshot", ...makeSnapshot(1) });
  expect(store.getState().sendMessage("运行中")).toBe(false);
  expect(sent).toEqual([]);

  const idle = makeSnapshot(2);
  idle.state = { ...idle.state, status: "completed-read" };
  store.getState().handleMessage({ type: "snapshot", ...idle });
  expect(store.getState().sendMessage("空闲")).toBe(true);
  expect(sent).toEqual([{ type: "prompt", sessionId: "s1", text: "空闲" }]);
});

it("连接未打开时 sendMessage 返回 false 且不发送", () => {
  const sent: ClientMessage[] = [];
  const fake: SessionSocket = {
    connect: () => {},
    close: () => {},
    send: (message) => {
      sent.push(message);
    },
    subscribe: () => {},
    unsubscribe: () => {},
  };
  const store = createSessionStore({ createSocket: () => fake });

  const idle = makeSnapshot(1);
  idle.state = { ...idle.state, status: "completed-read" };
  store.getState().handleMessage({ type: "snapshot", ...idle });

  // createSocket 的假实现不会回调 onStatus，connection 保持 connecting。
  expect(store.getState().sendMessage("还没连上")).toBe(false);
  expect(sent).toEqual([]);
});

it("commandResult 按 requestId 关联命令，消费后清空待处理项", () => {
  const sent: ClientMessage[] = [];
  const fake: SessionSocket = {
    connect: () => {},
    close: () => {},
    send: (message) => {
      sent.push(message);
    },
    subscribe: () => {},
    unsubscribe: () => {},
  };
  const store = createSessionStore({ createSocket: () => fake });

  store.getState().handleMessage({ type: "snapshot", ...makeSnapshot(1) });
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

  // 同一个 requestId 不会跨请求复用：第二次到达时已找不到命令名。
  store.getState().handleMessage({
    type: "commandResult",
    sessionId: "s1",
    requestId: request.requestId,
    ok: false,
    error: "过期结果",
  });
  expect(store.getState().commandResult).toMatchObject({
    name: null,
    ok: false,
    error: "过期结果",
  });
});
