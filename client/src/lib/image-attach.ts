import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES } from "@shared/images.js";
import type { ImageInput, ImageMimeType } from "@shared/session.js";

/** 压缩时位图的最长边上限。 */
export const IMAGE_MAX_EDGE = 1536;
/** 逐级降低的 WebP 质量；三档都超限时再用下一轮更小的边长。 */
export const IMAGE_QUALITY_LADDER = [0.82, 0.7, 0.55] as const;
/** 1536 一轮仍超限后的降级边长。 */
export const IMAGE_FALLBACK_EDGE = 1024;

/** 输入区附件：压缩后的 Blob 与其展示/上行所需的元数据。 */
export interface Attachment {
  id: string;
  blob: Blob;
  mimeType: ImageMimeType;
  bytes: number;
  previewUrl: string;
}

/** 位图只读结构；真实 ImageBitmap 与测试假实现都满足。 */
export interface ImageBitmapLike {
  width: number;
  height: number;
  close?(): void;
}

/** 压缩所需的解码与编码能力。测试可注入假实现。 */
export interface CompressDeps {
  createBitmap(file: Blob): Promise<ImageBitmapLike>;
  toBlob(
    bitmap: ImageBitmapLike,
    width: number,
    height: number,
    type: string,
    quality: number,
  ): Promise<Blob | null>;
}

function isImageMime(value: string): value is ImageMimeType {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/** 等比缩放到最长边不超过 maxEdge；不大于 maxEdge 时保持原尺寸。 */
export function fitDimensions(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

let attachmentCounter = 0;

function nextAttachmentId(): string {
  attachmentCounter += 1;
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // 非安全上下文没有 randomUUID，退回时间戳 + 序号。
  }
  return `att-${Date.now()}-${attachmentCounter}`;
}

export function makeAttachment(blob: Blob, mimeType: ImageMimeType): Attachment {
  return {
    id: nextAttachmentId(),
    blob,
    mimeType,
    bytes: blob.size,
    previewUrl: URL.createObjectURL(blob),
  };
}

const COMPRESSION_ERROR = "图片压缩失败，请换一张";

async function decodeImage(file: Blob): Promise<ImageBitmapLike> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      // 有些浏览器的 ImageBitmap 支持有限，改用 HTMLImageElement 解码。
    }
  }

  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = reject;
      image.src = url;
    });
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const defaultDeps: CompressDeps = {
  createBitmap: decodeImage,
  toBlob: (bitmap, width, height, type, quality) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error(COMPRESSION_ERROR);
    context.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, width, height);
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  },
};

/**
 * 优先把图片压成 WebP；GIF 不转码，浏览器回退编码时采用实际的 MIME。
 * 质量按 0.82/0.7/0.55 逐级降低，三档仍超限则长边降到 1024 再试一轮。
 */
export async function compressImage(file: File, deps: CompressDeps = defaultDeps): Promise<Attachment> {
  if (!isImageMime(file.type)) {
    throw new Error("只能发送图片");
  }
  if (file.type === "image/gif" && file.size > MAX_IMAGE_BYTES) {
    throw new Error("单张图片不能超过 1.5MB");
  }
  try {
    if (file.size === 0) throw new Error(COMPRESSION_ERROR);
    if (file.type === "image/gif") return makeAttachment(file, "image/gif");

    const bitmap = await deps.createBitmap(file);
    try {
      for (const maxEdge of [IMAGE_MAX_EDGE, IMAGE_FALLBACK_EDGE]) {
        const dimensions = fitDimensions(bitmap.width, bitmap.height, maxEdge);
        for (const quality of IMAGE_QUALITY_LADDER) {
          const blob = await deps.toBlob(bitmap, dimensions.width, dimensions.height, "image/webp", quality);
          if (blob !== null && blob.size > 0 && blob.size <= MAX_IMAGE_BYTES && isImageMime(blob.type)) {
            return makeAttachment(blob, blob.type);
          }
        }
      }
    } finally {
      bitmap.close?.();
    }
  } catch (cause) {
    throw new Error(COMPRESSION_ERROR, { cause });
  }
  throw new Error(COMPRESSION_ERROR);
}

/** 编码为不含 `data:` 前缀的 base64。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export async function attachmentToInput(attachment: Attachment): Promise<ImageInput> {
  return {
    mimeType: attachment.mimeType,
    data: await blobToBase64(attachment.blob),
  };
}
