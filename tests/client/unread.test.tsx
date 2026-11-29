// @vitest-environment jsdom
import { useMemo } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "../../src/shared/session.js";
import { isUnread, type SessionSummary } from "../../src/shared/types.js";
import type { ServerMessage } from "../../src/shared/ws.js";
import { AppShell } from "../../client/src/components/AppShell.js";
import { Sidebar } from "../../client/src/components/Sidebar.js";
import { useNotifications } from "../../client/src/hooks/useNotifications.js";
import { useUnread } from "../../client/src/hooks/useUnread.js";
import { useAppStore } from "../../client/src/store/app.js";
import { useSessionStore, viewFromSnapshot, type SessionView } from "../../client/src/store/session.js";
import { setVisibleView } from "./view.js";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    sessionFile: "/tmp/s.jsonl",
    projectPath: "/p/a",
    title: "会话",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-02T00:00:00.000Z",
    lastCompletedAt: null,
    lastReadAt: null,
    running: false,
    lastError: null,
    titleSyncPending: false,
    ...overrides,
  };
}

function makeSnapshot(): SessionSnapshot {
  return {
    sessionId: "s1",
    revision: 1,
    state: {
      status: "completed-unread",
      title: "会话",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: "2026-01-02T00:00:00.000Z",
      lastReadAt: null,
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
  };
}

const PROJECT = {
  path: "/p/a",
  name: "a",
  trustProject: false,
  addedAt: "2026-01-01T00:00:00.000Z",
};

let visibility: DocumentVisibilityState = "visible";

function setVisibility(value: DocumentVisibilityState): void {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

function UnreadProbe({ selectedId, view }: { selectedId: string | null; view: SessionView | null }) {
  const sessions = useAppStore((state) => state.sessions);
  useUnread({ sessions, selectedId, view });
  return null;
}

function needsActionIdsFromStore(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [id, value] of Object.entries(useAppStore.getState().needsAction)) {
    if (value) ids.add(id);
  }
  return ids;
}

function NotificationProbe({ selectedId }: { selectedId: string | null }) {
  const sessions = useAppStore((state) => state.sessions);
  const needsAction = useAppStore((state) => state.needsAction);
  const needsActionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, value] of Object.entries(needsAction)) {
      if (value) ids.add(id);
    }
    return ids;
  }, [needsAction]);
  useNotifications({ sessions, selectedId, needsActionIds });
  return null;
}

function sessionUpdate(
  sessionId: string,
  overrides: Omit<Extract<ServerMessage, { type: "sessionUpdate" }>, "type" | "sessionId">,
): Extract<ServerMessage, { type: "sessionUpdate" }> {
  return { type: "sessionUpdate", sessionId, ...overrides };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "";
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

class FakeNotification {  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");
  static instances: FakeNotification[] = [];

  readonly title: string;
  readonly options: NotificationOptions | undefined;

  constructor(title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
}

function setSecureContext(value: boolean): void {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value });
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  useAppStore.setState({
    projects: [],
    sessions: [],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
  FakeNotification.permission = "granted";
  FakeNotification.requestPermission.mockClear();
  FakeNotification.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("页面隐藏时 completed-unread 保持未读，标题为 (1) m-pi", async () => {
  const unread = makeSession({
    id: "s1",
    lastCompletedAt: "2026-01-02T00:00:00.000Z",
  });
  useAppStore.setState({ sessions: [unread] });
  setVisibility("hidden");
  const fetchMock = vi.spyOn(globalThis, "fetch");

  render(<UnreadProbe selectedId="s1" view={viewFromSnapshot(makeSnapshot())} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });

  expect(document.title).toBe("(1) m-pi");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(isUnread(useAppStore.getState().sessions[0]!)).toBe(true);
});

it("页面可见且选中该会话，1 秒后 markRead 并清除未读", async () => {
  const unread = makeSession({
    id: "s1",
    lastCompletedAt: "2026-01-02T00:00:00.000Z",
  });
  useAppStore.setState({ sessions: [unread] });
  setVisibility("visible");

  const readAt = "2026-01-03T00:00:00.000Z";
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ session: { ...unread, lastReadAt: readAt } }),
  } as Response);

  render(<UnreadProbe selectedId="s1" view={viewFromSnapshot(makeSnapshot())} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(999);
  });
  expect(fetchMock).not.toHaveBeenCalled();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/sessions/s1/read",
    expect.objectContaining({ method: "POST", credentials: "same-origin" }),
  );
  expect(isUnread(useAppStore.getState().sessions[0]!)).toBe(false);
  expect(document.title).toBe("m-pi");
});

it("标记已读后头部状态从已完成未读变为已完成已读", async () => {
  const unread = makeSession({
    id: "s1",
    lastCompletedAt: "2026-01-02T00:00:00.000Z",
  });
  useAppStore.setState({
    projects: [PROJECT],
    sessions: [unread],
    selectedSessionId: "s1",
    selectedProjectPath: "/p/a",
  });
  setVisibleView(makeSnapshot());
  useSessionStore.setState({
    connection: "open",
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
  vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  setVisibility("visible");

  const readAt = "2026-01-03T00:00:00.000Z";
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ session: { ...unread, lastReadAt: readAt } }),
  } as Response);

  render(<AppShell />);
  expect(screen.getByText("已完成未读")).toBeInTheDocument();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(screen.getByText("已完成已读")).toBeInTheDocument();
  expect(useSessionStore.getState().views.get("s1")?.state.status).toBe("completed-read");
});

it("其它会话的 sessionUpdate 不会重置选中会话的 1 秒已读计时", async () => {  const unread = makeSession({
    id: "s1",
    lastCompletedAt: "2026-01-02T00:00:00.000Z",
  });
  useAppStore.setState({
    sessions: [unread, makeSession({ id: "s2", title: "乙", running: true })],
  });
  setVisibility("visible");

  const readAt = "2026-01-03T00:00:00.000Z";
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ session: { ...unread, lastReadAt: readAt } }),
  } as Response);

  render(<UnreadProbe selectedId="s1" view={viewFromSnapshot(makeSnapshot())} />);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
  act(() => {
    useSessionStore.getState().handleMessage(sessionUpdate("s2", {
      status: "running",
      needsAction: false,
      title: "乙 1",
      lastActivityAt: "2026-01-02T01:00:00.000Z",
      lastCompletedAt: null,
      lastReadAt: null,
      error: null,
    }));
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  act(() => {
    useSessionStore.getState().handleMessage(sessionUpdate("s2", {
      status: "running",
      needsAction: false,
      title: "乙 2",
      lastActivityAt: "2026-01-02T01:00:01.000Z",
      lastCompletedAt: null,
      lastReadAt: null,
      error: null,
    }));
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(299);
  });
  expect(fetchMock).not.toHaveBeenCalled();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const selected = useAppStore.getState().sessions.find((session) => session.id === "s1")!;
  expect(isUnread(selected)).toBe(false);
});

it("5 秒内两个会话完成只发一条合并通知", async () => {
  setSecureContext(true);
  vi.stubGlobal("Notification", FakeNotification);
  setVisibility("hidden");

  useAppStore.setState({
    sessions: [
      makeSession({ id: "s1", title: "甲", running: true }),
      makeSession({ id: "s2", title: "乙", running: true }),
    ],
  });
  render(<NotificationProbe selectedId={null} />);

  act(() => {
    // Hub 对未订阅会话也只推 sessionUpdate；这里按真实帧路径驱动合并通知。
    useSessionStore.getState().handleMessage(sessionUpdate("s1", {
      status: "completed-unread",
      needsAction: false,
      title: "甲",
      lastActivityAt: "2026-01-02T01:00:00.000Z",
      lastCompletedAt: "2026-01-02T01:00:00.000Z",
      lastReadAt: null,
      error: null,
    }));
    useSessionStore.getState().handleMessage(sessionUpdate("s2", {
      status: "completed-unread",
      needsAction: false,
      title: "乙",
      lastActivityAt: "2026-01-02T01:00:01.000Z",
      lastCompletedAt: "2026-01-02T01:00:01.000Z",
      lastReadAt: null,
      error: null,
    }));
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(4999);
  });
  expect(FakeNotification.instances).toHaveLength(0);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(FakeNotification.instances).toHaveLength(1);
  expect(FakeNotification.instances[0]!.title).toBe("2 个会话已完成");
});

it("非安全上下文不申请权限，也不报错", async () => {
  setSecureContext(false);
  FakeNotification.permission = "default";
  vi.stubGlobal("Notification", FakeNotification);
  setVisibility("hidden");

  useAppStore.setState({ sessions: [makeSession({ id: "s1", running: true })] });
  render(<NotificationProbe selectedId={null} />);

  act(() => {
    useAppStore.setState({
      sessions: [makeSession({ id: "s1", lastCompletedAt: "2026-01-02T01:00:00.000Z" })],
    });
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });

  expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  expect(FakeNotification.instances).toHaveLength(0);
});

it("查看别的会话时，B 的 sessionUpdate 触发“需要操作”通知和左栏标记", () => {
  setSecureContext(true);
  vi.stubGlobal("Notification", FakeNotification);
  setVisibility("visible");

  useAppStore.setState({
    projects: [PROJECT],
    sessions: [
      makeSession({ id: "s1", title: "甲", running: true }),
      makeSession({ id: "s2", title: "乙", running: true }),
    ],
    selectedSessionId: "s1",
  });
  render(<NotificationProbe selectedId="s1" />);

  act(() => {
    useSessionStore.getState().handleMessage(sessionUpdate("s2", {
      status: "running",
      needsAction: true,
      title: "乙",
      lastActivityAt: "2026-01-02T01:00:00.000Z",
      lastCompletedAt: null,
      lastReadAt: null,
      error: null,
    }));
  });

  expect(useAppStore.getState().needsAction.s2).toBe(true);
  expect(FakeNotification.instances).toHaveLength(1);
  expect(FakeNotification.instances[0]!.title).toBe("需要操作");

  render(
    <Sidebar
      projects={[PROJECT]}
      sessions={useAppStore.getState().sessions}
      selectedId="s1"
      collapsed={new Set()}
      needsActionIds={needsActionIdsFromStore()}
      onSelect={() => {}}
      onToggleProject={() => {}}
      onAddProject={() => {}}
      onNewSession={() => {}}
    />,
  );
  expect(screen.getByText("需要操作")).toBeInTheDocument();
});
