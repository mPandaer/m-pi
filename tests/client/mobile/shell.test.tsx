// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionRequest, SessionSnapshot } from "../../../src/shared/session.js";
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

const PATH = "/home/lwh/agent-work/m-pi/client/src/mobile/MobileShell.tsx";

const OTHER_SESSION: SessionSummary = {
  ...SESSION,
  id: "s2",
  sessionFile: "/p/a/s2.jsonl",
  title: "另一个任务",
  lastActivityAt: "2026-01-03T00:00:00.000Z",
  lastCompletedAt: "2026-01-03T00:00:00.000Z",
  lastReadAt: "2026-01-03T00:00:00.000Z",
};

/** 一条带绝对路径的助手消息：点它才会打开路径 sheet。 */
function viewWithPath(pendingExtensions: ExtensionRequest[] = []): SessionSnapshot {
  return {
    sessionId: SESSION.id,
    revision: 1,
    state: {
      status: "completed-read",
      title: SESSION.title,
      lastActivityAt: SESSION.lastActivityAt,
      lastCompletedAt: SESSION.lastCompletedAt,
      lastReadAt: SESSION.lastReadAt,
      error: null,
      needsAction: false,
    },
    entries: [{ id: "a1", type: "assistant", text: `改了 ${PATH} 这个文件`, assistantEnd: "final" }],
    pendingExtensions,
    commands: [],
  };
}

/** 一条带图片的用户消息：点缩略图才打开图片预览。 */
function viewWithImage(
  pendingExtensions: ExtensionRequest[] = [],
  sessionId = SESSION.id,
  title = SESSION.title,
): SessionSnapshot {
  return {
    sessionId,
    revision: 1,
    state: {
      status: "completed-read",
      title,
      lastActivityAt: SESSION.lastActivityAt,
      lastCompletedAt: SESSION.lastCompletedAt,
      lastReadAt: SESSION.lastReadAt,
      error: null,
      needsAction: false,
    },
    entries: [{
      id: "u-img",
      type: "user",
      text: "",
      imageRef: "ref-1",
      images: [{ mimeType: "image/png", bytes: 8 }],
    }],
    pendingExtensions,
    commands: [],
  };
}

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
    modelStates: new Map(),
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("手机壳跟随可视视口高度，并渲染标题与状态", () => {
  render(<MobileShell />);

  const shell = screen.getByTestId("mobile-shell");
  // jsdom 会把 var() 回退解析成像素值，所以按声明值断言壳高度。
  expect(shell.style.height).toBe("var(--mpi-app-height, 100dvh)");
  expect(shell.style.top).toBe("var(--mpi-app-top, 0px)");
  expect(shell).toHaveClass("fixed", "inset-0", "overflow-hidden", "mpi-workspace", "mpi-mobile-safe-area");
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

it("路径 sheet 占着顶层时点会话 ⋯ 不打开动作表", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: PATH }));
  expect(screen.getByRole("dialog", { name: "文件路径" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  // 同一时刻只有一个顶层浮层：路径 sheet 没被动作表顶掉，也没有两层同时存在。
  expect(screen.queryByRole("dialog", { name: SESSION.title })).toBeNull();
  expect(screen.getAllByRole("dialog")).toEqual([screen.getByRole("dialog", { name: "文件路径" })]);
});

it("路径 sheet 打开时扩展请求到达，路径关闭且只剩扩展 sheet", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: PATH }));
  expect(screen.getByRole("dialog", { name: "文件路径" })).toBeInTheDocument();

  act(() => {
    setVisibleView(viewWithPath([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  // 扩展请求优先：路径 sheet 收起，不会和扩展 sheet 各挂一份焦点与 Esc 监听。
  expect(screen.queryByRole("dialog", { name: "文件路径" })).toBeNull();
  expect(screen.getAllByRole("dialog")).toEqual([screen.getByRole("dialog", { name: "需要确认" })]);
});

it("Esc 只关闭路径 sheet，不连带关掉别的浮层", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: PATH }));
  expect(screen.getByRole("dialog", { name: "文件路径" })).toBeInTheDocument();

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();

  // 关掉路径后 ⋯ 照常工作：Esc 只消费了路径这一层，没有把动作表也一起关掉。
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  expect(screen.getByRole("dialog", { name: SESSION.title })).toBeInTheDocument();
});

it("图片预览占着顶层时点会话 ⋯ 不打开动作表，点遮罩关闭后焦点回到缩略图", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithImage());
  render(<MobileShell />);

  const thumbnail = screen.getByRole("button", { name: "图片 1" });
  fireEvent.click(thumbnail);
  const dialog = screen.getByRole("dialog", { name: "图片 1" });
  expect(within(dialog).getByRole("img")).toHaveAttribute("src", "/api/sessions/s1/images/ref-1/0");
  expect(screen.getByRole("button", { name: "关闭图片预览" })).toHaveFocus();

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  // 同一时刻只有一个顶层浮层：图片预览没被动作表顶掉，也没有两层同时存在。
  expect(screen.queryByRole("dialog", { name: SESSION.title })).toBeNull();
  expect(screen.getAllByRole("dialog")).toEqual([dialog]);

  fireEvent.click(dialog.parentElement!);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(thumbnail).toHaveFocus();
});

it("图片打开时扩展请求到达，图片关闭且 Esc 只落到扩展 sheet", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithImage());
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: "图片 1" }));
  expect(screen.getByRole("dialog", { name: "图片 1" })).toBeInTheDocument();

  act(() => {
    setVisibleView(viewWithImage([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  // 扩展优先：图片预览收起，不会和扩展 sheet 各挂一份焦点与 Esc 监听。
  expect(screen.queryByRole("dialog", { name: "图片 1" })).toBeNull();
  expect(screen.getAllByRole("dialog")).toEqual([screen.getByRole("dialog", { name: "需要确认" })]);

  // Esc 落在扩展 sheet 上（连接未就绪 → 显示未发送提示），图片没有趁机冒回来。
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("alert")).toHaveTextContent("未连接，回答未发送，请重试");
  expect(screen.queryByRole("dialog", { name: "图片 1" })).toBeNull();
});

it("切走会话后图片预览收起，顶层不留旧图", () => {
  useAppStore.setState({ sessions: [SESSION, OTHER_SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithImage());
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: "图片 1" }));
  expect(screen.getByRole("dialog", { name: "图片 1" })).toBeInTheDocument();

  act(() => {
    useAppStore.setState({ selectedSessionId: OTHER_SESSION.id });
    setVisibleView(viewWithImage([], OTHER_SESSION.id, OTHER_SESSION.title));
  });
  expect(screen.queryByRole("dialog", { name: "图片 1" })).toBeNull();

  // 顶层已清空：⋯ 照常打开新会话的动作表。
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  expect(screen.getByRole("dialog", { name: OTHER_SESSION.title })).toBeInTheDocument();
});


it("断线时说明禁用原因，仍可编辑草稿；恢复后重新启用排队与停止", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  const snapshot = viewWithPath();
  setVisibleView({ ...snapshot, state: { ...snapshot.state, status: "running" } });
  render(<MobileShell />);
  act(() => useSessionStore.setState({ connection: "reconnecting" }));

  expect(screen.getByText(/连接断开，正在重连/)).toBeInTheDocument();
  const input = screen.getByRole("textbox", { name: "输入消息" });
  fireEvent.change(input, { target: { value: "草稿" } });
  expect(input).toHaveValue("草稿");
  const queue = screen.getByRole("button", { name: "排队发送" });
  const stop = screen.getByRole("button", { name: "停止" });
  for (const button of [queue, stop]) {
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/发送、排队与停止暂不可用/);
  }
  act(() => {
    setVisibleView({ ...snapshot, state: { ...snapshot.state, status: "running" } });
    useSessionStore.setState({ connection: "open" });
  });
  expect(screen.queryByText(/连接断开，正在重连/)).toBeNull();
  expect(queue).toBeEnabled();
  expect(stop).toBeEnabled();

  act(() => {
    setVisibleView(snapshot);
    useSessionStore.setState({ connection: "reconnecting" });
  });
  const send = screen.getByRole("button", { name: "发送" });
  expect(send).toBeDisabled();
  expect(send).toHaveAccessibleDescription(/发送、排队与停止暂不可用/);
});

it("接管和协议版本不匹配给出刷新入口", () => {
  render(<MobileShell />);
  act(() => useSessionStore.setState({ connection: "taken-over" }));
  expect(screen.getByRole("alert")).toHaveTextContent("已在另一处打开");
  expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();

  act(() => useSessionStore.setState({ connection: "open", protocol: "mismatch" }));
  expect(screen.getByRole("alert")).toHaveTextContent("前后端协议版本不一致");
  expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
});

it("未读反映在页面标题，快照到达且页面可见一秒后标已读", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const unread = { ...SESSION, lastReadAt: null };
  const request = vi.fn(async (url: RequestInfo | URL) => {
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/sessions") return Response.json({ sessions: [unread] });
    if (url === "/api/sessions/s1/read") return Response.json({ session: SESSION });
    if (url === "/api/sessions/s1/model-state") return Response.json({ models: [], current: null });
    throw new Error(`Unexpected request: ${String(url)}`);
  });
  vi.stubGlobal("fetch", request);
  useAppStore.setState({ sessions: [unread], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  render(<MobileShell />);
  expect(document.title).toBe("(1) m-pi");
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(request.mock.calls.some(([url]) => url === "/api/sessions/s1/read")).toBe(false);
  visibility.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(document.title).toBe("(1) m-pi");
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(request.mock.calls.filter(([url]) => url === "/api/sessions/s1/read")).toHaveLength(1);
  expect(document.title).toBe("m-pi");
});

it("抽屉提供列表加载错误及重试入口，成功后清除错误", async () => {
  let attempts = 0;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (url === "/api/projects" && ++attempts === 1) throw new Error("列表暂不可用");
    return Response.json(url === "/api/projects" ? { projects: [] } : { sessions: [] });
  });
  render(<MobileShell />);
  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  const drawer = within(screen.getByTestId("mobile-drawer"));
  expect(await drawer.findByRole("alert")).toHaveTextContent("列表暂不可用");
  fireEvent.click(drawer.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(drawer.queryByRole("alert")).toBeNull());
  expect(attempts).toBe(2);
});

it("打开模型选择器替换命令面板，Esc 只关闭当前浮层", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  useSessionStore.setState({ modelStates: new Map([[SESSION.id, {
    models: [], current: { provider: "test", modelId: "m" }, thinkingLevels: [], currentThinkingLevel: null,
  }]]) });
  render(<MobileShell />);
  const input = screen.getByRole("textbox", { name: "输入消息" });
  fireEvent.change(input, { target: { value: "/" } });
  expect(screen.getByRole("listbox", { name: "命令面板" })).toBeInTheDocument();
  const chip = screen.getByTestId("composer-model");
  chip.focus();
  fireEvent.click(chip);
  expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
  expect(screen.queryByRole("listbox", { name: "命令面板" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("listbox", { name: "命令面板" })).toBeNull();
  expect(chip).toHaveFocus();
});

it("扩展请求挤掉命令面板，关闭后面板不会重新打开", () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: SESSION.id });
  setVisibleView(viewWithPath());
  render(<MobileShell />);
  const input = screen.getByRole("textbox", { name: "输入消息" });
  fireEvent.change(input, { target: { value: "/" } });
  expect(screen.getByRole("listbox", { name: "命令面板" })).toBeInTheDocument();
  act(() => setVisibleView(viewWithPath([{ requestId: "ext-1", kind: "confirm", message: "确认" }])));
  expect(screen.getByRole("dialog", { name: "需要确认" })).toBeInTheDocument();
  expect(screen.queryByRole("listbox", { name: "命令面板" })).toBeNull();
  act(() => setVisibleView(viewWithPath()));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("listbox", { name: "命令面板" })).toBeNull();
});

it.each([[390, false], [1280, true]])("登录页宽度 %i 时按外壳指定初始焦点", async (width, autofocus) => {
  setViewport(width);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
  useAuthStore.setState({ status: "anonymous" });
  render(<App />);
  const password = await screen.findByLabelText("口令");
  if (autofocus) expect(password).toHaveFocus();
  else expect(password).not.toHaveFocus();
});
