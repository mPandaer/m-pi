// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ModelState } from "../../src/shared/session.js";
import { ModelPicker } from "../../client/src/components/ModelPicker.js";
import { SessionHeader } from "../../client/src/components/SessionHeader.js";
import { useSessionStore } from "../../client/src/store/session.js";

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

const MODEL_STATE: ModelState = {
  models: [
    { provider: "openai", modelId: "gpt-5", label: "GPT-5" },
    { provider: "anthropic", modelId: "claude" },
  ],
  current: { provider: "openai", modelId: "gpt-5", label: "GPT-5" },
  thinkingLevels: ["low", "high"],
  currentThinkingLevel: "high",
};

it("模型选择器加载模型列表，选择后发送 setModel/setThinkingLevel", async () => {
  const loadModelState = vi.fn().mockResolvedValue(MODEL_STATE);
  const onSetModel = vi.fn();
  const onSetThinkingLevel = vi.fn();
  render(
    <ModelPicker
      sessionId="s1"
      loadModelState={loadModelState}
      onSetModel={onSetModel}
      onSetThinkingLevel={onSetThinkingLevel}
    />,
  );

  const modelSelect = await screen.findByRole("combobox", { name: "模型" });
  expect(loadModelState).toHaveBeenCalledWith("s1");
  expect(screen.getByRole("option", { name: "GPT-5" })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "anthropic/claude" })).toBeInTheDocument();
  expect(modelSelect).toHaveValue("0");

  fireEvent.change(modelSelect, { target: { value: "1" } });
  expect(onSetModel).toHaveBeenCalledWith("anthropic", "claude");
  await waitFor(() => expect(modelSelect).toHaveValue("1"));

  const levelSelect = screen.getByRole("combobox", { name: "思考级别" });
  expect(levelSelect).toHaveValue("high");
  fireEvent.change(levelSelect, { target: { value: "low" } });
  expect(onSetThinkingLevel).toHaveBeenCalledWith("low");
  await waitFor(() => expect(levelSelect).toHaveValue("low"));
});

it("默认写入使用组件自身的 sessionId", async () => {
  const original = useSessionStore.getState();
  const setModel = vi.fn();
  const setThinkingLevel = vi.fn();
  useSessionStore.setState({ setModel, setThinkingLevel, activeSessionId: "other-session" });

  try {
    render(
      <ModelPicker
        sessionId="s1"
        loadModelState={vi.fn().mockResolvedValue(MODEL_STATE)}
      />,
    );

    const modelSelect = await screen.findByRole("combobox", { name: "模型" });
    fireEvent.change(modelSelect, { target: { value: "1" } });
    expect(setModel).toHaveBeenCalledWith("s1", "anthropic", "claude");

    fireEvent.change(screen.getByRole("combobox", { name: "思考级别" }), { target: { value: "low" } });
    expect(setThinkingLevel).toHaveBeenCalledWith("s1", "low");
  } finally {
    useSessionStore.setState({
      setModel: original.setModel,
      setThinkingLevel: original.setThinkingLevel,
      activeSessionId: null,
    });
  }
});

it("模型状态加载失败时显示错误", async () => {
  render(
    <ModelPicker
      sessionId="s1"
      loadModelState={vi.fn().mockRejectedValue(new Error("加载模型失败"))}
      onSetModel={vi.fn()}
      onSetThinkingLevel={vi.fn()}
    />,
  );

  expect(await screen.findByRole("alert")).toHaveTextContent("加载模型失败");
});

it("切换失败时显示错误", async () => {
  render(
    <ModelPicker
      sessionId="s1"
      loadModelState={vi.fn().mockResolvedValue(MODEL_STATE)}
      onSetModel={vi.fn().mockRejectedValue(new Error("切换模型失败"))}
      onSetThinkingLevel={vi.fn()}
    />,
  );

  const modelSelect = await screen.findByRole("combobox", { name: "模型" });
  fireEvent.change(modelSelect, { target: { value: "1" } });

  await waitFor(() => {
    expect(screen.getByRole("alert")).toHaveTextContent("切换模型失败");
  });
  // 失败时保留原来的当前值。
  expect(modelSelect).toHaveValue("0");
});
