// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { Composer } from "../../client/src/components/Composer.js";

const DRAFT_KEY = "m-pi:draft:s1";

function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const view = render(
    <Composer sessionId="s1" status="completed-read" onSend={onSend} onStop={onStop} {...props} />,
  );
  const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
  return { onSend, onStop, textarea, ...view };
}

beforeEach(() => {
  localStorage.clear();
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
