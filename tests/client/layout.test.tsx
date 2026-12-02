// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "../../src/shared/session.js";
import type { Project, SessionSummary } from "../../src/shared/types.js";
import { AppShell } from "../../client/src/components/AppShell.js";
import { COLLAPSED_PROJECTS_KEY } from "../../client/src/hooks/useCollapsedProjects.js";
import { SIDEBAR_WIDTH_KEY } from "../../client/src/hooks/useSidebarWidth.js";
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

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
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

function makeSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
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
    ...overrides,
  };
}

function setViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

let loadLists: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  setViewport(1024);
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  useSessionStore.getState().disconnect();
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
    pendingPromptUnknown: false,
    commandResult: null,
  });
  loadLists = vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
});

afterEach(() => {
  useSessionStore.getState().disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("拖动分隔条调整宽度、clamp 并持久化，重新挂载后恢复", async () => {
  const first = render(<AppShell />);
  await waitFor(() => expect(screen.queryByText("正在加载项目与会话…")).toBeNull());

  const handle = screen.getByRole("separator", { name: "调整侧栏宽度" });
  const sidebar = screen.getByTestId("sidebar");

  fireEvent.pointerDown(handle, { clientX: 280 });
  fireEvent.pointerMove(window, { clientX: 360 });
  fireEvent.pointerUp(window);

  expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("360");
  expect(sidebar).toHaveStyle({ width: "360px" });

  fireEvent.pointerDown(handle, { clientX: 360 });
  fireEvent.pointerMove(window, { clientX: 2000 });
  fireEvent.pointerUp(window);

  expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("420");
  expect(sidebar).toHaveStyle({ width: "420px" });

  first.unmount();
  render(<AppShell />);
  expect(screen.getByTestId("sidebar")).toHaveStyle({ width: "420px" });
});

it("折叠项目组后刷新仍保持折叠", async () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION] });
  const first = render(<AppShell />);

  expect(await screen.findByText("任务")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "a" }));
  expect(screen.queryByText("任务")).toBeNull();
  expect(JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? "[]")).toEqual(["/p/a"]);

  first.unmount();
  render(<AppShell />);
  expect(screen.queryByText("任务")).toBeNull();
  expect(screen.getByRole("button", { name: "a" })).toHaveAttribute("aria-expanded", "false");
});

it("窄屏默认收起侧栏，可打开覆盖层，聊天仍可用", async () => {
  setViewport(375);
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: "s1" });
  setVisibleView(makeSnapshot());
  useSessionStore.setState({ connection: "open" });

  render(<AppShell />);

  const sidebar = screen.getByTestId("sidebar");
  expect(sidebar).toHaveAttribute("aria-hidden", "true");
  expect(screen.getByRole("textbox", { name: "输入消息" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  expect(sidebar).toHaveAttribute("aria-hidden", "false");

  // 从抽屉里选择会话后自动收起。
  fireEvent.click(within(sidebar).getByRole("button", { name: /任务/ }));
  expect(sidebar).toHaveAttribute("aria-hidden", "true");
});

it("标签页被接管时不再播报子代理，仍保留对话", async () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: "s1" });
  const snapshot = makeSnapshot({ entries: [{ id: "msg", type: "user", text: "已缓存的对话" }] });
  snapshot.state.subagents = [{ id: "a1", agent: "explorer" }];
  setVisibleView(snapshot);
  render(<AppShell />);
  const socket = FakeWebSocket.instances[0]!;
  act(() => {
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", protocolVersion: 2, ...snapshot }) });
  });
  const announcement = () => screen.queryByRole("status", { name: "1 个子代理运行中：explorer" });
  await waitFor(() => expect(announcement()).toBeInTheDocument());

  act(() => socket.onmessage?.({ data: JSON.stringify({ type: "error", code: "taken-over", message: "已在另一处打开" }) }));
  expect(announcement()).not.toBeInTheDocument();
  expect(screen.getByText("已缓存的对话")).toBeInTheDocument();
  expect(useSessionStore.getState().views.get("s1")?.state.subagents).toEqual(snapshot.state.subagents);
});

it("窄屏从抽屉选中首个会话后把焦点还给会话头的抽屉按钮", async () => {
  setViewport(375);
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION] });
  render(<AppShell />);

  expect(await screen.findByText("添加项目或新建会话")).toBeInTheDocument();
  const sidebar = screen.getByTestId("sidebar");
  const emptyStateOpener = screen.getByRole("button", { name: "打开项目列表" });
  fireEvent.click(emptyStateOpener);
  expect(sidebar).toHaveAttribute("aria-hidden", "false");

  fireEvent.click(within(sidebar).getByRole("button", { name: /任务/ }));

  expect(sidebar).toHaveAttribute("aria-hidden", "true");
  expect(emptyStateOpener).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "任务" })).toBeInTheDocument();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "打开项目列表" }));
});

it("没有选中会话时显示“添加项目或新建会话”空态并可打开添加项目", async () => {
  render(<AppShell />);

  expect(await screen.findByText("添加项目或新建会话")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "添加项目" }));
  expect(screen.getByLabelText("项目路径")).toBeInTheDocument();
});

it("列表加载失败时显示错误与重试", async () => {
  loadLists.mockRejectedValueOnce(new Error("列表加载失败"));
  render(<AppShell />);

  expect(await screen.findByText("列表加载失败")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(loadLists).toHaveBeenCalledTimes(2));
});

it("输入区挂 dock 类，对话区带滚动承接样式钩子", async () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: "s1" });
  setVisibleView(makeSnapshot());
  useSessionStore.setState({ connection: "open" });

  const { container } = render(<AppShell />);

  await waitFor(() => expect(screen.queryByText("正在加载会话…")).toBeNull());
  expect(container.querySelector(".mpi-composer-dock")).not.toBeNull();
  expect(container.querySelector(".mpi-chat-feed")).not.toBeNull();
});

it.each([
  { target: "会话", rowName: /任务/, menuName: "从列表移除", path: "/api/sessions/s1" },
  { target: "项目", rowName: "a", menuName: "移除项目", path: "/api/projects/%2Fp%2Fa" },
])("删除后刷新失败（$target），草稿仍被移除且只显示列表重试提示", async ({ target, rowName, menuName, path }) => {
  useAppStore.setState({ projects: [PROJECT] });
  useAppStore.getState().addSession({ ...SESSION, sessionFile: null });
  useAppStore.getState().selectSession(SESSION.id);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const response = target === "项目"
    ? new Response(null, { status: 204 })
    : Response.json({ error: { code: "not-found", message: "会话不存在" } }, { status: 404 });
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") return response;
    if (url === "/api/projects") return Response.json({ projects: [] });
    return Response.json({ error: { code: "internal", message: "列表刷新失败" } }, { status: 500 });
  });
  vi.stubGlobal("fetch", fetch);
  render(<AppShell />);
  await screen.findByRole("heading", { name: SESSION.title });
  loadLists.mockImplementationOnce(useAppStore.getInitialState().loadLists);

  const sidebar = screen.getByTestId("sidebar");
  fireEvent.contextMenu(within(sidebar).getByRole("button", { name: rowName }));
  fireEvent.click(screen.getByRole("menuitem", { name: menuName }));
  expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: "DELETE" }));

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("列表刷新失败");
  expect(fetch).toHaveBeenCalledWith("/api/sessions", expect.objectContaining({ method: "GET" }));
  expect(within(alert).getByRole("button", { name: "重试" })).toBeInTheDocument();
  expect(useAppStore.getState().optimisticIds).toEqual([]);
  expect(within(sidebar).queryByRole("button", { name: /任务/ })).not.toBeInTheDocument();
  expect(useAppStore.getState().selectedSessionId).toBeNull();
  expect(localStorage.getItem("m-pi.selectedSessionId")).toBeNull();
});

it.each([201, 500])("新建会话 POST 等待时不能向旧会话发送消息（返回 %i）", async (status) => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: SESSION.id });
  const created = { ...SESSION, id: "s-new", title: "新会话", sessionFile: null };
  let finishPost!: (response: Response) => void;
  const post = new Promise<Response>((resolve) => { finishPost = resolve; });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) =>
    url === "/api/sessions" && init?.method === "POST" ? post : Response.json({ models: [] }),
  );
  render(<AppShell />);
  const socket = FakeWebSocket.instances[0]!;
  act(() => {
    socket.emitOpen();
    setVisibleView(makeSnapshot());
  });

  const input = screen.getByRole("textbox", { name: "输入消息" });
  const send = screen.getByRole("button", { name: "发送" });
  fireEvent.change(input, { target: { value: "旧会话的草稿" } });
  expect(send).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "在 a 中新建会话" }));
  expect(fetch).toHaveBeenCalledWith("/api/sessions", expect.objectContaining({ method: "POST" }));
  try {
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(send);
    expect(socket.sent.map((message) => JSON.parse(message))).not.toContainEqual(
      expect.objectContaining({ type: "prompt", sessionId: SESSION.id }),
    );
    expect(send).toBeDisabled();
    expect(input).toHaveValue("旧会话的草稿");
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION.id);
  } finally {
    await act(async () => finishPost(status === 201
      ? Response.json({ session: created }, { status })
      : Response.json({ error: { message: "创建失败" } }, { status })));
  }
  if (status === 201) {
    expect(useAppStore.getState().selectedSessionId).toBe(created.id);
    expect(localStorage.getItem(`m-pi:draft:${SESSION.id}`)).toBe("旧会话的草稿");
  } else {
    expect(screen.getByText("创建失败")).toBeInTheDocument();
    expect(send).toBeEnabled();
    expect(input).toHaveValue("旧会话的草稿");
  }
});

it("新建会话 POST 超时才解除重连后仍保留的发送限制", async () => {
  vi.useFakeTimers();
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: SESSION.id });
  let signal: AbortSignal | null | undefined;
  let rejectPost!: (error: unknown) => void;
  const post = new Promise<Response>((_, reject) => { rejectPost = reject; });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url !== "/api/sessions" || init?.method !== "POST") return Response.json({ models: [] });
    signal = init.signal;
    signal?.addEventListener("abort", () => rejectPost(signal?.reason), { once: true });
    return post;
  });
  try {
    render(<AppShell />);
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.emitOpen();
      setVisibleView(makeSnapshot());
    });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    const send = screen.getByRole("button", { name: "发送" });
    fireEvent.change(input, { target: { value: "旧会话的草稿" } });
    expect(send).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "在 a 中新建会话" }));
    expect(send).toBeDisabled();

    act(() => socket.onclose?.());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const reconnected = FakeWebSocket.instances[1]!;
    act(() => {
      reconnected.emitOpen();
      reconnected.onmessage?.({ data: JSON.stringify({ type: "subscribed", sessionId: SESSION.id, revision: 1 }) });
    });
    expect(useSessionStore.getState().views.get(SESSION.id)?.status).toBe("synced");
    expect(useAppStore.getState().creatingSession).toBe(true);
    expect(send).toBeDisabled();

    await act(async () => { await vi.advanceTimersByTimeAsync(19_500); });
    expect(useAppStore.getState().creatingSession).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("新建会话超时");
    expect(input).toHaveValue("旧会话的草稿");
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(reconnected.sent.map((message) => JSON.parse(message))).toContainEqual(
      expect.objectContaining({ type: "prompt", sessionId: SESSION.id, text: "旧会话的草稿" }),
    );
  } finally {
    await act(async () => rejectPost(new Error("测试结束")));
    vi.useRealTimers();
  }
});

it.each(["header", "sidebar"])("%s 关闭进程等待结果期间保留乐观行和选择", async (source) => {
  useAppStore.setState({ projects: [PROJECT] });
  useAppStore.getState().addSession({ ...SESSION, sessionFile: null });
  useAppStore.getState().selectSession(SESSION.id);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<AppShell />);
  const socket = FakeWebSocket.instances[0]!;
  await screen.findByRole("heading", { name: SESSION.title });

  function confirmClose() {
    if (source === "header") {
      fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    } else {
      const sidebar = screen.getByTestId("sidebar");
      fireEvent.contextMenu(within(sidebar).getByRole("button", { name: /任务/ }));
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭进程" }));
    if (source === "header") {
      const dialog = screen.getByRole("dialog", { name: "关闭进程" });
      fireEvent.click(within(dialog).getByRole("button", { name: "关闭进程" }));
    }
  }

  confirmClose();
  expect(socket.sent).toEqual([]);
  expect(useAppStore.getState().optimisticIds).toEqual([SESSION.id]);
  expect(useAppStore.getState().selectedSessionId).toBe(SESSION.id);

  act(() => socket.emitOpen());
  confirmClose();
  expect(socket.sent).toContain(JSON.stringify({ type: "closeSession", sessionId: SESSION.id }));
  expect(useAppStore.getState().optimisticIds).toEqual([SESSION.id]);
  expect(useAppStore.getState().sessions.map((session) => session.id)).toEqual([SESSION.id]);
  expect(useAppStore.getState().selectedSessionId).toBe(SESSION.id);
});

it("窄屏会话头只在最新一轮已停止时显示已停止", async () => {
  setViewport(390);
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: SESSION.id });
  const stopped = { id: "turn-1", type: "turn", text: "", turnState: "stopped" } as const;
  const completed = { ...stopped, id: "turn-2", turnState: "completed" } as const;
  useSessionStore.setState({ modelStates: new Map([[SESSION.id, { models: [], current: null, thinkingLevels: [], currentThinkingLevel: null }]]) });
  setVisibleView(makeSnapshot({ entries: [stopped] }));
  render(<AppShell />);
  const header = screen.getByRole("heading", { name: SESSION.title }).parentElement!;
  expect(within(header).getByText("已停止")).toBeInTheDocument();

  act(() => setVisibleView(makeSnapshot({ entries: [stopped, completed] })));
  expect(within(header).queryByText("已停止")).not.toBeInTheDocument();
});

it("选中会话时接入会话头、聊天、命令与模型选择器", async () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [SESSION], selectedSessionId: "s1" });
  setVisibleView(makeSnapshot());
  useSessionStore.setState({ connection: "open" });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        models: [{ provider: "openai", modelId: "gpt-5", label: "GPT-5" }],
        current: { provider: "openai", modelId: "gpt-5" },
        thinkingLevels: ["low"],
        currentThinkingLevel: "low",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

  render(<AppShell />);

  // 打开底层连接，否则 socket.send 会在 OPEN 前被丢弃。
  const socket = FakeWebSocket.instances[0]!;
  act(() => socket.emitOpen());
  // 缓存视图在服务器确认之后才可操作。
  act(() => socket.onmessage?.({ data: JSON.stringify({ type: "subscribed", sessionId: "s1", revision: 1 }) }));

  expect(screen.getByRole("heading", { name: "任务" })).toBeInTheDocument();
  expect(screen.getByText("/p/a")).toBeInTheDocument();
  expect(screen.getByText("已完成已读")).toBeInTheDocument();
  expect(screen.getByText("开始新的对话")).toBeInTheDocument();

  const textarea = screen.getByRole("textbox", { name: "输入消息" });

  // 命令路由到“打开模型选择器”。
  fireEvent.change(textarea, { target: { value: "/model" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  const picker = await screen.findByRole("dialog", { name: "模型与思考级别" });
  fireEvent.keyDown(picker, { key: "Escape" });
  fireEvent.keyDown(picker, { key: "Escape" });
  expect(picker).not.toBeInTheDocument();

  // 普通消息走 WebSocket prompt。
  fireEvent.change(textarea, { target: { value: "你好" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  const sent = socket.sent.map(
    (frame) => JSON.parse(frame) as { type: string; text?: string },
  );
  expect(sent.some((frame) => frame.type === "prompt" && frame.text === "你好")).toBe(true);
});

it("设置入口使用内联 SVG 齿轮而不是 emoji", async () => {
  render(<AppShell />);

  const button = await screen.findByRole("button", { name: "设置" });
  const icon = button.querySelector("svg");
  expect(icon).not.toBeNull();
  expect(icon).toHaveAttribute("data-icon", "settings");
  expect(button.textContent).not.toContain("⚙");
});

it("选中会话与已同步视图不是同一个时，会话头的停止按钮不可用", () => {
  const subscribe = useSessionStore.getState().subscribe;
  useAppStore.setState({
    projects: [PROJECT],
    sessions: [SESSION, { ...SESSION, id: "s2", title: "另一个会话", running: true }],
    selectedSessionId: "s2",
  });
  useSessionStore.setState({ subscribe: () => {} });
  try {
    render(<AppShell />);
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.emitOpen());
    // 链路已打开，订阅却还没跟上新选择：会话 store 的可见视图仍是已同步的 s1。
    act(() => {
      setVisibleView(makeSnapshot());
      useSessionStore.setState({ connection: "open" });
    });
    expect(useSessionStore.getState().visibleId).toBe("s1");
    expect(screen.getByRole("heading", { name: "另一个会话" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止" })).toBeDisabled();
  } finally {
    useSessionStore.setState({ subscribe });
  }
});
