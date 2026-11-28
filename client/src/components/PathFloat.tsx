import { useEffect } from "react";
import { CopyButton } from "./CopyButton.js";

export interface PathFloatProps {
  path: string;
  onClose(): void;
}

/**
 * 只读路径信息浮层：展示绝对路径并提供复制，不内置文件查看器。
 */
export function PathFloat({ path, onClose }: PathFloatProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      role="presentation"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="路径信息"
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-xl rounded-lg border border-neutral-700 bg-neutral-900 p-4 text-sm text-neutral-200 shadow-2xl"
      >
        <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-neutral-500">文件路径</h2>
        <p className="break-all rounded bg-neutral-950 px-3 py-2 font-mono text-xs text-neutral-200">{path}</p>
        <div className="mt-4 flex items-center justify-end gap-2">
          <CopyButton
            text={path}
            label="复制路径"
            className="rounded border border-neutral-700 px-3 py-1 text-xs text-neutral-300 transition hover:bg-neutral-800"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded bg-neutral-800 px-3 py-1 text-xs text-neutral-200 transition hover:bg-neutral-700"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

export interface PathLinkProps {
  path: string;
  onOpen(path: string): void;
  className?: string;
}

/** 对话中的绝对路径入口，点击后由上层渲染 PathFloat。 */
export function PathLink({ path, onOpen, className }: PathLinkProps) {
  return (
    <button
      type="button"
      onClick={() => onOpen(path)}
      title={`查看路径：${path}`}
      className={
        className ??
        "max-w-full truncate text-left font-mono text-xs text-sky-400 underline decoration-sky-700 underline-offset-2 hover:text-sky-300"
      }
    >
      {path}
    </button>
  );
}
