// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "../../src/shared/session.js";
import { isUnread, type SessionSummary } from "../../src/shared/types.js";
import { useNotifications } from "../../client/src/hooks/useNotifications.js";
import { useUnread } from "../../client/src/hooks/useUnread.js";
import { useAppStore } from "../../client/src/store/app.js";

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
    seq: 1,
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
    draft: [],
    pendingExtensions: [],
    commands: [],
  };
}

let visibility: DocumentVisibilityState = "visible";

function setVisibility(value: DocumentVisibilityState): void {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

function UnreadProbe({ selectedId, snapshot }: { selectedId: string | null; snapshot: SessionSnapshot | null }) {
  const sessions = useAppStore((state) => state.sessions);
  useUnread({ sessions, selectedId, snapshot });
  return null;
}

function NotificationProbe({
  selectedId,
  needsActionIds,
}: {
  selectedId: string | null;
  needsActionIds: ReadonlySet<string>;
}) {
  const sessions = useAppStore((state) => state.sessions);
  useNotifications({ sessions, selectedId, needsActionIds });
  return null;
}

class FakeNotification {
  static permission: NotificationPermission = "granted";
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

  render(<UnreadProbe selectedId="s1" snapshot={makeSnapshot()} />);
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

  render(<UnreadProbe selectedId="s1" snapshot={makeSnapshot()} />);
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
  render(<NotificationProbe selectedId={null} needsActionIds={new Set()} />);

  act(() => {
    useAppStore.setState({
      sessions: [
        makeSession({ id: "s1", title: "甲", lastCompletedAt: "2026-01-02T01:00:00.000Z" }),
        makeSession({ id: "s2", title: "乙", lastCompletedAt: "2026-01-02T01:00:01.000Z" }),
      ],
    });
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
  render(<NotificationProbe selectedId={null} needsActionIds={new Set()} />);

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

it("needsAction 在页面不可见时发“需要操作”通知", async () => {
  setSecureContext(true);
  vi.stubGlobal("Notification", FakeNotification);
  setVisibility("hidden");

  useAppStore.setState({ sessions: [makeSession({ id: "s1", title: "甲", running: true })] });
  const { rerender } = render(<NotificationProbe selectedId={null} needsActionIds={new Set()} />);

  rerender(<NotificationProbe selectedId={null} needsActionIds={new Set(["s1"])} />);

  expect(FakeNotification.instances).toHaveLength(1);
  expect(FakeNotification.instances[0]!.title).toBe("需要操作");
});
