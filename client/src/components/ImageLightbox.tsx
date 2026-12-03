import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

export interface ImageLightboxProps {
  source: string | Blob;
  alt: string;
  onClose(): void;
}

/** 图片大图浮层：Esc 关闭、点击背景关闭，复用 PathFloat 的固定遮罩样式。 */
export function ImageLightbox({ source, alt, onClose }: ImageLightboxProps) {
  const [objectUrl, setObjectUrl] = useState<string>();
  useLayoutEffect(() => {
    if (typeof source === "string") return;
    const url = URL.createObjectURL(source);
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [source]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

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
        className="max-h-full max-w-full"
      >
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
