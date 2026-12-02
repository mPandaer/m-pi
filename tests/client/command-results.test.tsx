// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "../../src/shared/session.js";
import type { Project, SessionSummary } from "../../src/shared/types.js";
import { AppShell } from "../../client/src/components/AppShell.js";
import { useAppStore } from "../../client/src/store/app.js";
import { useSessionStore } from "../../client/src/store/session.js";
import { setVisibleView } from "./view.js";

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly sent: string[] = [];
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

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

const PROJECT: Project = {
  path: "/p/a",
  name: "a",
  trustProject: false,
  addedAt: "2026-01-01T00:00:00.000Z",
};

const SESSION: SessionSummary = {
  id: "s1",
  sessionFile: "/p/a/s1.jsonl",
  projectPath: "/p/a",
  title: "任务",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: "2026-01-02T00:00:00.000Z",
  lastCompletedAt: "2026-01-02T00:00:00.000Z",
  lastReadAt: "2026-01-02T00:00:00.000Z",
  running: false,
  lastError: null,
  titleSyncPending: false,
};

function makeSnapshot(): SessionSnapshot {
  return {
    sessionId: "s1",
    revision: 1,
    state: {
      status: "completed-read",
      title: "任务",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: "2026-01-02T00:00:00.000Z",
      lastReadAt: "2026-01-02T00:00:00.000Z",
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
  };
}

let loadLists: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  useSessionStore.getState().disconnect();
  useAppStore.setState({
    projects: [PROJECT],
    sessions: [SESSION],
    selectedSessionId: "s1",
    selectedProjectPath: "/p/a",
    needsAction: {},
  });
  setVisibleView(makeSnapshot());
  useSessionStore.setState({
    connection: "open",
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
  loadLists = vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
});

afterEach(() => {
  useSessionStore.getState().disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
});

function renderShell(): FakeWebSocket {
  render(<AppShell />);
  const socket = FakeWebSocket.instances[0]!;
  act(() => {
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
  });
  return socket;
}

/** 通过 store 发送命令，再把对应 requestId 的结果送回，覆盖 pending map 路径。 */
function deliverResult(
  socket: FakeWebSocket,
  name: string,
  result: { ok: boolean; data?: unknown; error?: string },
): void {
  act(() => {
    useSessionStore.getState().runCommand(name, "");
  });
  const frames = socket.sent.map(
    (raw) => JSON.parse(raw) as { type: string; requestId?: string },
  );
  const request = frames.filter((frame) => frame.type === "runCommand").at(-1);
  if (request?.requestId === undefined) throw new Error("未发送 runCommand");

  act(() => {
    socket.onmessage?.({
      data: JSON.stringify({
        type: "commandResult",
        sessionId: "s1",
        requestId: request.requestId,
        ...result,
      }),
    });
  });
}

it("/export 打开 commandResult 返回的下载链接", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const socket = renderShell();

  deliverResult(socket, "/export", {
    ok: true,
    data: { url: "/api/sessions/s1/export?format=html" },
  });

  await waitFor(() => {
    expect(open).toHaveBeenCalledWith(
      "/api/sessions/s1/export?format=html",
      "_blank",
      "noopener,noreferrer",
    );
  });
});

it("/copy 把最近回复写入剪贴板并提示成功", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const socket = renderShell();

  deliverResult(socket, "/copy", { ok: true, data: { text: "最近的回复" } });

  expect(await screen.findByText("已复制最近回复")).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith("最近的回复");
});

it("/new 刷新列表并选中新会话", async () => {
  const newSession: SessionSummary = { ...SESSION, id: "s-new", title: "新会话", sessionFile: null };
  // 空会话尚未落库，loadLists 不会返回它；/new 必须根据命令结果乐观加入列表。
  const socket = renderShell();

  deliverResult(socket, "/new", { ok: true, data: { session: newSession } });

  await waitFor(() => {
    expect(useAppStore.getState().selectedSessionId).toBe("s-new");
  });
  expect(loadLists).toHaveBeenCalledTimes(2);
  expect(await screen.findByRole("heading", { name: "新会话" })).toBeInTheDocument();
});

it("/help 显示可用命令列表", async () => {
  const socket = renderShell();

  deliverResult(socket, "/help", {
    ok: true,
    data: { commands: [{ name: "/new" }, { name: "/help" }] },
  });

  expect(await screen.findByText("可用命令：/new /help")).toBeInTheDocument();
});

it("ok:false 显示错误提示并清空结果", async () => {
  const socket = renderShell();

  deliverResult(socket, "/compact", { ok: false, error: "压缩失败" });

  expect(await screen.findByText("压缩失败")).toBeInTheDocument();
  await waitFor(() => expect(useSessionStore.getState().commandResult).toBeNull());
});
