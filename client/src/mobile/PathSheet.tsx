import { useEffect, useState } from "react";
import { copyText } from "../core/ui/CopyButton.js";
import { ActionSheet } from "./ActionSheet.js";

export interface PathSheetProps {
  path: string;
  onClose(): void;
}

type CopyState = "idle" | "copied" | "failed";

const COPY_LABEL: Record<CopyState, string> = {
  idle: "复制路径",
  copied: "已复制",
  failed: "复制失败",
};

/**
 * 路径底部 sheet：只读显示完整路径并提供复制，不内置文件查看器。
 * 遮罩、Esc、Tab 循环与关闭后的焦点还原都沿用 `ActionSheet`。
 */
export function PathSheet({ path, onClose }: PathSheetProps) {
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), state === "copied" ? 1500 : 3000);
    return () => window.clearTimeout(timer);
  }, [state]);

  return (
    <ActionSheet open title="文件路径" items={[]} cancelLabel="关闭" onClose={onClose}>
      <p
        data-testid="path-sheet-value"
        className="break-all rounded bg-[var(--mpi-canvas)] px-3 py-2 font-mono text-xs text-[var(--mpi-text)]"
      >
        {path}
      </p>
      <button
        type="button"
        onClick={() => void copyText(path).then((ok) => setState(ok ? "copied" : "failed"))}
        className="mt-2 min-h-12 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] text-[15px] text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)]"
      >
        {COPY_LABEL[state]}
      </button>
      <span role="status" className="sr-only">{state === "idle" ? "" : COPY_LABEL[state]}</span>
    </ActionSheet>
  );
}
