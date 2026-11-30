import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/** 距底小于该值视为“贴底”。 */
export const BOTTOM_THRESHOLD = 24;

/** 小于该值的偏移差不再回写滚动位置，避免亚像素抖动。 */
const ANCHOR_EPSILON = 0.5;

export interface AutoScrollOptions {
  /**
   * 按稳定 id 请求把行挂载到视口内（虚拟列表用它按索引滚动）。
   * 返回 false 表示行模型里已经没有这一行。
   */
  revealRow?(id: string): boolean;
}

export interface AutoScrollResult {
  /** 当前视口是否贴底。 */
  atBottom: boolean;
  /** 强制滚到底部，并恢复自动贴底。 */
  scrollToBottom(): void;
  /** 内容高度变化后调用：贴底时重新钉住底部，阅读态按锚点校正。 */
  contentResized(): void;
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
  /** 记录锚点时的 scrollTop：位置被别处改过，这个锚点就作废。 */
  scrollTop: number;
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
      scrollTop: container.scrollTop,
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
): ScrollAnchor | null {
  const row = findRow(container, anchor.id);
  if (row !== null) {
    scrollBy(container, offsetWithin(container, row) - anchor.offset);
    return anchor;
  }
  // 行还在行模型里、只是没挂载：请求挂载后按原偏移对齐。
  if (revealRow?.(anchor.id) === true) return anchor;
  if (anchor.parentId === null) return null;
  const parent = findRow(container, anchor.parentId);
  if (parent !== null) {
    scrollBy(container, offsetWithin(container, parent));
    return { id: anchor.parentId, offset: 0, parentId: null, scrollTop: container.scrollTop };
  }
  if (revealRow?.(anchor.parentId) === true) {
    return { id: anchor.parentId, offset: 0, parentId: null, scrollTop: container.scrollTop };
  }
  return null;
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
  const atBottomRef = useRef(true);
  const attachedRef = useRef<T | null>(null);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const resizeRef = useRef<{ node: T; observer: ResizeObserver } | null>(null);
  // 最近一次看到的滚动高度：贴底时只有内容变高才重新钉底，避免顶掉用户的滚动。
  const heightRef = useRef(0);
  // 已经请求挂载过的锚点 id，避免同一位置反复请求滚动。
  const revealedRef = useRef<string | null>(null);
  // 逐帧复核的句柄与剩余次数：虚拟列表的测高补偿在 React 渲染之外、延迟一帧发生，
  // 对齐后要再核对几帧，直到位置稳定。
  const verifyRef = useRef<number | null>(null);
  const verifyBudgetRef = useRef(0);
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
  }, [ref]);

  const update = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    if (revealPendingRef.current !== null) return;
    const next = distanceFromBottom(element) < BOTTOM_THRESHOLD;
    atBottomRef.current = next;
    setAtBottom(next);
    // 内容瞬间塌缩（重渲染中间态）会触发一次位置跳变，浏览器还会把 scrollTop
    // 夹到 0：这不是用户滚动，锚点要留着，等行回来再对齐。
    if (element.scrollHeight + ANCHOR_EPSILON < heightRef.current) return;
    anchorRef.current = next ? null : captureAnchor(element);
    revealedRef.current = null;
    if (next) heightRef.current = element.scrollHeight;
  }, [ref]);

  const scrollToBottom = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    pinBottom();
    anchorRef.current = null;
    revealedRef.current = null;
    atBottomRef.current = true;
    setAtBottom(true);
  }, [pinBottom]);

  const align = useCallback(() => {
    const element = ref.current;
    const anchor = anchorRef.current;
    if (element === null || anchor === null) return;
    if (revealPendingRef.current !== null) {
      // 目标行挂载完成才恢复锚点校正与滚动捕获。
      if (findRow(element, revealPendingRef.current) === null) return;
      revealPendingRef.current = null;
    }
    const next = alignAnchor(element, anchor, optionsRef.current.revealRow);
    const mounted = next === null ? null : findRow(element, next.id);
    revealedRef.current = next !== null && mounted === null ? next.id : null;
    revealPendingRef.current = revealedRef.current;
    anchorRef.current = next;
  }, [ref]);

  /** 下一帧复核锚点：虚拟列表可能在渲染之后自己补偿一次滚动位置。 */
  const scheduleVerify = useCallback(() => {
    if (typeof requestAnimationFrame === "undefined") return;
    if (verifyRef.current !== null || verifyBudgetRef.current <= 0) return;
    verifyRef.current = requestAnimationFrame(() => {
      verifyRef.current = null;
      verifyBudgetRef.current -= 1;
      const element = ref.current;
      const anchor = anchorRef.current;
      if (element === null || anchor === null) return;
      const row = findRow(element, anchor.id);
      const target = row === null
        ? (anchor.parentId === null ? null : findRow(element, anchor.parentId))
        : row;
      if (target === null) return;
      let corrected = false;
      if (row === null && anchor.parentId !== null) {
        // 锚点子行被收起：对齐所属摘要的顶端。
        const delta = offsetWithin(element, target);
        if (Math.abs(delta) > ANCHOR_EPSILON) {
          element.scrollTop += delta;
          corrected = true;
        }
        anchorRef.current = {
          id: anchor.parentId,
          offset: 0,
          parentId: null,
          scrollTop: element.scrollTop,
        };
      } else {
        const delta = offsetWithin(element, target) - anchor.offset;
        if (Math.abs(delta) > ANCHOR_EPSILON) {
          element.scrollTop += delta;
          corrected = true;
        }
        anchorRef.current = { ...anchor, scrollTop: element.scrollTop };
      }
      // 又被动过一次就继续盯几帧：补偿可能不止一次，稳定后自然停止。
      if (corrected) verifyBudgetRef.current = 6;
      scheduleVerify();
    });
  }, [ref]);

  const contentResized = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    if (atBottomRef.current) {
      pinBottom();
      return;
    }
    align();
  }, [align, pinBottom, ref]);

  useEffect(() => {
    const element = ref.current;
    // 元素可能晚于首次渲染出现（例如会话门控解除），每次渲染对齐监听器。
    if (attachedRef.current === element) return;
    if (attachedRef.current !== null) {
      attachedRef.current.removeEventListener("scroll", update);
    }
    attachedRef.current = element;
    if (element === null) return;
    element.addEventListener("scroll", update, { passive: true });
    if (atBottomRef.current) scrollToBottom();
  });

  useEffect(
    () => () => {
      attachedRef.current?.removeEventListener("scroll", update);
      attachedRef.current = null;
    },
    [update],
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
      if (atBottomRef.current) scrollToBottom();
      else align();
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
    align();
  });

  // deps 由调用方保证稳定，仅在新内容到达时触发。
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
  }, deps);

  return { atBottom, scrollToBottom, contentResized };
}
