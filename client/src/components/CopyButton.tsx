import { useEffect, useState } from "react";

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

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
}

export function CopyButton({ text, label = "复制", className }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleClick(): Promise<void> {
    const ok = await copyText(text);
    if (ok) setCopied(true);
  }

  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      title={label}
      aria-label={label}
      className={
        className ??
        "rounded px-1.5 py-0.5 text-xs text-neutral-500 transition hover:bg-neutral-800 hover:text-neutral-200"
      }
    >
      {copied ? "已复制" : label}
    </button>
  );
}
