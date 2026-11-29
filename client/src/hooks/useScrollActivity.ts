import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { RefObject, UIEventHandler } from "react";

const SCROLL_IDLE_MS = 600;

export function useScrollActivity<T extends HTMLElement>(
  ref: RefObject<T | null>,
  scopeKey?: string,
): UIEventHandler<T> {
  const active = useRef<{ node: T; scopeKey: string | undefined; timer: ReturnType<typeof setTimeout> } | null>(null);
  const clear = useCallback(() => {
    const previous = active.current;
    if (previous === null) return;
    clearTimeout(previous.timer);
    previous.node.removeAttribute("data-scroll-active");
    active.current = null;
  }, []);

  useLayoutEffect(() => {
    const previous = active.current;
    if (previous !== null && (previous.node !== ref.current || previous.scopeKey !== scopeKey)) clear();
  });
  useEffect(() => clear, [clear]);

  return useCallback((event) => {
    const node = event.currentTarget;
    if (event.target !== node) return;
    clear();
    node.setAttribute("data-scroll-active", "");
    active.current = { node, scopeKey, timer: setTimeout(clear, SCROLL_IDLE_MS) };
  }, [clear, scopeKey]);
}
