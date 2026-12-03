import type { ImageInput, ImageMimeType } from "./session.js";

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 1_500_000;
export const IMAGE_MIME_TYPES: readonly ImageMimeType[] = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
];

/** 只接受规范化 base64：长度为 4 的倍数，填充与末组长度联动。 */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** base64 解码后的字节数：每 4 个字符 3 字节，减去填充；通过校验的输入总是整数。 */
export function imageBase64Bytes(data: string): number {
  if (data === "") return 0;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

export type ImageValidation =
  | { ok: true; images: ImageInput[] }
  | { ok: false; reason: string };

function isMimeType(value: unknown): value is ImageMimeType {
  return typeof value === "string" && (IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/** 校验上行图片：缺省视为没有图片，逐项检查类型、base64 与单张大小。 */
export function validateImageInputs(value: unknown): ImageValidation {
  if (value === undefined) return { ok: true, images: [] };
  if (!Array.isArray(value)) return { ok: false, reason: "图片格式不合法" };
  if (value.length === 0) return { ok: true, images: [] };
  if (value.length > MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, reason: "一条消息最多 4 张图片" };
  }

  const images: ImageInput[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      return { ok: false, reason: "图片格式不合法" };
    }
    const { mimeType, data } = item as { mimeType?: unknown; data?: unknown };
    if (!isMimeType(mimeType)) {
      return { ok: false, reason: "不支持的图片格式" };
    }
    if (typeof data !== "string" || data === "" || !BASE64.test(data)) {
      return { ok: false, reason: "图片数据不合法" };
    }
    if (imageBase64Bytes(data) > MAX_IMAGE_BYTES) {
      return { ok: false, reason: "单张图片不能超过 1.5MB" };
    }
    images.push({ mimeType, data });
  }
  return { ok: true, images };
}
