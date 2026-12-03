// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { RefObject } from "react";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChatEntry } from "@shared/session.js";
import { VirtualEntries } from "../../client/src/core/ui/VirtualEntries.js";
import { projectChatRows } from "../../client/src/core/chat-rows.js";
import { ChatView } from "../../client/src/desktop/ChatView.js";
import { resetChatDisclosure, setChatDisclosure } from "../../client/src/core/chat-disclosure.js";
import { useAutoScroll } from "../../client/src/core/hooks/useAutoScroll.js";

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
  viewport: number;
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
    if (isScroller(this)) return makeRect(0, layout.viewport);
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
      const max = Math.max(0, contentHeight(this) - layout.viewport);
      scrollOffsets.set(this, Math.max(0, Math.min(value, max)));
    },
  });
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      if (isScroller(this)) return Math.max(contentHeight(this), layout.viewport);
      return nativeScrollHeight.get!.call(this);
    },
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      if (isScroller(this)) return layout.viewport;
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
  layout = { heights: new Map(), viewport: VIEWPORT_HEIGHT };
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
    act(() => result.current.windowChanged());
    expect(offsetOf(anchor)).toBe(before);
    expect(result.current.atBottom).toBe(false);
  } finally {
    container.remove();
  }
});

function touchContact(target: HTMLElement, id = 1) {
  const contact = { identifier: id, target, clientX: 50, clientY: 100 };
  return {
    start: () => fireEvent.touchStart(target, { touches: [contact], changedTouches: [contact] }),
    end: (cancel = false) => fireEvent[cancel ? "touchCancel" : "touchEnd"](target, {
      touches: [], changedTouches: [contact],
    }),
  };
}

it("触屏接触时，流式追加与视口变化不会在开始拖动前钉底", () => {
  let viewportChanged: ResizeObserverCallback | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { viewportChanged = callback; }
    observe() {}
    disconnect() {}
  });
  try {
    const view = (count: number) => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(count)} />;
    const { rerender } = render(view(20));
    const feed = screen.getByTestId("chat-scroll");
    const touch = touchContact(feed);
    const bottom = feed.scrollTop;
    touch.start();
    rerender(view(22));
    expect.soft(feed.scrollTop).toBe(bottom);
    layout.viewport = 280;
    act(() => viewportChanged?.([], {} as ResizeObserver));
    expect(feed.scrollTop).toBe(bottom);
    scrollTo(bottom - 16);
    touch.end();
    fireEvent(feed, new Event("scrollend"));
    expect(screen.getByRole("button", { name: "回到底部" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
    expect(feed.scrollHeight - feed.clientHeight - feed.scrollTop).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ["直接取消", 720, 840, 896],
  ["取消后重触", 720, 840, 896],
  ["手指移动但对话未滚动", 720, 840, 896],
  ["视口夹位后取消", 600, 840, 896],
  ["视口夹位后继续上滚", 560, 560, 560],
  ["视口夹位事件迟到后取消", 600, 840, 896],
  ["视口夹位事件迟到且触点先看到夹位", 600, 840, 896],
  ["视口夹位事件迟到且合并真实上滚", 560, 560, 560],
  ["视口夹位事件迟到且夹位前已上滚", 600, 600, 600],
  ["视口夹位事件迟到且取消先看到上滚", 600, 600, 600],
  ["视口夹位事件迟到且取消只看到夹位", 600, 840, 896],
] as const)("%s时按实际滚动决定是否继续贴底", (scenario, beforeSettle, afterSettle, afterAppend) => {
  vi.useFakeTimers();
  let viewportChanged: ResizeObserverCallback | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { viewportChanged = callback; }
    observe() {}
    disconnect() {}
  });
  try {
    const view = (count: number) => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(count)} />;
    const { rerender } = render(view(20));
    const feed = screen.getByTestId("chat-scroll");
    const touch = touchContact(feed);
    expect(feed.scrollTop).toBe(720);
    touch.start();
    const delayed = scenario.startsWith("视口夹位事件迟到");
    const move = () => fireEvent.touchMove(feed, { changedTouches: [{ identifier: 1, clientX: 50, clientY: 180 }] });
    const cancelBeforeClamp = scenario === "视口夹位事件迟到且取消先看到上滚";
    const cancelAtClamp = scenario === "视口夹位事件迟到且取消只看到夹位";
    if (cancelBeforeClamp) {
      move();
      scrollOffsets.set(feed, 640);
      expect(feed.scrollTop).toBe(640);
      // 最后一次 touchmove 早于原生位移，只有 touchcancel 能在夹位前读到它。
      touch.end(true);
    }
    if (scenario === "视口夹位事件迟到且夹位前已上滚") {
      // touchmove 能先读到原生位移，scroll 仍排队等待派发。
      scrollOffsets.set(feed, 640);
      move();
      expect(feed.scrollTop).toBe(640);
    }
    if (scenario.startsWith("视口夹位")) {
      layout.viewport = 520;
      // 模拟浏览器夹位，分别覆盖 scroll 先到和视口恢复后才到两种顺序。
      scrollOffsets.set(feed, feed.scrollHeight - feed.clientHeight);
      expect(feed.scrollTop).toBe(600);
      if (scenario === "视口夹位事件迟到且触点先看到夹位") move();
      if (cancelAtClamp) touch.end(true);
      if (!delayed) fireEvent.scroll(feed);
      act(() => viewportChanged?.([], {} as ResizeObserver));
      if (scenario === "视口夹位后继续上滚") scrollTo(560);
    }
    layout.viewport = 280;
    act(() => viewportChanged?.([], {} as ResizeObserver));
    if (delayed) {
      expect(feed.scrollHeight - feed.clientHeight).toBe(840);
      expect(feed.scrollTop).toBe(600);
      if (scenario === "视口夹位事件迟到且合并真实上滚") scrollOffsets.set(feed, 560);
      fireEvent.scroll(feed);
    }
    expect(feed.scrollTop).toBe(beforeSettle);
    if (scenario === "手指移动但对话未滚动") {
      fireEvent.touchMove(feed, { changedTouches: [{ identifier: 1, clientX: 80, clientY: 100 }] });
    }
    if (!cancelBeforeClamp && !cancelAtClamp) touch.end(true);
    expect(feed.scrollTop).toBe(beforeSettle);
    if (scenario === "取消后重触") {
      act(() => vi.advanceTimersByTime(60));
      const second = touchContact(feed, 2);
      second.start();
      second.end();
      // 超过第一次取消的期限，但第二次抬手后尚未安静 160ms。
      act(() => vi.advanceTimersByTime(120));
      expect(feed.scrollTop).toBe(720);
    }
    act(() => vi.advanceTimersByTime(300));
    expect.soft(feed.scrollTop).toBe(afterSettle);
    expect.soft(screen.queryByRole("button", { name: "回到底部" }) === null)
      .toBe(afterSettle === feed.scrollHeight - feed.clientHeight);
    rerender(view(21));
    expect(feed.scrollTop).toBe(afterAppend);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("触屏拖动取消后，安静期从最后一次惯性滚动算起，随后保持新的阅读锚点", () => {
  vi.useFakeTimers();
  try {
    const view = () => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(30)} />;
    const { rerender } = render(view());
    const feed = screen.getByTestId("chat-scroll");
    scrollTo(500);
    const touch = touchContact(rowById("e10")!);
    touch.start();
    // 浏览器可先取消触点，再发送原生滚动事件。
    touch.end(true);
    for (const top of [560, 590, 620, 650, 680, 710]) {
      act(() => vi.advanceTimersByTime(50));
      scrollTo(top);
    }
    layout.heights.set("e1", 100);
    rerender(view());
    expect(feed.scrollTop).toBe(710);
    act(() => vi.advanceTimersByTime(300));
    const anchor = firstVisibleRow();
    const offset = offsetOf(anchor);
    layout.heights.set("e1", 140);
    rerender(view());
    expect(feed.scrollTop).toBe(750);
    expect(offsetOf(anchor)).toBe(offset);
  } finally {
    vi.useRealTimers();
  }
});

it("滚动后的静止重触仍从实际阅读位置重新捕获锚点", () => {
  vi.useFakeTimers();
  try {
    const view = (count: number) => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(count)} />;
    const { rerender } = render(view(20));
    const feed = screen.getByTestId("chat-scroll");
    const first = touchContact(feed);
    first.start();
    scrollTo(500);
    rerender(view(21));
    first.end();
    act(() => vi.advanceTimersByTime(60));
    const second = touchContact(feed, 2);
    second.start();
    second.end();
    fireEvent(feed, new Event("scrollend"));
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    expect(feed.scrollTop).toBe(500);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeVisible();
    const anchor = firstVisibleRow();
    const offset = offsetOf(anchor);
    layout.heights.set("e1", 96);
    rerender(view(21));
    expect(feed.scrollTop).toBe(540);
    expect(offsetOf(anchor)).toBe(offset);
  } finally {
    vi.useRealTimers();
  }
});

it("重新触摸并反向拖动时，前一次惯性收尾不能抢走当前手势", () => {
  vi.useFakeTimers();
  try {
    const view = () => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(30)} />;
    const { rerender } = render(view());
    const feed = screen.getByTestId("chat-scroll");
    scrollTo(410);
    const first = touchContact(feed);
    first.start();
    scrollTo(520);
    first.end();
    act(() => vi.advanceTimersByTime(60));
    const second = touchContact(feed, 2);
    second.start();
    scrollTo(460);
    fireEvent(feed, new Event("scrollend"));
    act(() => vi.advanceTimersByTime(300));
    layout.heights.set("e1", 90);
    rerender(view());
    expect(feed.scrollTop).toBe(460);
    second.end();
    fireEvent(feed, new Event("scrollend"));
    const anchor = firstVisibleRow();
    const offset = offsetOf(anchor);
    layout.heights.set("e1", 130);
    rerender(view());
    expect(offsetOf(anchor)).toBe(offset);
  } finally {
    vi.useRealTimers();
  }
});

it("触屏安静期卸载后清除待执行工作，新会话正常贴底", () => {
  vi.useFakeTimers();
  try {
    const oldView = render(<ChatView sessionId="old" expectedSessionId="old" entries={makeEntries(20)} />);
    const oldFeed = screen.getByTestId("chat-scroll");
    scrollTo(150);
    const touch = touchContact(oldFeed);
    touch.start();
    scrollTo(200);
    touch.end(true);
    oldView.unmount();
    expect(vi.getTimerCount()).toBe(0);
    render(<ChatView sessionId="new" expectedSessionId="new" entries={makeEntries(22)} />);
    const feed = screen.getByTestId("chat-scroll");
    act(() => vi.advanceTimersByTime(300));
    expect(oldFeed.scrollTop).toBe(200);
    expect(feed.scrollTop).toBe(feed.scrollHeight - feed.clientHeight);
  } finally {
    vi.useRealTimers();
  }
});

it("轻触折叠仍会把阅读锚点对齐到过程摘要", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={conversation(10)} />);
  const summary = rowById("process-turn0")!;
  const toggle = within(summary).getByRole("button", { name: /执行过程/ });
  fireEvent.click(toggle);
  scrollTo(120);
  expect(firstVisibleRow()).toHaveAttribute("data-chat-parent-id", "process-turn0");
  const tap = touchContact(toggle);
  tap.start();
  tap.end();
  fireEvent.click(toggle);
  expect(offsetOf(summary)).toBe(0);
});


it("没有布局变化的轻触不改变容差内的滚动位置", () => {
  render(<ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(20)} />);
  const feed = screen.getByTestId("chat-scroll");
  scrollTo(feed.scrollHeight - feed.clientHeight - 16);
  const before = feed.scrollTop;
  const tap = touchContact(feed);
  tap.start();
  tap.end();
  expect(feed.scrollTop).toBe(before);
});

it("触屏原目标已卸载时仍能收尾并捕获实际可见行", () => {
  vi.useFakeTimers();
  try {
    const view = () => <ChatView sessionId="s1" expectedSessionId="s1" entries={makeEntries(30)} />;
    const { rerender } = render(view());
    const feed = screen.getByTestId("chat-scroll");
    scrollTo(500);
    const target = document.createElement("span");
    firstVisibleRow().append(target);
    const touch = touchContact(target);
    touch.start();
    scrollTo(660);
    target.remove();
    touch.end();
    fireEvent(feed, new Event("scrollend"));
    const reading = firstVisibleRow();
    const offset = offsetOf(reading);
    layout.heights.set("e1", 100);
    rerender(view());
    expect(feed.scrollTop).toBe(704);
    expect(offsetOf(reading)).toBe(offset);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["拖动", "惯性"])("触屏%s跨过虚拟化门槛时延迟切换且不写入偏移", (phase) => {
  vi.useFakeTimers();
  try {
    const entries = makeEntries(201);
    for (const entry of entries) layout.heights.set(entry.id, 96);
    const view = (count: number) => <ChatView sessionId="s1" expectedSessionId="s1" entries={entries.slice(0, count)} />;
    const { rerender } = render(view(200));
    const feed = screen.getByTestId("chat-scroll");
    Object.defineProperty(feed, "offsetHeight", { configurable: true, value: VIEWPORT_HEIGHT });
    scrollTo(3600);
    const touch = touchContact(feed);
    touch.start();
    scrollTo(3840);
    if (phase === "惯性") touch.end();

    // jsdom 不实现 scrollTo，沿用夹位模型，同时分别记录两种 JS 写入。
    const writes: Array<[string, number]> = [];
    const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    Object.defineProperty(feed, "scrollTop", {
      configurable: true,
      get: () => scrollTop.get!.call(feed),
      set: (top: number) => {
        writes.push(["scrollTop", top]);
        scrollTop.set!.call(feed, top);
      },
    });
    Object.defineProperty(feed, "scrollTo", {
      configurable: true,
      value: ({ top }: ScrollToOptions) => {
        if (top === undefined) return;
        writes.push(["scrollTo", top]);
        scrollTop.set!.call(feed, top);
      },
    });

    rerender(view(201));
    expect(screen.getByTestId("chat-entries")).toBeInTheDocument();
    expect(screen.getByText("消息 201")).toBeInTheDocument();
    expect(firstVisibleRow()).toHaveAttribute("data-chat-row-id", "e41");
    expect.soft(writes).toEqual([]);
    expect.soft(feed.scrollTop).toBe(3840);

    if (phase === "拖动") touch.end();
    act(() => vi.advanceTimersByTime(100));
    scrollOffsets.set(feed, 4000);
    fireEvent.scroll(feed);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByTestId("chat-entries")).toBeInTheDocument();
    expect.soft(writes).toEqual([]);
    expect(feed.scrollTop).toBe(4000);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByTestId("virtual-entries")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("虚拟列表只迁移挂载窗口时不请求阅读位置校正", () => {
  const feed = document.createElement("div");
  feed.dataset.testid = "chat-scroll";
  Object.defineProperty(feed, "offsetHeight", { configurable: true, value: VIEWPORT_HEIGHT });
  document.body.append(feed);
  const entries = makeEntries(220);
  // 等于虚拟列表的估算高，首次测量新挂载的行不会改变任何几何。
  for (const entry of entries) layout.heights.set(entry.id, 96);
  const expanded = new Set<string>();
  const onContentResize = vi.fn();
  const view = render(<VirtualEntries rows={projectChatRows(entries, expanded)} expanded={expanded}
    onToggle={() => {}} scrollRef={{ current: feed }} onContentResize={onContentResize} />, { container: feed });
  try {
    expect(feed.querySelector('[data-chat-row-id="e1"]')).not.toBeNull();
    const total = feed.scrollHeight;
    onContentResize.mockClear();
    scrollTo(3840);
    expect(feed.querySelector('[data-chat-row-id="e1"]')).toBeNull();
    expect(feed.querySelector('[data-chat-row-id="e41"]')).not.toBeNull();
    expect(feed.scrollHeight).toBe(total);
    expect(onContentResize).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    feed.remove();
  }
});
