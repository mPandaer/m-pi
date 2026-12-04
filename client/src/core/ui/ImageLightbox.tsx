import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ICON_PROPS, X } from "./icons.js";

export interface ImageLightboxProps {
  source: string | Blob;
  alt: string;
  trigger: HTMLButtonElement;
  fallbackFocus: RefObject<HTMLElement | null>;
  onClose(): void;
}

/** 图片大图浮层：Esc 关闭、点击背景关闭，复用 PathFloat 的固定遮罩样式。 */
export function ImageLightbox({ source, alt, trigger, fallbackFocus, onClose }: ImageLightboxProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [objectUrl, setObjectUrl] = useState<string>();
  useLayoutEffect(() => {
    if (typeof source === "string") return;
    const url = URL.createObjectURL(source);
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [source]);
  useLayoutEffect(() => {
    const close = closeRef.current;
    if (close === null) return;
    close.focus();
    const keepFocus = (event: FocusEvent) => {
      if (event.target !== close) close.focus();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "Tab") {
        // 关闭按钮是对话框唯一的可聚焦控件，正反 Tab 都留在这里。
        event.preventDefault();
        close.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", keepFocus);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", keepFocus);
      const target = trigger.isConnected ? trigger : fallbackFocus.current;
      target?.focus({ preventScroll: true });
    };
  }, [trigger, fallbackFocus, onClose]);

  return createPortal(
    <div
      role="presentation"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
    >
      <figure
        role="dialog"
        aria-modal="true"
        aria-label={alt || "图片预览"}
        onClick={(event) => event.stopPropagation()}
        className="relative max-h-full max-w-full"
      >
        <button
          ref={closeRef}
          type="button"
          aria-label="关闭图片预览"
          onClick={onClose}
          className="absolute right-2 top-2 inline-flex size-9 items-center justify-center rounded-full bg-black/70 text-white focus-visible:outline-2 focus-visible:outline-[var(--mpi-focus)]"
        >
          <X {...ICON_PROPS} size={18} data-icon="close" />
        </button>
        <img
          src={typeof source === "string" ? source : objectUrl}
          alt={alt}
          className="max-h-full max-w-full rounded-lg object-contain"
        />
      </figure>
    </div>,
    document.body,
  );
}
