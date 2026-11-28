import { useCallback, useState } from "react";

export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_DEFAULT_WIDTH = 280;
export const SIDEBAR_WIDTH_KEY = "m-pi.sidebarWidth";

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));
}

function readStoredWidth(): number {
  if (typeof localStorage === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  const stored = localStorage.getItem(SIDEBAR_WIDTH_KEY);
  if (stored === null) return SIDEBAR_DEFAULT_WIDTH;
  const parsed = Number(stored);
  if (!Number.isFinite(parsed)) return SIDEBAR_DEFAULT_WIDTH;
  return clampSidebarWidth(parsed);
}

export interface SidebarWidth {
  width: number;
  setWidth(value: number): void;
}

/**
 * 侧栏宽度：默认 280，限制在 200–420，调整后立即写入 localStorage。
 * 拖动本身由 AppShell 的分隔条驱动，这里只负责 clamp 与持久化。
 */
export function useSidebarWidth(): SidebarWidth {
  const [width, setWidthState] = useState(readStoredWidth);

  const setWidth = useCallback((value: number) => {
    const next = clampSidebarWidth(value);
    setWidthState(next);
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
  }, []);

  return { width, setWidth };
}
