// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { RefObject } from "react";
import { expect, it } from "vitest";
import type { ChatEntry } from "@shared/session.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { useAutoScroll } from "../../client/src/hooks/useAutoScroll.js";

function makeEntries(count: number): ChatEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `e${index + 1}`,
    type: "user" as const,
    text: `消息 ${index + 1}`,
  }));
}

function setScrollMetrics(element: HTMLElement, scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(element, "scrollHeight", { configurable: true, value: scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, value: clientHeight });
}

it("200 条以下普通渲染，201 条启用虚拟列表", () => {
  const { rerender } = render(
    <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(200)} />,
  );
  expect(screen.getByTestId("chat-entries")).toBeInTheDocument();
  expect(screen.queryByTestId("virtual-entries")).not.toBeInTheDocument();

  rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(201)} />);
  expect(screen.getByTestId("virtual-entries")).toBeInTheDocument();
  expect(screen.queryByTestId("chat-entries")).not.toBeInTheDocument();
});

it("用户上滚后不自动贴底，调用 scrollToBottom 恢复", () => {
  const element = document.createElement("div");
  setScrollMetrics(element, 1000, 400);
  const ref = { current: element } as RefObject<HTMLDivElement | null>;

  const { result, rerender } = renderHook(
    ({ version }: { version: number }) => useAutoScroll(ref, [version]),
    { initialProps: { version: 0 } },
  );

  element.scrollTop = 600;
  act(() => {
    fireEvent.scroll(element);
  });
  expect(result.current.atBottom).toBe(true);

  element.scrollTop = 100;
  act(() => {
    fireEvent.scroll(element);
  });
  expect(result.current.atBottom).toBe(false);

  // 新内容到达时用户仍在上面，不能被拉回底部。
  rerender({ version: 1 });
  expect(element.scrollTop).toBe(100);

  act(() => {
    result.current.scrollToBottom();
  });
  expect(element.scrollTop).toBe(1000);
  expect(result.current.atBottom).toBe(true);
});

it("ChatView 上滚后显示回到底部按钮，新消息不追底，点击恢复", () => {
  const { rerender } = render(
    <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(3)} />,
  );
  const scroller = screen.getByTestId("chat-scroll");
  setScrollMetrics(scroller, 1000, 400);

  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument();

  rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(4)} />);
  expect(scroller.scrollTop).toBe(200);
  expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
  expect(scroller.scrollTop).toBe(1000);
  expect(screen.queryByRole("button", { name: "回到底部" })).not.toBeInTheDocument();
});
