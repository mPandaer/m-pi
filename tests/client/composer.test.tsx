// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ModelState } from "../../src/shared/session.js";
import { Composer } from "../../client/src/components/Composer.js";
import { useSessionStore } from "../../client/src/store/session.js";

const DRAFT_KEY = "m-pi:draft:s1";

function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={onSend}
      onStop={onStop}
      loadModelState={async () => ({
        models: [],
        current: null,
        thinkingLevels: [],
        currentThinkingLevel: null,
      })}
      {...props}
    />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  return { onSend, onStop, textarea, ...view };
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({ modelStates: new Map() });
});

it("输入文本按 Enter 调 onSend 并清空输入框", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "hello" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("hello");
  expect(textarea.value).toBe("");
});

it("Shift+Enter 只换行不发送", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "第一行" } });
  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("第一行");
});

it("中文输入法组合期间 Enter 不发送，组合结束后恢复", () => {
  const { onSend, textarea } = setup();

  fireEvent.change(textarea, { target: { value: "你好" } });
  fireEvent.compositionStart(textarea);
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.compositionEnd(textarea);
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("你好");
});

it("草稿按会话保存，发送后清除，切换会话恢复对应草稿", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={onStop} />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;

  fireEvent.change(textarea, { target: { value: "半截草稿" } });
  expect(localStorage.getItem(DRAFT_KEY)).toBe("半截草稿");

  view.rerender(<Composer sessionId="s2" status="completed-read" onSend={onSend} onStop={onStop} />);
  expect((screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement).value).toBe("");

  fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: "另一个会话" } });
  expect(localStorage.getItem("m-pi:draft:s2")).toBe("另一个会话");

  view.rerender(<Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={onStop} />);
  const restored = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  expect(restored.value).toBe("半截草稿");

  fireEvent.keyDown(restored, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("半截草稿");
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  expect(restored.value).toBe("");
});

it("运行中按钮显示停止、点击调 onStop，输入框保留内容但不可发送", () => {
  localStorage.setItem(DRAFT_KEY, "等运行结束");
  const { onSend, onStop, textarea } = setup({ status: "running" });

  expect(textarea.value).toBe("等运行结束");
  expect(textarea.readOnly).toBe(true);
  expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();

  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it("显示当前模型与思考级别，点击打开模型选择器", async () => {
  const onOpenModel = vi.fn();
  const loadModelState = vi.fn().mockResolvedValue({
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4" }],
    current: { provider: "anthropic", modelId: "claude-sonnet-4" },
    thinkingLevels: ["low"],
    currentThinkingLevel: "low",
  });
  setup({ onOpenModel, loadModelState });

  const label = await screen.findByTestId("composer-model");
  expect(label).toHaveTextContent("anthropic/claude-sonnet-4 · 思考 low");

  fireEvent.click(label);
  expect(onOpenModel).toHaveBeenCalledTimes(1);
});

it("连接未打开时不发送，提示未发送并保留草稿", () => {
  const onSend = vi.fn(() => false);
  const { textarea } = setup({ onSend });

  fireEvent.change(textarea, { target: { value: "还没连上" } });
  fireEvent.keyDown(textarea, { key: "Enter" });

  expect(onSend).toHaveBeenCalledWith("还没连上");
  expect(textarea.value).toBe("还没连上");
  expect(localStorage.getItem(DRAFT_KEY)).toBe("还没连上");
  expect(screen.getByRole("status").textContent).toContain("未连接，消息未发送");
});

it("chip 读取共享 modelStates 并随 store 更新", async () => {
  const state: ModelState = {
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4" }],
    current: { provider: "anthropic", modelId: "claude-sonnet-4" },
    thinkingLevels: ["low", "high"],
    currentThinkingLevel: "low",
  };
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });

  render(
    <Composer sessionId="s1" status="completed-read" onSend={vi.fn()} onStop={vi.fn()} />,
  );

  const chip = await screen.findByTestId("composer-model");
  expect(chip).toHaveTextContent("anthropic/claude-sonnet-4 · 思考 low");

  act(() => {
    useSessionStore.setState({
      modelStates: new Map([["s1", { ...state, currentThinkingLevel: "high" }]]),
    });
  });
  expect(chip).toHaveTextContent("思考 high");
});

it("当前模型不可用时 chip 保留原值并标警告", async () => {
  const state: ModelState = {
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4" }],
    current: { provider: "relay", modelId: "ghost" },
    thinkingLevels: [],
    currentThinkingLevel: null,
  };
  useSessionStore.setState({ modelStates: new Map([["s1", state]]) });

  render(
    <Composer sessionId="s1" status="completed-read" onSend={vi.fn()} onStop={vi.fn()} />,
  );

  const chip = await screen.findByTestId("composer-model");
  expect(chip).toHaveTextContent("relay/ghost");
  expect(chip).toHaveAttribute("data-unavailable", "true");
});

it("停止请求待确认或状态未知时禁用停止按钮并显示文字状态", () => {
  const onStop = vi.fn();
  const loadModelState = async () => ({
    models: [],
    current: null,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  const view = render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={onStop}
      stopStatus="requested"
      loadModelState={loadModelState}
    />,
  );
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  fireEvent.click(stopping);
  expect(onStop).not.toHaveBeenCalled();

  view.rerender(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={onStop}
      stopStatus="unknown"
      loadModelState={loadModelState}
    />,
  );
  expect(screen.getByRole("button", { name: "停止状态未知" })).toBeDisabled();
});

it("发送与停止使用图标按钮并保留可访问名称", () => {
  const { textarea } = setup();
  fireEvent.change(textarea, { target: { value: "图标" } });

  const send = screen.getByRole("button", { name: "发送" });
  expect(send).toHaveAccessibleName("发送");
  expect(send).toHaveAttribute("title", "发送");
  expect(send.querySelector("svg")).not.toBeNull();
  expect(send.textContent).toBe("");
});

it("运行中改用停止图标，停止请求待确认时改回文字状态", () => {
  const loadModelState = async () => ({
    models: [],
    current: null,
    thinkingLevels: [],
    currentThinkingLevel: null,
  });
  const view = render(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      loadModelState={loadModelState}
    />,
  );

  const stop = screen.getByRole("button", { name: "停止" });
  expect(stop).toHaveAttribute("title", "停止");
  expect(stop.querySelector("svg")).not.toBeNull();
  expect(stop.textContent).toBe("");

  view.rerender(
    <Composer
      sessionId="s1"
      status="running"
      onSend={vi.fn()}
      onStop={vi.fn()}
      stopStatus="requested"
      loadModelState={loadModelState}
    />,
  );
  const stopping = screen.getByRole("button", { name: "正在停止" });
  expect(stopping).toBeDisabled();
  expect(stopping.textContent).toBe("正在停止");
});

it("连接未打开时禁用发送入口", () => {
  const onSend = vi.fn();
  render(
    <Composer
      sessionId="s1"
      status="completed-read"
      onSend={onSend}
      onStop={vi.fn()}
      connected={false}
      loadModelState={async () => ({
        models: [],
        current: null,
        thinkingLevels: [],
        currentThinkingLevel: null,
      })}
    />,
  );
  fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: "离线" } });
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
});

it("传入 contextUsage 时在发送键左侧渲染上下文环", () => {
  setup({ contextUsage: { tokens: 50000, contextWindow: 200000, percent: 25 } });
  const ring = screen.getByRole("button", { name: /上下文/ });
  expect(ring).toBeInTheDocument();
  // 环在发送键之前（DOM 顺序即视觉顺序）。
  const send = screen.getByRole("button", { name: "发送" });
  expect(ring.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
