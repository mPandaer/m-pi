// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SessionHeader } from "../../client/src/components/SessionHeader.js";

const base = {
  title: "移动端固定壳",
  projectPath: "/home/lwh/agent-work/m-pi",
  status: "running" as const,
  onOpenDrawer: () => undefined,
};

it("窄屏渲染成一行：有 ☰、标题、状态短词，没有路径行", () => {
  render(<SessionHeader {...base} narrow />);
  expect(screen.getByRole("button", { name: "打开项目列表" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1, name: "移动端固定壳" })).toBeInTheDocument();
  expect(screen.getByText("运行中")).toBeInTheDocument();
  expect(screen.queryByText("/home/lwh/agent-work/m-pi")).toBeNull();
});

it("窄屏把路径放进 ⋯ 菜单", () => {
  render(<SessionHeader {...base} narrow />);
  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  expect(screen.getByRole("menu").textContent).toContain("/home/lwh/agent-work/m-pi");
});

it("桌面仍显示路径与完整状态，不出现 ☰", () => {
  render(<SessionHeader {...base} />);
  expect(screen.getByText("/home/lwh/agent-work/m-pi")).toBeInTheDocument();
  expect(screen.getByText("运行中")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "打开项目列表" })).toBeNull();
});

function renderHeader(overrides: Partial<Parameters<typeof SessionHeader>[0]> = {}) {
  const handlers = {
    onStop: vi.fn(),
    onReconnect: vi.fn(),
    onRename: vi.fn(),
    onCloseProcess: vi.fn(),
    onRemove: vi.fn(),
    onExport: vi.fn(),
  };
  const view = render(
    <SessionHeader
      title="登录模块重构"
      projectPath="/srv/a"
      status="running"
      error={null}
      {...handlers}
      {...overrides}
    />,
  );
  return { ...handlers, ...view };
}

it("渲染标题、项目路径与状态；运行中显示“停止”并调用 onStop", () => {
  const handlers = renderHeader();

  expect(screen.getByRole("heading", { name: "登录模块重构" })).toBeInTheDocument();
  expect(screen.getByText("/srv/a")).toBeInTheDocument();
  expect(screen.getByText("运行中")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(handlers.onStop).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
});

it("异常退出显示“重新连接”并调用 onReconnect", () => {
  const handlers = renderHeader({
    status: "completed-read",
    error: "pi 进程异常退出",
  });

  expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
  const reconnect = screen.getByRole("button", { name: "重新连接" });
  fireEvent.click(reconnect);

  expect(handlers.onReconnect).toHaveBeenCalledTimes(1);
  expect(screen.getByText("pi 进程异常退出")).toBeInTheDocument();
});

it("菜单里的重命名、关闭进程与导出调用对应 handler", () => {
  const handlers = renderHeader({ status: "completed-read", error: null });

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  expect(handlers.onRename).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog", { name: "重命名会话" })).getByRole("button", { name: "重命名" }));
  expect(handlers.onRename).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "关闭进程" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "关闭进程" })).getByRole("button", { name: "关闭进程" }));
  expect(handlers.onCloseProcess).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "导出" }));
  expect(handlers.onExport).toHaveBeenCalledTimes(1);
});

it("重命名取消时不调用 onRename", () => {
  const handlers = renderHeader({ status: "completed-read", error: null });

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "重命名会话" })).getByRole("button", { name: "取消" }));

  expect(handlers.onRename).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("非运行会话关闭进程前也要确认，取消则不调用", () => {
  const handlers = renderHeader({ status: "completed-read", error: null });

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "关闭进程" }));

  const dialog = screen.getByRole("dialog", { name: "关闭进程" });
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(handlers.onCloseProcess).not.toHaveBeenCalled();
});


it("从列表移除先确认，再调用 onRemove", () => {
  const handlers = renderHeader({ status: "completed-read", error: null });

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "从列表移除" }));

  const dialog = screen.getByRole("dialog", { name: "移除会话" });
  expect(handlers.onRemove).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole("button", { name: "移除" }));
  expect(handlers.onRemove).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("运行中的会话关闭进程前先确认，取消则不调用", () => {
  const handlers = renderHeader();

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "关闭进程" }));

  const dialog = screen.getByRole("dialog", { name: "关闭进程" });
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(handlers.onCloseProcess).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "关闭进程" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "关闭进程" })).getByRole("button", { name: "关闭进程" }));
  expect(handlers.onCloseProcess).toHaveBeenCalledTimes(1);
});

it("点击「模型」按钮打开选择器并传递按钮位置", () => {
  const onOpenModel = vi.fn();
  renderHeader({ status: "completed-read", error: null, onOpenModel });

  const trigger = screen.getByRole("button", { name: "模型与思考级别" });
  fireEvent.click(trigger);

  expect(onOpenModel).toHaveBeenCalledTimes(1);
  expect(onOpenModel.mock.calls[0]![0]).toEqual({
    top: expect.any(Number),
    left: expect.any(Number),
    width: expect.any(Number),
    height: expect.any(Number),
    trigger,
  });
});

it("停止请求待确认或视图未确认时禁用会话头的停止按钮", () => {
  const handlers = renderHeader({ stopStatus: "requested" });
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  fireEvent.click(stopping);
  expect(handlers.onStop).not.toHaveBeenCalled();

  cleanup();
  const unknown = renderHeader({ stopStatus: "unknown" });
  expect(screen.getByRole("button", { name: "停止状态未知" })).toBeDisabled();

  cleanup();
  const notReady = renderHeader({ stopReady: false });
  expect(screen.getByRole("button", { name: "停止" })).toBeDisabled();
  expect(notReady.onStop).not.toHaveBeenCalled();
});
