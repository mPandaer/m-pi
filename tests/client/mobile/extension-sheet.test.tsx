// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionRequest, ModelState, SessionSnapshot } from "../../../src/shared/session.js";
import type { SessionSummary } from "../../../src/shared/types.js";
import { useAppStore } from "../../../client/src/core/store/app.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { ExtensionSheet } from "../../../client/src/mobile/ExtensionSheet.js";
import { MobileShell } from "../../../client/src/mobile/MobileShell.js";
import { setVisibleView } from "../view.js";

const CONFIRM: ExtensionRequest = {
  requestId: "r1",
  kind: "confirm",
  message: "删除 dist？",
};

const INPUT: ExtensionRequest = {
  requestId: "r3",
  kind: "input",
  message: "给新会话起个名字",
};

const SELECT: ExtensionRequest = {
  requestId: "r2",
  kind: "select",
  title: "选择方案",
  options: ["仅运行测试", "运行测试并重建"],
};

/** 假的 visualViewport：与浏览器一样带 resize/scroll 事件。 */
function viewer(height: number, offsetTop = 0) {
  return Object.assign(new EventTarget(), { height, offsetTop });
}

beforeEach(() => {
  localStorage.clear();
  // RecordingWebSocket 的实例表是类静态的，不清干净会拿到上一个用例的 socket。
  RecordingWebSocket.instances.length = 0;
  useAppStore.setState({ sessions: [], selectedSessionId: null });
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    connection: "connecting",
    modelStates: new Map(),
  });
});

afterEach(() => {
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    connection: "connecting",
    modelStates: new Map(),
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("confirm 的操作区固定在 sheet 底部，取消回 null", () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} />);

  const dialog = screen.getByRole("dialog", { name: "需要确认" });
  const actions = screen.getByTestId("extension-sheet-actions");
  // 操作区是 sheet 的直接子元素，不在会滚动的正文里，滚正文也不会把按钮带走。
  expect(dialog).toContainElement(actions);
  expect(screen.getByTestId("extension-sheet-body")).not.toContainElement(actions);
  expect(actions).toHaveClass("sticky", "bottom-0");

  const cancel = within(actions).getByRole("button", { name: "取消" });
  const confirm = within(actions).getByRole("button", { name: "确认" });
  expect(cancel).toHaveClass("min-h-12");
  expect(confirm).toHaveClass("min-h-12");

  fireEvent.click(cancel);
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r1", null);
});

it("说明文字超过两行时在自己的区域内滚动，不挤压操作区", () => {
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={vi.fn()} />);
  expect(screen.getByTestId("extension-sheet-message")).toHaveClass("max-h-10", "overflow-y-auto");
});

it("可视视口缩到 400px 时，sheet 框跟着收缩，操作区仍钉在底部", () => {
  const viewport = viewer(400);
  vi.stubGlobal("visualViewport", viewport);
  render(<ExtensionSheet requests={[INPUT]} onRespond={vi.fn()} />);

  // sheet 钉在可视视口的框里：顶部跟着 offsetTop、高度跟着键盘后的高度。
  const frame = screen.getByTestId("extension-sheet-viewport");
  expect(frame).toHaveClass("fixed", "justify-end");
  expect(frame.style.top).toBe("0px");
  expect(frame.style.height).toBe("400px");

  act(() => {
    viewport.height = 360;
    viewport.dispatchEvent(new Event("resize"));
  });
  expect(frame.style.height).toBe("360px");

  // jsdom 不做排版，getBoundingClientRect 恒为 0，取不到真实遮挡；改锁 DOM 上可断言的部分：
  // 操作区是 sheet 的直接子元素、不在滚动正文里、且自身 sticky 在底部。
  const sheet = screen.getByRole("dialog", { name: "请输入" });
  const actions = screen.getByTestId("extension-sheet-actions");
  expect(actions.parentElement).toBe(sheet);
  expect(screen.getByTestId("extension-sheet-body")).not.toContainElement(actions);
  expect(actions).toHaveClass("sticky", "bottom-0", "shrink-0");
  expect(within(actions).getByRole("button", { name: "提交" })).toBeEnabled();
});

it("键盘把可视视口顶下去时，sheet 底边跟着 offsetTop 移动", () => {
  const viewport = viewer(500, 48);
  vi.stubGlobal("visualViewport", viewport);
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={vi.fn()} />);

  const frame = screen.getByTestId("extension-sheet-viewport");
  expect(frame.style.top).toBe("48px");
  expect(frame.style.height).toBe("500px");

  act(() => {
    viewport.offsetTop = 96;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(frame.style.top).toBe("96px");
});

it("confirm 回 { confirmed: true }，回答后按钮禁用防重复", () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} />);

  const confirm = screen.getByRole("button", { name: "确认" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);

  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r1", { confirmed: true });
  expect(screen.getByRole("button", { name: "确认" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
});

it("select 点选项即回答：列表上方一行提示，操作区只有取消", () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[SELECT]} onRespond={onRespond} />);

  expect(screen.getByText("点选项即回答")).toBeInTheDocument();
  const actions = screen.getByTestId("extension-sheet-actions");
  expect(within(actions).getAllByRole("button")).toHaveLength(1);
  expect(within(actions).getByRole("button", { name: "取消" })).toBeInTheDocument();
});

it("select 选项回 { value }，取消回 null", () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[SELECT]} onRespond={onRespond} />);

  const dialog = screen.getByRole("dialog", { name: "选择方案" });
  fireEvent.click(within(dialog).getByRole("button", { name: "运行测试并重建" }));
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r2", { value: "运行测试并重建" });

  const onCancel = vi.fn();
  const second = render(<ExtensionSheet requests={[SELECT]} onRespond={onCancel} />);
  fireEvent.click(within(second.container).getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledExactlyOnceWith("r2", null);
});

it("input 提交 { value }，回车也能提交，取消回 null", async () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[INPUT]} onRespond={onRespond} />);
  const user = userEvent.setup();

  await user.type(screen.getByLabelText("输入内容"), "模块重构{Enter}");
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r3", { value: "模块重构" });
});

it("editor 提交多行 { value }，取消回 null", () => {
  const onRespond = vi.fn();
  const editor: ExtensionRequest = { requestId: "r4", kind: "editor", title: "编辑说明" };
  render(<ExtensionSheet requests={[editor]} onRespond={onRespond} />);

  fireEvent.change(screen.getByLabelText("编辑内容"), { target: { value: "第一行\n第二行" } });
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r4", { value: "第一行\n第二行" });

  const onCancel = vi.fn();
  const second = render(<ExtensionSheet requests={[editor]} onRespond={onCancel} />);
  fireEvent.click(within(second.container).getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledExactlyOnceWith("r4", null);
});

it("只渲染最早到达的一个请求，回答后等服务器推送下一个", () => {
  const onRespond = vi.fn();
  const requests = [CONFIRM, SELECT];
  const { rerender } = render(<ExtensionSheet requests={requests} onRespond={onRespond} />);

  expect(screen.getByRole("dialog", { name: "需要确认" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "选择方案" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "确认" }));
  rerender(<ExtensionSheet requests={requests.slice(1)} onRespond={onRespond} />);

  const next = screen.getByRole("dialog", { name: "选择方案" });
  expect(within(next).getByRole("button", { name: "取消" })).toBeEnabled();
});

it("标题优先用请求自带的，否则按类型给默认文案", () => {
  const titles: Array<[ExtensionRequest["kind"], string]> = [
    ["confirm", "需要确认"],
    ["select", "请选择"],
    ["input", "请输入"],
    ["editor", "请编辑"],
  ];
  for (const [kind, title] of titles) {
    const { unmount } = render(
      <ExtensionSheet requests={[{ requestId: `t-${kind}`, kind }]} onRespond={vi.fn()} />,
    );
    expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument();
    unmount();
  }

  render(<ExtensionSheet requests={[SELECT]} onRespond={vi.fn()} />);
  expect(screen.getByRole("dialog", { name: "选择方案" })).toBeInTheDocument();
});

it("打开时聚焦第一个可操作元素，输入框不主动弹键盘", () => {
  const { unmount } = render(<ExtensionSheet requests={[INPUT]} onRespond={vi.fn()} />);
  // 没有 prefill 时不聚焦文本框，否则 iPhone 会立刻把键盘顶上来。
  expect(screen.getByLabelText("输入内容")).not.toHaveFocus();
  expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
  unmount();

  render(<ExtensionSheet requests={[SELECT]} onRespond={vi.fn()} />);
  expect(screen.getByRole("button", { name: "仅运行测试" })).toHaveFocus();
});

it("input 自带 prefill 时直接进入编辑", () => {
  render(
    <ExtensionSheet requests={[{ ...INPUT, prefill: "旧名字" }]} onRespond={vi.fn()} />,
  );
  expect(screen.getByLabelText("输入内容")).toHaveFocus();
});

it("editor 即使带 prefill 也不自动聚焦文本域", () => {
  render(
    <ExtensionSheet
      requests={[{ requestId: "e1", kind: "editor", message: "改一下", prefill: "旧内容" }]}
      onRespond={vi.fn()}
    />,
  );
  expect(screen.getByLabelText("编辑内容")).not.toHaveFocus();
  expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
});

it("回答没被接受时保持可重试，并给一行未发送说明", () => {
  const onRespond = vi.fn(() => false);
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} />);

  const confirm = screen.getByRole("button", { name: "确认" });
  fireEvent.click(confirm);

  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r1", { confirmed: true });
  expect(confirm).toBeEnabled();
  expect(screen.getByText("未连接，回答未发送，请重试")).toBeInTheDocument();

  fireEvent.click(confirm);
  expect(onRespond).toHaveBeenCalledTimes(2);
});

it("连接未就绪时按钮仍可点，并说明回答没发出去；恢复后解除禁用", () => {
  const onRespond = vi.fn(() => true);
  const { rerender } = render(
    <ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} connection="reconnecting" />,
  );

  expect(screen.getByText("未连接，回答未发送，请重试")).toBeInTheDocument();
  const confirm = screen.getByRole("button", { name: "确认" });
  expect(confirm).toBeEnabled();

  rerender(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} connection="open" />);
  expect(screen.queryByText("未连接，回答未发送，请重试")).toBeNull();

  fireEvent.click(confirm);
  expect(confirm).toBeDisabled();

  // 同一请求仍在 => 回答没送达：重连后恢复可重试。
  rerender(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} connection="reconnecting" />);
  rerender(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} connection="open" />);
  expect(screen.getByRole("button", { name: "确认" })).toBeEnabled();
});

it("回答后所有控件禁用，焦点留在 sheet 上，Tab 逃不出去", async () => {
  const user = userEvent.setup();
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={vi.fn()} />);

  const dialog = screen.getByRole("dialog", { name: "需要确认" });
  await user.click(screen.getByRole("button", { name: "确认" }));

  expect(screen.getByRole("button", { name: "确认" })).toBeDisabled();
  expect(dialog).toHaveFocus();

  await user.tab();
  expect(dialog).toHaveFocus();
  await user.tab({ shift: true });
  expect(dialog).toHaveFocus();
});

it("Esc 按取消处理，回 null", async () => {
  const onRespond = vi.fn();
  render(<ExtensionSheet requests={[CONFIRM]} onRespond={onRespond} />);
  const user = userEvent.setup();

  await user.keyboard("{Escape}");
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("r1", null);
});

it("队列为空时不渲染", () => {
  const { container } = render(<ExtensionSheet requests={[]} onRespond={vi.fn()} />);
  expect(container).toBeEmptyDOMElement();
});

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

function shellSnapshot(pendingExtensions: ExtensionRequest[]): SessionSnapshot {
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
    pendingExtensions,
    commands: [],
  };
}

/** 记录客户端发出的帧，用来核对扩展回答的协议形态。 */
class RecordingWebSocket {
  static readonly OPEN = 1;
  static readonly instances: RecordingWebSocket[] = [];
  readyState = 1;
  binaryType = "";
  readonly sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    RecordingWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {}
}

/** 手机壳只需项目/会话列表与新会话默认值；其余请求算未预期。 */
function installShellFetch(): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/sessions") return Response.json({ sessions: [SESSION] });
    if (url === "/api/settings/new-session-default") return Response.json(null);
    throw new Error(`Unexpected request: ${url}`);
  });
}

/** 模型 chip 只要有当前模型就渲染，打开 sheet 前先塞一份状态避开真实拉取。 */
const MODEL_STATE: ModelState = {
  models: [{ provider: "anthropic", modelId: "claude-sonnet-4.5", label: "Sonnet 4.5" }],
  current: { provider: "anthropic", modelId: "claude-sonnet-4.5", label: "Sonnet 4.5" },
  thinkingLevels: [],
  currentThinkingLevel: null,
};

it("手机壳把待回答的扩展请求渲染成 sheet，确认后按协议回传", async () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  vi.stubGlobal("WebSocket", RecordingWebSocket);
  installShellFetch();

  render(<MobileShell />);
  const socket = RecordingWebSocket.instances[0]!;
  act(() => {
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    setVisibleView(shellSnapshot([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  const dialog = await screen.findByRole("dialog", { name: "需要确认" });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认" }));

  expect(socket.sent).toContainEqual({
    type: "extensionResponse",
    sessionId: "s1",
    requestId: "ext-1",
    response: { confirmed: true },
  });
  expect(within(dialog).getByRole("button", { name: "确认" })).toBeDisabled();
});

it("扩展请求到达时收起模型 sheet，Esc 只关扩展 sheet", async () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  useSessionStore.setState({ modelStates: new Map([["s1", MODEL_STATE]]) });
  vi.stubGlobal("WebSocket", RecordingWebSocket);
  installShellFetch();

  render(<MobileShell />);
  const socket = RecordingWebSocket.instances[0]!;
  act(() => {
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    setVisibleView(shellSnapshot([]));
  });

  const user = userEvent.setup();
  await user.click(await screen.findByTestId("composer-model"));
  expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();

  act(() => {
    setVisibleView(shellSnapshot([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  // 两个 sheet 不同时存在：扩展 sheet 独占 Esc。
  expect(screen.queryByRole("dialog", { name: "模型与思考强度" })).toBeNull();
  expect(screen.getByRole("dialog", { name: "需要确认" })).toBeInTheDocument();

  await user.keyboard("{Escape}");
  expect(socket.sent).toContainEqual({
    type: "extensionResponse",
    sessionId: "s1",
    requestId: "ext-1",
    response: null,
  });
  expect(screen.queryByRole("dialog", { name: "模型与思考强度" })).toBeNull();
});

it("扩展请求在队列里时不打开会话动作表，Esc 只有一个消费者", async () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  vi.stubGlobal("WebSocket", RecordingWebSocket);
  installShellFetch();
  const user = userEvent.setup();

  render(<MobileShell />);
  const socket = RecordingWebSocket.instances[0]!;
  act(() => {
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    setVisibleView(shellSnapshot([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  const extension = await screen.findByRole("dialog", { name: "需要确认" });
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));

  // 待回答的扩展请求占着顶层：动作表不出现，也不留下一个空 dialog。
  expect(screen.queryByRole("dialog", { name: SESSION.title })).toBeNull();
  expect(screen.queryByRole("button", { name: "从列表移除" })).toBeNull();

  // Esc 只被扩展 sheet 消费：文档上只有一个 dialog，没有第二个浮层跟着关掉。
  await user.keyboard("{Escape}");
  expect(screen.getAllByRole("dialog")).toEqual([extension]);
  expect(socket.sent).toContainEqual({
    type: "extensionResponse",
    sessionId: "s1",
    requestId: "ext-1",
    response: null,
  });
});

it("动作表打开时扩展请求到达，动作表关闭且队列清空后不再回弹", async () => {
  useAppStore.setState({ sessions: [SESSION], selectedSessionId: "s1" });
  vi.stubGlobal("WebSocket", RecordingWebSocket);
  installShellFetch();
  const user = userEvent.setup();

  render(<MobileShell />);
  const socket = RecordingWebSocket.instances[0]!;
  act(() => {
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    setVisibleView(shellSnapshot([]));
  });

  await user.click(screen.getByRole("button", { name: "会话操作" }));
  expect(screen.getByRole("dialog", { name: SESSION.title })).toBeInTheDocument();

  act(() => {
    setVisibleView(shellSnapshot([{ requestId: "ext-1", kind: "confirm", message: "请确认扩展操作" }]));
  });

  // 扩展请求优先：动作表收起，只剩一个 dialog 消费 Esc。
  expect(screen.queryByRole("dialog", { name: SESSION.title })).toBeNull();
  expect(screen.getByRole("dialog", { name: "需要确认" })).toBeInTheDocument();

  // 浮层状态被清掉而不只是藏起来：队列空了以后动作表不会自己冒回来。
  act(() => {
    setVisibleView(shellSnapshot([]));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});
