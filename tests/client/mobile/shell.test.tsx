// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../../src/shared/types.js";
import { App } from "../../../client/src/App.js";
import { MobileShell } from "../../../client/src/mobile/MobileShell.js";
import { SessionScreen } from "../../../client/src/mobile/SessionScreen.js";
import { useAppStore } from "../../../client/src/core/store/app.js";
import { useAuthStore } from "../../../client/src/core/store/auth.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { setVisibleView } from "../view.js";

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

/** App 在 1024 宽时会挂载桌面壳，这里只需要一个不会真连网的 WebSocket。 */
class SilentWebSocket {
  static readonly OPEN = 1;
  readonly readyState = 1;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {}
  close(): void {}
}

const originalInnerWidth = window.innerWidth;

function setViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    projects: [],
    sessions: [],
    optimisticIds: [],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    commandResult: null,
  });
  useAuthStore.setState({ status: "authenticated" });
  vi.stubGlobal("WebSocket", SilentWebSocket);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (input === "/api/me") return Response.json({ authenticated: true });
    if (input === "/api/projects") return Response.json({ projects: [] });
    if (input === "/api/sessions") return Response.json({ sessions: [] });
    throw new Error(`Unexpected request: ${String(input)}`);
  });
});

afterEach(() => {
  // 选壳只看 innerWidth，不还原会让后续用例按上一个用例的宽度跑。
  setViewport(originalInnerWidth);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("手机壳跟随可视视口高度，并渲染标题与状态", () => {
  render(<MobileShell />);

  const shell = screen.getByTestId("mobile-shell");
  // jsdom 会把 var() 回退解析成像素值，所以按声明值断言壳高度。
  expect(shell.style.height).toBe("var(--mpi-app-height, 100dvh)");
  expect(shell.style.top).toBe("var(--mpi-app-top, 0px)");
  expect(shell.style.paddingBottom).toBe("env(safe-area-inset-bottom, 0px)");
  expect(shell).toHaveClass("fixed", "inset-0", "overflow-hidden", "mpi-workspace");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("m-pi");
  expect(screen.getByRole("button", { name: "打开项目列表" })).toHaveClass("h-11", "w-11");
  expect(screen.getByRole("button", { name: "会话操作" })).toHaveClass("h-11", "w-11");
});

it("顶栏按会话状态显示运行中与出错", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  render(<MobileShell />);
  // 选中的会话只在列表里、还没有权威视图时，用列表里的运行状态。
  expect(screen.queryByText("运行中")).toBeNull();

  act(() => useAppStore.setState({ sessions: [{ ...SESSION, running: true }] }));
  expect(screen.getByText("运行中")).toBeInTheDocument();

  act(() => useAppStore.setState({ sessions: [{ ...SESSION, lastError: "进程异常退出" }] }));
  expect(screen.getByText("出错")).toBeInTheDocument();
});

it("有权威视图时顶栏用视图里的状态与错误", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  setVisibleView({
    sessionId: "s1",
    revision: 1,
    state: {
      status: "running",
      title: "任务",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: "2026-01-02T00:00:00.000Z",
      lastReadAt: "2026-01-02T00:00:00.000Z",
      error: "工具调用失败",
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
  });
  render(<MobileShell />);

  expect(screen.getByText("运行中")).toBeInTheDocument();
  expect(screen.getByText("出错")).toBeInTheDocument();
});

it("顶栏按钮调用抽屉与会话动作回调", () => {
  const onOpenDrawer = vi.fn();
  const onSessionActions = vi.fn();
  render(
    <SessionScreen
      title="任务"
      status="completed-read"
      onOpenDrawer={onOpenDrawer}
      onSessionActions={onSessionActions}
    />,
  );

  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("任务");
  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  expect(onOpenDrawer).toHaveBeenCalledOnce();
  expect(onSessionActions).toHaveBeenCalledOnce();
});

it("顶栏在最新一轮已停止时显示已停止", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  setVisibleView({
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
    entries: [{ id: "turn-1", type: "turn", text: "", turnState: "stopped" }],
    pendingExtensions: [],
    commands: [],
  });
  render(<MobileShell />);

  // 顶栏状态与对话流末尾的中断行都会写“已停止”，这里只断言顶栏。
  const header = screen.getByRole("heading", { level: 1 }).closest("header")!;
  expect(within(header).getByText("已停止")).toBeInTheDocument();
});

it("按窗口宽度选壳：390 用手机壳，1024 用桌面壳", () => {
  setViewport(390);
  const mobile = render(<App />);
  expect(screen.getByTestId("mobile-shell")).toBeInTheDocument();
  mobile.unmount();

  setViewport(1024);
  render(<App />);
  expect(screen.queryByTestId("mobile-shell")).toBeNull();
  // 桌面壳专有 landmark：只断言“不是手机壳”证明不了选到了桌面布局。
  expect(screen.getByTestId("sidebar")).toBeInTheDocument();
});
