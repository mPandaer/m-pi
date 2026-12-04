// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project, SessionSummary } from "../../../src/shared/types.js";
import { MobileShell } from "../../../client/src/mobile/MobileShell.js";
import { useAppStore } from "../../../client/src/core/store/app.js";
import { useAuthStore } from "../../../client/src/core/store/auth.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";

const originalAppStore = useAppStore.getState();

const PROJECT: Project = {
  path: "/home/me/m-pi",
  name: "m-pi",
  trustProject: false,
  addedAt: "2026-01-01T00:00:00.000Z",
};

const RUNNING: SessionSummary = {
  id: "s1",
  sessionFile: "/home/me/m-pi/s1.jsonl",
  projectPath: "/home/me/m-pi",
  title: "加一个导出按钮",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: "2026-01-02T00:00:00.000Z",
  lastCompletedAt: null,
  lastReadAt: null,
  running: true,
  lastError: null,
  titleSyncPending: false,
};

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

function openDrawer(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  return screen.getByTestId("mobile-drawer");
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    ...originalAppStore,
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("会话行显示标题与状态行，行尾 ⋯ 打开动作表", () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING], selectedSessionId: null });
  render(<MobileShell />);
  openDrawer();

  const row = screen.getByRole("button", { name: /^加一个导出按钮/ });
  expect(row).toHaveTextContent("运行中");
  expect(screen.getByTitle("加一个导出按钮")).toHaveClass("min-w-0", "flex-1", "truncate");

  fireEvent.click(screen.getByRole("button", { name: "会话操作：加一个导出按钮" }));
  expect(screen.getByRole("dialog", { name: "加一个导出按钮" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "从列表移除" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "从列表移除" })).toHaveClass("text-[var(--mpi-danger)]");
  // 条目带矢量图标：图标本身对读屏隐藏，按钮的可访问名仍是文字。
  expect(screen.getByRole("button", { name: "重命名" }).querySelector('svg[data-icon="rename"]')).not.toBeNull();
  expect(screen.getByRole("button", { name: "从列表移除" }).querySelector('svg[data-icon="remove"]'))
    .toHaveAttribute("aria-hidden", "true");
});

it("项目行折叠按钮与会话行 ⋯ 的触控区都不低于 44px", () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING], selectedSessionId: null });
  render(<MobileShell />);
  const drawer = openDrawer();

  // Tailwind 的 min-h-11 / h-11 / w-11 都是 2.75rem = 44px；jsdom 不排版，按类名核对。
  expect(within(drawer).getByRole("button", { name: /^m-pi/ })).toHaveClass("min-h-11");
  expect(within(drawer).getByRole("button", { name: "会话操作：加一个导出按钮" }))
    .toHaveClass("h-11", "w-11");
});

it("动作表打开后焦点落在首个条目，Tab 在表内循环，Esc 关闭后焦点回到触发按钮", () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING], selectedSessionId: null });
  render(<MobileShell />);
  openDrawer();

  const trigger = screen.getByRole("button", { name: "会话操作：加一个导出按钮" });
  trigger.focus();
  fireEvent.click(trigger);

  const dialog = screen.getByRole("dialog", { name: "加一个导出按钮" });
  expect(within(dialog).getByRole("button", { name: "重命名" })).toHaveFocus();

  fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
  expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();

  fireEvent.keyDown(document, { key: "Tab" });
  expect(within(dialog).getByRole("button", { name: "重命名" })).toHaveFocus();

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});

it("浮动新建弹项目列表，选中后在该项目创建会话", async () => {
  const created: SessionSummary = { ...RUNNING, id: "s2", title: "新会话", running: false };
  const createSession = vi.fn().mockResolvedValue(created);
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING], createSession });
  render(<MobileShell />);
  const drawer = openDrawer();

  fireEvent.click(within(drawer).getByRole("button", { name: "新建会话" }));
  const picker = screen.getByRole("dialog", { name: "在哪个项目里新建？" });
  fireEvent.click(within(picker).getByRole("button", { name: /^m-pi/ }));

  await waitFor(() => expect(createSession).toHaveBeenCalledWith("/home/me/m-pi"));
  await waitFor(() => expect(drawer).toHaveAttribute("aria-hidden", "true"));
});

it("抽屉宽度取 min(320px, 84vw)，关闭时 inert 且列表底部留出浮动按钮高度与安全区", () => {
  render(<MobileShell />);
  const drawer = screen.getByTestId("mobile-drawer");
  expect(drawer.style.width).toBe("min(320px, 84vw)");
  expect(drawer).toHaveAttribute("aria-hidden", "true");
  expect(drawer).toHaveAttribute("inert");

  openDrawer();
  expect(drawer).toHaveAttribute("aria-hidden", "false");
  expect(drawer).not.toHaveAttribute("inert");
  expect(screen.getByTestId("drawer-list").style.paddingBottom)
    .toBe("calc(96px + env(safe-area-inset-bottom, 0px))");
  expect(screen.getByRole("button", { name: "新建会话" })).toBeInTheDocument();
});

it("遮罩点击关闭抽屉，焦点回到 ☰", () => {
  render(<MobileShell />);
  const opener = screen.getByRole("button", { name: "打开项目列表" });
  const drawer = openDrawer();

  fireEvent.click(screen.getByTestId("mobile-drawer-backdrop"));
  expect(drawer).toHaveAttribute("aria-hidden", "true");
  expect(opener).toHaveFocus();
});

it("选中会话后自动关闭抽屉，顶栏换成会话标题", () => {
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING], selectedSessionId: null });
  render(<MobileShell />);
  const drawer = openDrawer();

  fireEvent.click(screen.getByRole("button", { name: /^加一个导出按钮/ }));

  expect(useAppStore.getState().selectedSessionId).toBe("s1");
  expect(drawer).toHaveAttribute("aria-hidden", "true");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("加一个导出按钮");
});

it("项目行显示未读数与折叠开关，项目动作表可移除项目", () => {
  const unread: SessionSummary = {
    ...RUNNING,
    id: "s2",
    title: "修 diff 卡片的横向滚动",
    running: false,
    lastCompletedAt: "2026-01-02T00:00:00.000Z",
    lastReadAt: null,
  };
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING, unread] });
  render(<MobileShell />);
  const drawer = openDrawer();

  expect(within(drawer).getByLabelText("1 个未读")).toHaveTextContent("1");
  fireEvent.click(within(drawer).getByRole("button", { name: /^m-pi/ }));
  expect(within(drawer).queryByRole("button", { name: /^加一个导出按钮/ })).toBeNull();

  fireEvent.click(within(drawer).getByRole("button", { name: "项目操作：m-pi" }));
  expect(screen.getByRole("dialog", { name: "m-pi" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "移除项目" })).toBeInTheDocument();
});


it("项目设置在底部表单保存名称和信任，关闭后焦点回到项目入口", async () => {
  const updateProject = vi.fn().mockResolvedValue(PROJECT);
  useAppStore.setState({ projects: [PROJECT], updateProject, loadLists: async () => {} });
  render(<MobileShell />);
  const trigger = within(openDrawer()).getByRole("button", { name: "项目操作：m-pi" });
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "项目设置" }));
  const dialog = within(screen.getByRole("dialog", { name: "项目设置" }));
  const name = dialog.getByRole("textbox", { name: "项目名称" });
  const trust = dialog.getByRole("checkbox", { name: /信任并加载/ });
  expect(name).toHaveValue(PROJECT.name);
  expect(trust).not.toBeChecked();
  expect(dialog.getByRole("button", { name: "取消" })).toHaveFocus();
  expect(name).toBeInTheDocument();
  expect(trust).toBeEnabled();
  fireEvent.change(name, { target: { value: " 新名称 " } });
  fireEvent.click(trust);
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(updateProject).toHaveBeenCalledWith(PROJECT.path, { name: "新名称", trustProject: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger).toHaveFocus();
});

it("移除项目需要二次确认，取消不会删除，失败可在表内重试", async () => {
  const removeProject = vi.fn().mockRejectedValueOnce(new Error("移除失败")).mockResolvedValue(undefined);
  let loads = 0;
  const loadLists = vi.fn(async () => { loads += 1; });
  useAppStore.setState({ projects: [PROJECT], removeProject, loadLists });
  render(<MobileShell />);
  const trigger = within(openDrawer()).getByRole("button", { name: "项目操作：m-pi" });
  function openConfirmation() {
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "移除项目" }));
    return within(screen.getByRole("dialog", { name: "移除项目" }));
  }
  const dialog = openConfirmation();
  expect(dialog.getByText(/正在运行的会话会先被结束，pi 会话文件保留在磁盘上/)).toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "取消" })).toHaveFocus();
  fireEvent.click(dialog.getByRole("button", { name: "取消" }));
  expect(removeProject).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();

  const reopened = openConfirmation();
  const confirm = reopened.getByRole("button", { name: "确认移除" });
  fireEvent.click(confirm);
  expect(await reopened.findByRole("alert")).toHaveTextContent("移除失败");
  expect(loads).toBe(1);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(removeProject).toHaveBeenLastCalledWith(PROJECT.path);
  // 移除成功后不再触发列表刷新：项目行由 store 本地剪掉。
  expect(loadLists).toHaveBeenCalledTimes(1);
});

it("移除项目成功后项目行与会话行立即消失，刷新失败也不会留下点了就 404 的行", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    // 列表装载持续失败：错误条必须可见，且移除不能依赖刷新。
    throw new Error("列表暂不可用");
  });
  useAppStore.setState({ projects: [PROJECT], sessions: [RUNNING] });
  render(<MobileShell />);
  const drawer = openDrawer();

  // 刷新失败不静默：抽屉里给出错误与重试入口。
  expect(await within(drawer).findByRole("alert")).toHaveTextContent("列表暂不可用");

  fireEvent.click(within(drawer).getByRole("button", { name: "项目操作：m-pi" }));
  fireEvent.click(screen.getByRole("button", { name: "移除项目" }));
  fireEvent.click(screen.getByRole("button", { name: "确认移除" }));

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(within(drawer).queryByRole("button", { name: "项目操作：m-pi" })).toBeNull();
  expect(within(drawer).queryByRole("button", { name: /^加一个导出按钮/ })).toBeNull();
  expect(requests.filter((line) => line.startsWith("DELETE")))
    .toEqual([`DELETE /api/projects/${encodeURIComponent(PROJECT.path)}`]);
});
