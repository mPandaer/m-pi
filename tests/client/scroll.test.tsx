// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { RefObject } from "react";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry } from "@shared/session.js";
import { ChatView } from "../../client/src/components/ChatView.js";
import { resetChatDisclosure, setChatDisclosure } from "../../client/src/lib/chat-disclosure.js";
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

// ---------------------------------------------------------------------------
// 阅读锚点：用可控的布局模型模拟浏览器几何（jsdom 不做布局）。
// ---------------------------------------------------------------------------

const VIEWPORT_HEIGHT = 400;
const DEFAULT_ROW_HEIGHT = 56;
const ROW_TOLERANCE = 2;

interface Layout {
  heights: Map<string, number>;
}

let layout: Layout;
const scrollOffsets = new WeakMap<Element, number>();

const nativeRect = Element.prototype.getBoundingClientRect;
const nativeScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
const nativeScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
const nativeClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
const nativeOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;

function scrollerElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="chat-scroll"]');
}

function isScroller(node: Element): node is HTMLElement {
  return node instanceof HTMLElement && node.dataset.testid === "chat-scroll";
}

function renderedRows(scroller: HTMLElement): HTMLElement[] {
  return Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-row-id]"));
}

function rowHeight(row: HTMLElement): number {
  return layout.heights.get(row.dataset.chatRowId ?? "") ?? DEFAULT_ROW_HEIGHT;
}

/**
 * 内容高度：虚拟列表用容器上的实测总高度，普通列表把行高累加。
 * 两者都随展开收起变化，与浏览器里滚动范围的变化一致。
 */
function contentHeight(scroller: HTMLElement): number {
  const virtual = scroller.querySelector<HTMLElement>('[data-testid="virtual-entries"]');
  const declared = virtual === null ? Number.NaN : Number.parseFloat(virtual.style.height);
  if (Number.isFinite(declared)) return declared;
  return renderedRows(scroller).reduce((sum, row) => sum + rowHeight(row), 0);
}

/** 行顶相对视口顶端的位置：按 DOM 顺序累加实测行高。 */
function rowTop(scroller: HTMLElement, row: HTMLElement): number {
  let top = -scrollTopOf(scroller);
  for (const candidate of renderedRows(scroller)) {
    if (candidate === row) return top;
    top += rowHeight(candidate);
  }
  return top;
}

function scrollTopOf(scroller: HTMLElement): number {
  return scrollOffsets.get(scroller) ?? 0;
}

/** 旧用例用实例属性直接给度量；这时保留它们、不套用布局模型。 */
function hasOwnMetrics(scroller: HTMLElement): boolean {
  return Object.hasOwn(scroller, "scrollHeight");
}

function makeRect(top: number, height: number): DOMRect {
  const value = {
    x: 0, y: top, top, left: 0, bottom: top + height, right: 800, width: 800, height,
  } as DOMRect;
  value.toJSON = () => value;
  return value;
}

beforeAll(() => {
  Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element): DOMRect {
    if (isScroller(this)) return makeRect(0, VIEWPORT_HEIGHT);
    const scroller = scrollerElement();
    if (scroller !== null && this instanceof HTMLElement && scroller.contains(this)) {
      const id = this.dataset.chatRowId;
      if (id !== undefined) {
        return makeRect(rowTop(scroller, this), rowHeight(this));
      }
    }
    return nativeRect.call(this);
  };
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      if (isScroller(this)) return scrollTopOf(this);
      return nativeScrollTop.get!.call(this);
    },
    set(this: Element, value: number) {
      if (!isScroller(this)) {
        nativeScrollTop.set!.call(this, value);
        return;
      }
      if (hasOwnMetrics(this)) {
        scrollOffsets.set(this, value);
        return;
      }
      const max = Math.max(0, contentHeight(this) - VIEWPORT_HEIGHT);
      scrollOffsets.set(this, Math.max(0, Math.min(value, max)));
    },
  });
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      if (isScroller(this)) return Math.max(contentHeight(this), VIEWPORT_HEIGHT);
      return nativeScrollHeight.get!.call(this);
    },
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      if (isScroller(this)) return VIEWPORT_HEIGHT;
      return nativeClientHeight.get!.call(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      const id = this.dataset.chatRowId;
      if (id !== undefined) return rowHeight(this);
      const inner = this.querySelector?.<HTMLElement>("[data-chat-row-id]");
      if (inner != null) return rowHeight(inner);
      return nativeOffsetHeight.get!.call(this);
    },
  });
});

beforeEach(() => {
  layout = { heights: new Map() };
  resetChatDisclosure();
});

afterAll(() => {
  Element.prototype.getBoundingClientRect = nativeRect;
  Object.defineProperty(Element.prototype, "scrollTop", nativeScrollTop);
  Object.defineProperty(Element.prototype, "scrollHeight", nativeScrollHeight);
  Object.defineProperty(Element.prototype, "clientHeight", nativeClientHeight);
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", nativeOffsetHeight);
});

/** 每轮：用户消息、带一个工具的执行过程、最终正文。 */
function turnEntries(index: number): ChatEntry[] {
  const turnId = `turn${index}`;
  return [
    { id: `u${index}`, type: "user", text: `问题 ${index}`, turnId },
    { id: turnId, type: "turn", text: "", turnState: "completed" },
    {
      id: `tool${index}`,
      type: "tool",
      text: "",
      turnId,
      toolCallId: `call-${index}`,
      toolName: "bash",
      toolPhase: "finished",
      details: { arguments: { command: `echo ${index}` }, result: { details: { exitCode: 0 } } },
    },
    { id: `a${index}`, type: "assistant", text: `回答 ${index}`, turnId, assistantEnd: "final" },
  ];
}

function conversation(turns: number): ChatEntry[] {
  return Array.from({ length: turns }, (_, index) => turnEntries(index)).flat();
}

function scrollerTop(): number {
  return screen.getByTestId("chat-scroll").getBoundingClientRect().top;
}

function rowById(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-chat-row-id="${id}"]`);
}

function offsetOf(row: HTMLElement): number {
  return row.getBoundingClientRect().top - scrollerTop();
}

/** 首个与视口（容器上下沿之间）真实相交的行。 */
function firstVisibleRow(): HTMLElement {
  const scroller = screen.getByTestId("chat-scroll");
  const rect = scroller.getBoundingClientRect();
  const row = renderedRows(scroller).find((candidate) => {
    const rowRect = candidate.getBoundingClientRect();
    return rowRect.bottom > rect.top + 1 && rowRect.top < rect.bottom - 1;
  });
  if (row === undefined) throw new Error("没有可见行");
  return row;
}

/** 行与滚动容器视口真实相交（不是“挂载了”）。 */
function rowIntersectsViewport(row: HTMLElement): boolean {
  const rect = screen.getByTestId("chat-scroll").getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  return rowRect.bottom > rect.top && rowRect.top < rect.bottom;
}

function scrollTo(top: number): void {
  const scroller = screen.getByTestId("chat-scroll");
  scroller.scrollTop = top;
  act(() => {
    fireEvent.scroll(scroller);
  });
}

it("普通列表：展开上方执行过程后保持首个可见行与视口偏移", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(10)} />);
  scrollTo(600);
  const anchor = firstVisibleRow();
  const anchorId = anchor.dataset.chatRowId!;
  const before = offsetOf(anchor);

  // 展开位于锚点上方的执行过程：上方行高变化。
  const summaries = screen.getAllByRole("button", { name: /执行过程/ });
  const above = summaries.find((button) => offsetOf(button.closest<HTMLElement>("[data-chat-row-id]")!) < 0);
  expect(above).toBeDefined();
  act(() => {
    fireEvent.click(above!);
  });

  const restored = rowById(anchorId);
  expect(restored).not.toBeNull();
  expect(Math.abs(offsetOf(restored!) - before)).toBeLessThanOrEqual(ROW_TOLERANCE);
  // 同一行仍留在视口内（首行可能被顶端裁掉一部分，允许负偏移）。
  expect(offsetOf(restored!) + rowHeight(restored!)).toBeGreaterThan(0);
  expect(offsetOf(restored!)).toBeLessThan(VIEWPORT_HEIGHT);
});

it("普通列表：锚点被收起时对齐所属过程摘要", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(10)} />);
  act(() => {
    fireEvent.click(screen.getAllByRole("button", { name: /执行过程/ })[0]!);
  });
  const scroller = screen.getByTestId("chat-scroll");
  // 首行是展开后的过程子行：锚点属于第一轮的摘要。
  scroller.scrollTop = 120;
  act(() => {
    fireEvent.scroll(scroller);
  });
  const anchor = firstVisibleRow();
  expect(anchor).toHaveAttribute("data-chat-parent-id", "process-turn0");

  act(() => {
    fireEvent.click(screen.getAllByRole("button", { name: /执行过程/ })[0]!);
  });

  const summary = rowById("process-turn0");
  expect(summary).not.toBeNull();
  expect(Math.abs(offsetOf(summary!))).toBeLessThanOrEqual(ROW_TOLERANCE);
});

it("贴底时新正文仍在可视区", () => {
  const { rerender } = render(
    <ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(10)} />,
  );
  rerender(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(11)} />);

  const last = rowById("a10");
  expect(last).not.toBeNull();
  const top = offsetOf(last!);
  expect(top).toBeGreaterThanOrEqual(0);
  expect(top + rowHeight(last!)).toBeLessThanOrEqual(VIEWPORT_HEIGHT + ROW_TOLERANCE);
});

it("普通列表：贴底时展开上方执行过程后末尾正文仍在视口内", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(10)} />);
  const last = rowById("a9");
  expect(last).not.toBeNull();
  expect(rowIntersectsViewport(last!)).toBe(true);

  // 展开视口上方的过程：内容变高，但滚动容器尺寸和消息字段都不变。
  act(() => {
    fireEvent.click(screen.getAllByRole("button", { name: /执行过程/ })[3]!);
  });

  expect(rowIntersectsViewport(rowById("a9")!)).toBe(true);
  const rect = screen.getByTestId("chat-scroll").getBoundingClientRect();
  expect(rowById("a9")!.getBoundingClientRect().bottom).toBeLessThanOrEqual(rect.bottom + ROW_TOLERANCE);
});

it("测高变化不触发重渲染时，contentResized 按锚点校正", () => {
  const container = document.createElement("div");
  container.dataset.testid = "chat-scroll";
  document.body.append(container);
  for (const id of ["r1", "r2", "r3"]) {
    const row = document.createElement("div");
    row.dataset.chatRowId = id;
    container.append(row);
  }
  const second = container.querySelector<HTMLElement>('[data-chat-row-id="r2"]')!;
  try {
    const ref = { current: container } as RefObject<HTMLDivElement | null>;
    const { result } = renderHook(() => useAutoScroll(ref));
    // 上滚到阅读位置：r2 顶在视口顶端。
    layout.heights.set("r1", 600);
    layout.heights.set("r3", 400);
    container.scrollTop = 600;
    act(() => {
      fireEvent.scroll(container);
    });
    const before = offsetOf(second);
    expect(Math.abs(before)).toBeLessThanOrEqual(ROW_TOLERANCE);

    // 上方行变高（相当于虚拟测高），父组件没有重渲染：只有校正能把它拉回来。
    layout.heights.set("r1", 900);
    expect(offsetOf(second)).toBeGreaterThan(100);
    act(() => {
      result.current.contentResized();
    });
    expect(Math.abs(offsetOf(second) - before)).toBeLessThanOrEqual(ROW_TOLERANCE);
  } finally {
    container.remove();
  }
});

it("每行暴露稳定标识，展开的过程子行带所属摘要", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(3)} />);
  expect(rowById("u0")).not.toBeNull();
  expect(rowById("process-turn0")).not.toBeNull();
  expect(rowById("a0")).not.toBeNull();
  expect(rowById("process-turn0")).not.toHaveAttribute("data-chat-parent-id");

  act(() => {
    fireEvent.click(screen.getAllByRole("button", { name: /执行过程/ })[0]!);
  });
  const child = rowById("process-turn0:tool0");
  expect(child).not.toBeNull();
  expect(child).toHaveAttribute("data-chat-parent-id", "process-turn0");
});

it.each(["模型移除目标", "回到底部"])("虚拟锚点等待挂载时%s可以恢复滚动捕获", (cancel) => {
  const container = document.createElement("div");
  container.dataset.testid = "chat-scroll";
  document.body.append(container);
  const makeRow = (id: string, parentId?: string) => {
    const row = document.createElement("div");
    row.dataset.chatRowId = id;
    if (parentId !== undefined) row.dataset.chatParentId = parentId;
    return row;
  };
  const summary = makeRow("summary");
  const child = makeRow("child", "summary");
  const tail = makeRow("tail");
  container.append(summary, child, tail);
  layout.heights.set("summary", 100);
  layout.heights.set("tail", 900);
  const model = new Set(["summary", "child", "tail"]);
  const revealRow = vi.fn((id: string) => model.has(id));
  try {
    const ref = { current: container };
    const options = { revealRow, hasRow: (id: string) => model.has(id) };
    const { result, rerender } = renderHook(() => useAutoScroll(ref, [], options));
    const scroll = (top: number) => {
      container.scrollTop = top;
      act(() => { fireEvent.scroll(container); });
    };
    scroll(110);
    child.remove();
    act(() => result.current.contentResized());
    expect(revealRow).toHaveBeenCalledWith("child");

    if (cancel === "模型移除目标") {
      model.delete("child");
      rerender();
      expect(Math.abs(offsetOf(summary))).toBe(0);
      fireEvent.wheel(container, { deltaY: 600 });
      scroll(600);
      expect(result.current.atBottom).toBe(true);
    } else {
      act(() => result.current.scrollToBottom());
      expect(result.current.atBottom).toBe(true);
    }
    scroll(130);
    expect(result.current.atBottom).toBe(false);
    layout.heights.set("summary", 180);
    act(() => result.current.contentResized());
    expect(offsetOf(tail)).toBe(-30);
  } finally {
    container.remove();
  }
});

it("ChatView 重挂后执行过程与工具卡都保持展开", () => {
  const entries = conversation(3);
  const view = <ChatView sessionId="s1" expectedSessionId="s1" entries={entries} />;
  const summary = () => within(rowById("process-turn0")!).getByRole("button", { name: /执行过程/ });
  const tool = () => rowById("process-turn0:tool0")!.querySelector("details")!;
  const { unmount } = render(view);
  fireEvent.click(summary());
  fireEvent.click(tool().querySelector("summary")!);
  expect(summary()).toHaveAttribute("aria-expanded", "true");
  expect(tool()).toHaveAttribute("open");

  unmount();
  expect(rowById("process-turn0")).toBeNull();
  expect(rowById("process-turn0:tool0")).toBeNull();
  render(view);
  expect(summary()).toHaveAttribute("aria-expanded", "true");
  expect(tool()).toHaveAttribute("open");
});

it("虚拟摘要回落后的迟到滚动保留锚点，夹到底部后继续跟随", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  container.dataset.testid = "chat-scroll";
  document.body.append(container);
  const row = (id: string, height: number, parent?: string) => {
    const element = document.createElement("div");
    element.dataset.chatRowId = id;
    if (parent !== undefined) element.dataset.chatParentId = parent;
    layout.heights.set(id, height);
    return element;
  };
  const head = row("head", 700);
  const summary = row("summary", 100);
  const child = row("child", 600, "summary");
  const tail = row("tail", 500);
  container.append(head, child, tail);
  const hasRow = (id: string) => id !== "child";
  const revealRow = vi.fn((id: string) => id === "summary");
  try {
    const { result } = renderHook(() => useAutoScroll({ current: container }, [], { hasRow, revealRow }));
    container.scrollTop = 720;
    act(() => { fireEvent.scroll(container); });
    child.remove();
    act(() => result.current.contentResized());
    expect(revealRow).toHaveBeenCalledWith("summary");
    container.insertBefore(summary, tail);
    act(() => result.current.contentResized());
    expect(offsetOf(summary)).toBe(0);
    // 摘要刚挂载，测高与旧位置的 scroll 事件接踵而来。
    layout.heights.set("head", 740);
    container.scrollTop = 500;
    act(() => { fireEvent.scroll(container); vi.advanceTimersByTime(80); });
    expect(offsetOf(summary)).toBe(0);
    expect(result.current.atBottom).toBe(false);
    layout.heights.set("tail", 200);
    container.scrollTop = 620;
    act(() => result.current.contentResized());
    expect(offsetOf(summary)).toBe(100);
    expect(rowIntersectsViewport(summary)).toBe(true);
    // 正文在下一次复核帧前增长，且程序化滚动的 scroll 事件也可能刚刚送达。
    act(() => { fireEvent.scroll(container); });
    layout.heights.set("tail", 600);
    const final = row("final", 80);
    container.append(final);
    act(() => result.current.contentResized());
    expect(rowIntersectsViewport(final)).toBe(true);
    expect(result.current.atBottom).toBe(true);
    expect(container.scrollHeight - container.clientHeight - container.scrollTop).toBe(0);
  } finally {
    container.remove();
    vi.useRealTimers();
  }
});

it("重建替换过程子行的 id 后，继续以可识别的新子行为阅读锚点", () => {
  const original = conversation(8);
  const rebuilt = original.map((entry) => entry.turnId === "turn0" || entry.id === "turn0"
    ? { ...entry, id: `saved-${entry.id}`, ...(entry.turnId ? { turnId: `saved-${entry.turnId}` } : {}) }
    : entry);
  const view = (entries: ChatEntry[], rebuiltRowIds?: ReadonlyMap<string, string>) => (
    <ChatView sessionId="rebuild" expectedSessionId="rebuild" entries={entries} rebuiltRowIds={rebuiltRowIds} />
  );
  const { rerender } = render(view(original));
  fireEvent.click(screen.getAllByRole("button", { name: /执行过程/ })[0]!);
  scrollTo(120);
  expect(firstVisibleRow()).toHaveAttribute("data-chat-row-id", "process-turn0:tool0");
  const before = offsetOf(firstVisibleRow());
  act(() => {
    setChatDisclosure("rebuild", "process-saved-turn0", true);
    layout.heights.set("saved-u0", 150);
    rerender(view(rebuilt, new Map([
      ["process-turn0", "process-saved-turn0"],
      ["process-turn0:tool0", "process-saved-turn0:saved-tool0"],
    ])));
  });
  expect(firstVisibleRow()).toHaveAttribute("data-chat-row-id", "process-saved-turn0:saved-tool0");
  expect(offsetOf(firstVisibleRow())).toBe(before);
});

it("虚拟 reveal 估算到底但目标未挂载，实测增高后仍对齐原锚点", () => {
  const container = document.createElement("div");
  container.dataset.testid = "chat-scroll";
  document.body.append(container);
  const row = (id: string, height: number) => {
    const element = document.createElement("div");
    element.dataset.chatRowId = id;
    layout.heights.set(id, height);
    return element;
  };
  const head = row("head", 700);
  const anchor = row("anchor", 100);
  const tail = row("tail", 650);
  container.append(head, anchor, tail);
  const revealRow = vi.fn((id: string) => {
    expect(id).toBe("anchor");
    expect(anchor.isConnected).toBe(false);
    container.scrollTop = 720;
    return true;
  });
  try {
    const ref = { current: container };
    const { result } = renderHook(() => useAutoScroll(ref, [], { revealRow }));
    container.scrollTop = 720;
    act(() => { fireEvent.scroll(container); });
    const before = offsetOf(anchor);
    expect(before).toBe(-20);
    anchor.remove();
    layout.heights.set("tail", 400);
    act(() => result.current.contentResized());
    expect(revealRow).toHaveBeenCalledTimes(1);
    expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight);
    act(() => { fireEvent.scroll(container); });
    expect(anchor.isConnected).toBe(false);

    layout.heights.set("head", 760);
    layout.heights.set("tail", 650);
    container.insertBefore(anchor, tail);
    act(() => result.current.contentResized());
    expect(offsetOf(anchor)).toBe(before);
    expect(result.current.atBottom).toBe(false);
  } finally {
    container.remove();
  }
});
