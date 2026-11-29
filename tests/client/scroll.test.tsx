// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { RefObject } from "react";
import { expect, it, vi } from "vitest";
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


it("滚动时显示滑块并在最后一次滚动 600ms 后隐藏", () => {
  vi.useFakeTimers();
  try {
    render(<ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(3)} />);
    const scroll = screen.getByTestId("chat-scroll");
    fireEvent.scroll(scroll);
    expect(scroll).toHaveAttribute("data-scroll-active");
    act(() => vi.advanceTimersByTime(500));
    fireEvent.scroll(scroll);
    act(() => vi.advanceTimersByTime(599));
    expect(scroll).toHaveAttribute("data-scroll-active");
    act(() => vi.advanceTimersByTime(1));
    expect(scroll).not.toHaveAttribute("data-scroll-active");
  } finally {
    vi.useRealTimers();
  }
});

it("切换会话和快照错配清理旧滚动反馈", () => {
  vi.useFakeTimers();
  try {
    const view = (sessionId: string, expectedSessionId: string) => (
      <ChatView sessionId={sessionId} expectedSessionId={expectedSessionId} entries={makeEntries(3)} />
    );
    const { rerender } = render(view("s1", "s1"));
    const original = screen.getByTestId("chat-scroll");
    fireEvent.scroll(original);
    act(() => vi.advanceTimersByTime(500));
    rerender(view("s2", "s2"));
    expect(original).not.toHaveAttribute("data-scroll-active");
    fireEvent.scroll(original);
    act(() => vi.advanceTimersByTime(100));
    expect(original).toHaveAttribute("data-scroll-active");
    rerender(view("s2", "s3"));
    expect(original).not.toHaveAttribute("data-scroll-active");
    expect(screen.queryByTestId("chat-scroll")).toBeNull();
    rerender(view("s3", "s3"));
    expect(screen.getByText("消息 3")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
