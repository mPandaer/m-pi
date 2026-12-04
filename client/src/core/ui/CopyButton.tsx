import { useEffect, useState } from "react";
import { Check, Copy, ICON_PROPS, X } from "./icons.js";
import type { JSX } from "react";

/**
 * 复制文本到剪贴板。
 * 安全上下文优先用 Clipboard API；非安全上下文（如内网 http）降级到
 * 临时 textarea + document.execCommand("copy")，两者都失败时返回 false。
 */
export async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? null : navigator.clipboard;
  const secure = typeof window === "undefined" || window.isSecureContext !== false;
  if (clipboard !== null && clipboard !== undefined && typeof clipboard.writeText === "function" && secure) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒或实现不可用，继续走兼容降级。
    }
  }

  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  try {
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-1000px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function CopyIcon(): JSX.Element {
  return <Copy {...ICON_PROPS} data-icon="copy" />;
}

function CheckIcon(): JSX.Element {
  return <Check {...ICON_PROPS} className="text-emerald-400" data-icon="check" />;
}

function FailureIcon(): JSX.Element {
  return <X {...ICON_PROPS} className="text-red-300" data-icon="x" />;
}

type CopyState = "idle" | "copied" | "failed";

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
}

/**
 * 复制图标按钮：成功短暂显示对勾并通过读屏状态提示，失败给出可见反馈。
 * 图标按钮保留可访问名称与悬停提示。
 */
export function CopyButton({ text, label = "复制", className }: CopyButtonProps) {
  const [state, setState] = useState<CopyState>("idle");
  const status = state === "copied" ? "已复制" : state === "failed" ? "复制失败" : "";

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), state === "copied" ? 1500 : 3000);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function handleClick(): Promise<void> {
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
  }

  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        onClick={() => void handleClick()}
        title={state === "failed" ? status : label}
        aria-label={label}
        data-state={state}
        className={className ?? "inline-flex h-7 w-7 items-center justify-center rounded text-[var(--mpi-muted)] transition hover:bg-[var(--mpi-hover)] hover:text-[var(--mpi-strong)]"}
      >
        {state === "copied" ? <CheckIcon /> : state === "failed" ? <FailureIcon /> : <CopyIcon />}
      </button>
      <span role="status" className="sr-only">{status}</span>
    </span>
  );
}
