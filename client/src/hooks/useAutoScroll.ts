import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/** 距底小于该值视为“贴底”。 */
export const BOTTOM_THRESHOLD = 24;

export interface AutoScrollResult {
  /** 当前视口是否贴底。 */
  atBottom: boolean;
  /** 强制滚到底部，并恢复自动贴底。 */
  scrollToBottom(): void;
}

function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

/**
 * 会话滚动区跟随逻辑。
 *
 * - 初始与内容变化时，如果用户仍在底部则自动贴底；
 * - 用户上滚后停止自动滚动，直到调用 `scrollToBottom()`；
 * - `deps` 变化代表新内容到达（长度/文本/会话切换）。
 */
export function useAutoScroll<T extends HTMLElement>(
  ref: RefObject<T | null>,
  deps: readonly unknown[] = [],
): AutoScrollResult {
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);
  const attachedRef = useRef<T | null>(null);

  const update = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    const next = distanceFromBottom(element) < BOTTOM_THRESHOLD;
    atBottomRef.current = next;
    setAtBottom(next);
  }, [ref]);

  const scrollToBottom = useCallback(() => {
    const element = ref.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
    atBottomRef.current = true;
    setAtBottom(true);
  }, [ref]);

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

  // deps 由调用方保证稳定，仅在新内容到达时触发。
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
  }, deps);

  return { atBottom, scrollToBottom };
}
