import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/** 距底小于该值视为“贴底”。 */
export const BOTTOM_THRESHOLD = 24;

/** 小于该值的偏移差不再回写滚动位置，避免亚像素抖动。 */
const ANCHOR_EPSILON = 0.5;

// 兼容没有 scrollend 或取消后没有派发 scrollend 的浏览器。
const TOUCH_QUIET_MS = 160;
const TOUCH_MOVE_THRESHOLD = 8;

export interface AutoScrollOptions {
  /** 检查尚未挂载的目标是否仍在当前行模型中。 */
  hasRow?(id: string): boolean;
  /**
   * 按稳定 id 请求把行挂载到视口内（虚拟列表用它按索引滚动）。
   * 返回 false 表示行模型里已经没有这一行。
   */
  revealRow?(id: string): boolean;
  cancelReveal?(): void;
  rebuiltRowIds?: ReadonlyMap<string, string>;
}

export interface AutoScrollResult {
  /** 当前视口是否贴底。 */
  atBottom: boolean;
  /** 强制滚到底部，并恢复自动贴底。 */
  scrollToBottom(): void;
  /** 内容几何变化后调用：贴底时重新钉住底部，阅读态按锚点校正。 */
  contentResized(): void;
  /** 窗口迁移只用于完成已经请求挂载的锚点。 */
  windowChanged(): void;
  /** 触屏持有滚动时保留当前列表布局。 */
  touchScrolling: boolean;
  /** 虚拟列表写入前同步检查触屏是否仍持有滚动。 */
  isTouchScrolling(): boolean;
}

/**
 * 阅读锚点：用户上滚后以首个可见行为锚点，记录它在视口里的偏移。
 * 行被展开或收起时子行带 `data-chat-parent-id`，锚点丢失后回落到所属摘要。
 */
interface ScrollAnchor {
  id: string;
  /** 行顶相对滚动容器顶部的距离，可为负（被顶部裁掉一部分）。 */
  offset: number;
  parentId: string | null;
}

function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function rowElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-chat-row-id]"));
}

function findRow(container: HTMLElement, id: string): HTMLElement | null {
  for (const row of rowElements(container)) {
    if (row.dataset.chatRowId === id) return row;
  }
  return null;
}

function offsetWithin(container: HTMLElement, row: HTMLElement): number {
  return row.getBoundingClientRect().top - container.getBoundingClientRect().top;
}

function scrollBy(container: HTMLElement, delta: number): void {
  if (Math.abs(delta) <= ANCHOR_EPSILON) return;
  container.scrollTop += delta;
}

/**
 * 首个与视口真实相交的行：包含被视口顶端裁掉一部分的那一行。
 *
 * 只认真正与视口相交的行：滚动位置刚被改过时，DOM 里还是上一帧的窗口
 * （整屏行都在视口下方或上方），这时取到的“第一行”其实离视口很远，
 * 会被当成锚点再按 id 挂载，把刚滚到的位置又拉回去。
 */
function captureAnchor(container: HTMLElement): ScrollAnchor | null {
  const viewport = container.getBoundingClientRect();
  for (const row of rowElements(container)) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewport.top) continue;
    if (rect.top >= viewport.bottom) break;
    return {
      id: row.dataset.chatRowId ?? "",
      offset: offsetWithin(container, row),
      parentId: row.dataset.chatParentId ?? null,
    };
  }
  return null;
}

/**
 * 把锚点行放回记录时的视口偏移。
 *
 * 行还在时按几何差补偿：上方行高变化、列表测高、视口高度变化都走这一条。
 * 行被收起时回落到所属摘要并对齐到视口顶端，避免视口停在被删掉的内容上。
 * 两者都没挂载（虚拟列表滚出了窗口）时按稳定 id 请求挂载，下一轮再对齐。
 */
function alignAnchor(
  container: HTMLElement,
  anchor: ScrollAnchor,
  revealRow: ((id: string) => boolean) | undefined,
): { anchor: ScrollAnchor; measured: boolean } | null {
  const row = findRow(container, anchor.id);
  if (row !== null) {
    scrollBy(container, offsetWithin(container, row) - anchor.offset);
    return { anchor, measured: true };
  }
  // 行还在行模型里、只是没挂载：请求挂载后按原偏移对齐。
  if (revealRow?.(anchor.id) === true) return { anchor, measured: false };
  if (anchor.parentId === null) return null;
  const fallback = { id: anchor.parentId, offset: 0, parentId: null };
  const parent = findRow(container, fallback.id);
  if (parent !== null) {
    scrollBy(container, offsetWithin(container, parent));
    return { anchor: fallback, measured: true };
  }
  if (revealRow?.(fallback.id) === true) {
    return { anchor: fallback, measured: false };
  }
  return null;
}

interface TouchGesture {
  node: HTMLElement;
  contacts: Map<number, { x: number; y: number }>;
  listeners: AbortController;
  waitAfterRelease: boolean;
  scroll: "none" | "observed" | "currentEvent";
  lastTop: number;
  needsCorrection: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function observeTouchOffset(gesture: TouchGesture, source: "geometry" | "scroll" | "touch"): void {
  const { node, lastTop } = gesture;
  const top = node.scrollTop;
  if (top === lastTop) return;
  const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
  // 越界旧偏移被夹到新底部时立即记录，避免 scroll 迟到时滚动范围已扩大。
  // 高度取整与 scrollTop 之间可能有亚像素差。
  if (lastTop > maxTop && top < lastTop && Math.abs(top - maxTop) <= 1) {
    gesture.needsCorrection = true;
  } else if (source === "geometry") {
    // 几何通知只确认夹位。
    return;
  } else if (source === "touch") {
    // 先保留夹位可能覆盖的位移，偏移仍交给随后到达的 scroll 确认。
    if (gesture.scroll === "none" && top >= 0 && top <= maxTop) gesture.scroll = "observed";
    return;
  } else {
    gesture.scroll = "currentEvent";
  }
  gesture.lastTop = top;
}

/**
 * 会话滚动区跟随逻辑。
 *
 * - 初始与内容变化时，如果用户仍在底部则自动贴底；
 * - 用户上滚后停止自动滚动，改为保持首个可见行及其视口偏移；
 * - `deps` 变化代表新内容到达（长度/文本/会话切换）。
 */
export function useAutoScroll<T extends HTMLElement>(
  ref: RefObject<T | null>,
  deps: readonly unknown[] = [],
  options: AutoScrollOptions = {},
): AutoScrollResult {
  const [atBottom, setAtBottom] = useState(true);
  const [touchScrolling, setTouchScrolling] = useState(false);
  const atBottomRef = useRef(true);
  const attachedRef = useRef<T | null>(null);
  const touchRef = useRef<TouchGesture | null>(null);
  const isTouchScrolling = useCallback(() => touchRef.current !== null, []);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const resizeRef = useRef<{ node: T; observer: ResizeObserver } | null>(null);
  // 最近一次看到的滚动高度：贴底时只有内容变高才重新钉底，避免顶掉用户的滚动。
  const heightRef = useRef(0);
  // 逐帧复核的句柄与剩余次数：虚拟列表的测高补偿在 React 渲染之外、延迟一帧发生，
  // 对齐后要再核对几帧，直到位置稳定。
  const verifyRef = useRef<number | null>(null);
  const verifyBudgetRef = useRef(0);
  // 对齐写入的 scroll 事件保留原锚点。不同位置的滚动会重新捕获。
  const alignedTopRef = useRef<number | null>(null);
  // 为挂载锚点而发起的程序化滚动会触发 scroll 事件：在目标行挂载之前，
  // 这些事件都不算用户滚动，避免把刚请求的锚点又换成别的行。
  const revealPendingRef = useRef<string | null>(null);
  // 虚拟列表重渲染不会带着父组件一起重渲染，回调里读最新的 options。
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const pinBottom = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
    heightRef.current = element.scrollHeight;
    const next = distanceFromBottom(element) < BOTTOM_THRESHOLD;
    atBottomRef.current = next;
    setAtBottom(next);
  }, [ref]);

  const cancelVerify = useCallback(() => {
    if (verifyRef.current !== null) cancelAnimationFrame(verifyRef.current);
    verifyRef.current = null;
    verifyBudgetRef.current = 0;
    alignedTopRef.current = null;
  }, []);

  const capturePosition = useCallback((element: T) => {
    const next = distanceFromBottom(element) < BOTTOM_THRESHOLD;
    atBottomRef.current = next;
    setAtBottom(next);
    anchorRef.current = next ? null : captureAnchor(element);
    heightRef.current = element.scrollHeight;
  }, []);

  const clearTouch = useCallback(() => {
    const gesture = touchRef.current;
    touchRef.current = null;
    if (gesture === null) return;
    gesture.listeners.abort();
    if (gesture.timer !== null) clearTimeout(gesture.timer);
  }, []);

  const cancelCorrection = useCallback(() => {
    optionsRef.current.cancelReveal?.();
    revealPendingRef.current = null;
    cancelVerify();
  }, [cancelVerify]);

  const scrollToBottom = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    clearTouch();
    setTouchScrolling(false);
    cancelCorrection();
    anchorRef.current = null;
    pinBottom();
  }, [cancelCorrection, clearTouch, pinBottom, ref]);

  const align = useCallback(() => {
    const element = ref.current;
    const anchor = anchorRef.current;
    if (element === null || touchRef.current !== null || anchor === null) return;
    const { hasRow, revealRow, cancelReveal, rebuiltRowIds } = optionsRef.current;
    const resolveId = (id: string) => hasRow?.(id) === false ? rebuiltRowIds?.get(id) ?? id : id;
    const target = { ...anchor, id: resolveId(anchor.id), parentId: anchor.parentId === null ? null : resolveId(anchor.parentId) };
    const pending = revealPendingRef.current;
    if (pending === target.id && hasRow?.(pending) !== false && findRow(element, pending) === null) return;
    if (pending !== null) cancelReveal?.();
    const before = element.scrollTop;
    const next = alignAnchor(element, target, (id) => hasRow?.(id) !== false && revealRow?.(id) === true);
    revealPendingRef.current = next?.measured === false ? next.anchor.id : null;
    anchorRef.current = next?.anchor ?? null;
    // 只有实测对齐后的夹位才能恢复贴底。估算定位只负责挂载目标。
    if (next?.measured === true && distanceFromBottom(element) < BOTTOM_THRESHOLD) {
      cancelCorrection();
      anchorRef.current = null;
      pinBottom();
    }
    if (element.scrollTop !== before) alignedTopRef.current = element.scrollTop;
  }, [cancelCorrection, pinBottom, ref]);

  // 固定预算复核，防止测高之后延迟提交的滚动补偿覆盖第一次对齐。
  const verifyAnchor = useCallback(() => {
    if (anchorRef.current === null || typeof requestAnimationFrame === "undefined") return;
    verifyBudgetRef.current = 4;
    if (verifyRef.current !== null) return;
    const verify = () => {
      verifyRef.current = null;
      align();
      if (--verifyBudgetRef.current > 0 && anchorRef.current !== null) {
        verifyRef.current = requestAnimationFrame(verify);
      }
    };
    verifyRef.current = requestAnimationFrame(verify);
  }, [align]);

  const contentResized = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    const gesture = touchRef.current;
    if (gesture !== null) {
      if (gesture.node === element) observeTouchOffset(gesture, "geometry");
      gesture.needsCorrection = true;
      return;
    }
    if (atBottomRef.current) {
      pinBottom();
      return;
    }
    align();
    verifyAnchor();
  }, [align, pinBottom, ref, verifyAnchor]);

  const windowChanged = useCallback(() => {
    const pending = revealPendingRef.current;
    const element = ref.current;
    if (pending !== null && element !== null && findRow(element, pending) !== null) contentResized();
  }, [contentResized, ref]);

  const finishTouch = useCallback((gesture: TouchGesture) => {
    const element = ref.current;
    if (touchRef.current !== gesture || gesture.contacts.size > 0 || element === null
      || element !== gesture.node || element !== attachedRef.current) return;
    clearTouch();
    if (gesture.scroll === "none") {
      // 对话没有滚动时，保留接触前的锚点或贴底状态。
      if (gesture.needsCorrection) contentResized();
    } else {
      capturePosition(element);
    }
    setTouchScrolling(false);
  }, [capturePosition, clearTouch, contentResized, ref]);

  const waitForTouchQuiet = useCallback((gesture: TouchGesture) => {
    if (gesture.contacts.size > 0) return;
    if (gesture.timer !== null) clearTimeout(gesture.timer);
    gesture.timer = setTimeout(() => finishTouch(gesture), TOUCH_QUIET_MS);
  }, [finishTouch]);

  const update = useCallback(() => {
    const element = ref.current;
    if (element === null || element !== attachedRef.current) return;
    const gesture = touchRef.current;
    if (gesture?.node === element) {
      observeTouchOffset(gesture, "scroll");
      waitForTouchQuiet(gesture);
      return;
    }
    if (revealPendingRef.current !== null || verifyRef.current !== null) return;
    if (alignedTopRef.current === element.scrollTop) {
      alignedTopRef.current = null;
      return;
    }
    cancelVerify();
    capturePosition(element);
  }, [cancelVerify, capturePosition, ref, waitForTouchQuiet]);

  const trackTouch = useCallback((input: Event) => {
    const event = input as TouchEvent;
    const gesture = touchRef.current;
    if (gesture === null || ref.current !== gesture.node) return;
    if (event.type === "touchmove") {
      observeTouchOffset(gesture, "touch");
      for (const contact of Array.from(event.changedTouches)) {
        const start = gesture.contacts.get(contact.identifier);
        if (start && Math.hypot(contact.clientX - start.x, contact.clientY - start.y) >= TOUCH_MOVE_THRESHOLD) {
          gesture.waitAfterRelease = true;
        }
      }
      return;
    }
    let ended = false;
    for (const contact of Array.from(event.changedTouches)) {
      ended = gesture.contacts.delete(contact.identifier) || ended;
    }
    if (!ended || gesture.contacts.size > 0) return;
    // scroll 可能仍在排队，先保留随后可能被布局夹位覆盖的位移。
    observeTouchOffset(gesture, "touch");
    if (event.type === "touchend" && !gesture.waitAfterRelease && gesture.scroll === "none") {
      finishTouch(gesture);
    } else {
      waitForTouchQuiet(gesture);
    }
  }, [finishTouch, ref, waitForTouchQuiet]);

  const touchStarted = useCallback((input: Event) => {
    const event = input as TouchEvent;
    const element = ref.current;
    const target = event.target;
    if (element === null || element !== event.currentTarget || target === null) return;
    let gesture = touchRef.current;
    if (gesture === null || gesture.contacts.size === 0) {
      const previous = gesture;
      clearTouch();
      cancelCorrection();
      // 重触时另起安静期，保留这一串触摸中的实际滚动和待补偿的布局变化。
      gesture = {
        node: element,
        contacts: new Map(),
        listeners: new AbortController(),
        waitAfterRelease: previous !== null,
        scroll: previous !== null && previous.scroll !== "none" ? "observed" : "none",
        lastTop: previous?.lastTop ?? element.scrollTop,
        needsCorrection: previous?.needsCorrection ?? false,
        timer: null,
      };
      touchRef.current = gesture;
      setTouchScrolling(true);
    }
    for (const contact of Array.from(event.changedTouches)) {
      gesture.contacts.set(contact.identifier, { x: contact.clientX, y: contact.clientY });
    }
    // touchend/cancel 回到原触点。虚拟窗口卸载触点所在行后，事件不再冒泡至容器。
    const listenerOptions = { passive: true, signal: gesture.listeners.signal };
    target.addEventListener("touchmove", trackTouch, listenerOptions);
    target.addEventListener("touchend", trackTouch, listenerOptions);
    target.addEventListener("touchcancel", trackTouch, listenerOptions);
  }, [cancelCorrection, clearTouch, ref, trackTouch]);

  const touchScrollEnded = useCallback(() => {
    const gesture = touchRef.current;
    // 前一轮惯性的 scrollend 可能迟到；当前手势至少要收到自己的 scroll。
    if (gesture?.scroll === "currentEvent") finishTouch(gesture);
  }, [finishTouch]);

  // 用户手势可立即打断正在复核的程序化滚动。
  const interruptForKey = useCallback((event: Event) => {
    if (event instanceof KeyboardEvent && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
      cancelCorrection();
    }
  }, [cancelCorrection]);
  const listen = useCallback((element: T, attach: boolean) => {
    const method = attach ? "addEventListener" : "removeEventListener";
    element[method]("scroll", update, { passive: true });
    element[method]("wheel", cancelCorrection, { passive: true });
    element[method]("pointerdown", cancelCorrection, { passive: true });
    element[method]("touchstart", touchStarted, { passive: true });
    if ("onscrollend" in element) element[method]("scrollend", touchScrollEnded, { passive: true });
    element[method]("keydown", interruptForKey);
  }, [cancelCorrection, interruptForKey, touchScrollEnded, touchStarted, update]);

  useEffect(() => {
    const element = ref.current;
    // 元素可能晚于首次渲染出现（例如会话门控解除），每次渲染对齐监听器。
    if (attachedRef.current === element) return;
    if (attachedRef.current !== null) {
      listen(attachedRef.current, false);
      clearTouch();
      setTouchScrolling(false);
      cancelCorrection();
    }
    attachedRef.current = element;
    if (element === null) return;
    listen(element, true);
    if (atBottomRef.current) scrollToBottom();
  });

  useEffect(
    () => () => {
      if (attachedRef.current !== null) listen(attachedRef.current, false);
      attachedRef.current = null;
      clearTouch();
      cancelCorrection();
    },
    [cancelCorrection, clearTouch, listen],
  );

  // 视口高度变化（窗口缩放、软键盘、输入区变高）不会触发重渲染，单独监听。
  useEffect(() => {
    const element = ref.current;
    const current = resizeRef.current;
    if (current?.node === element) return;
    current?.observer.disconnect();
    resizeRef.current = null;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (ref.current === element && attachedRef.current === element) contentResized();
    });
    observer.observe(element);
    resizeRef.current = { node: element, observer };
  });

  useEffect(
    () => () => {
      resizeRef.current?.observer.disconnect();
      resizeRef.current = null;
    },
    [],
  );

  // 每次渲染后按几何差补偿锚点：展开收起、列表测高、流式追加都经过这里。
  // React 的 layout effect 在 DOM 更新之后同步执行，不会闪出跳变。
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const gesture = touchRef.current;
    if (gesture !== null) {
      if (gesture.node === element) observeTouchOffset(gesture, "geometry");
      if (!atBottomRef.current || Math.abs(element.scrollHeight - heightRef.current) > ANCHOR_EPSILON) {
        gesture.needsCorrection = true;
      }
      return;
    }
    if (atBottomRef.current) {
      anchorRef.current = null;
      // 展开、收起和虚拟测高都可能只改内容高度而不改容器尺寸：
      // 贴底时只要内容高度变了就重新钉底，否则末尾正文会被推出视口。
      if (Math.abs(element.scrollHeight - heightRef.current) > ANCHOR_EPSILON) pinBottom();
      heightRef.current = element.scrollHeight;
      return;
    }
    heightRef.current = element.scrollHeight;
    // 首个可见行按需现捕：内容变了但用户没滚动时锚点可能还没建立。
    anchorRef.current ??= captureAnchor(element);
    contentResized();
  });

  // deps 由调用方保证稳定，仅在新内容到达时触发。
  useEffect(() => {
    if (atBottomRef.current && touchRef.current === null) scrollToBottom();
  }, deps);

  return { atBottom, scrollToBottom, contentResized, windowChanged, touchScrolling, isTouchScrolling };
}
