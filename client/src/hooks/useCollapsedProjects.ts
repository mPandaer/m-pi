import { useCallback, useState } from "react";

export const COLLAPSED_PROJECTS_KEY = "m-pi.collapsedProjects";

function readCollapsed(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  const stored = localStorage.getItem(COLLAPSED_PROJECTS_KEY);
  if (stored === null) return new Set();
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === "string"));
  } catch {
    return new Set();
  }
}

function persist(collapsed: Set<string>): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsed]));
}

export interface CollapsedProjects {
  collapsed: ReadonlySet<string>;
  toggle(path: string): void;
}

/** 折叠的项目组（按项目路径）：刷新后保持折叠状态。 */
export function useCollapsedProjects(): CollapsedProjects {
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);

  const toggle = useCallback((path: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      persist(next);
      return next;
    });
  }, []);

  return { collapsed, toggle };
}
