import { open, type FileHandle } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES } from "../../shared/images.js";
import type { ChatEntryImage, ImageMimeType } from "../../shared/session.js";
import { readImageBlocks } from "./content.js";

export interface StoredImage {
  mimeType: string;
  data: Buffer;
}

type UnknownRecord = Record<string, unknown>;
const CHUNK_BYTES = 64 * 1024;
// 一条合法 prompt 最多约 8MB 的 base64，留出正文空间；更长的旧条目跳过。
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const LIVE_TAIL_BYTES = 2 * MAX_LINE_BYTES;
const MAX_CACHE_BYTES = 12 * MAX_IMAGE_BYTES;
const MAX_CACHE_ENTRIES = 256;
const cache = new Map<string, { stamp: string; image: StoredImage }>();
let cacheBytes = 0;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : null;
}

/** 从末尾按块异步扫 JSONL。每次读盘都会让出事件循环，最多拼接一条有界的记录。 */
async function* reverseLines(
  file: FileHandle, size: number, { minOffset = 0, acceptUnterminated = false } = {},
): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let length = 0;
  // 实时对账以换行为提交标记，HTTP 则允许在 EOF 解析完整的 JSON。
  let complete = acceptUnterminated;
  for (let end = size; end > minOffset;) {
    const start = Math.max(minOffset, end - CHUNK_BYTES);
    const chunk = Buffer.allocUnsafe(end - start);
    if ((await file.read(chunk, 0, chunk.length, start)).bytesRead !== chunk.length) return;
    end = start;
    let boundary = chunk.length;
    while (boundary > 0) {
      const newline = chunk.lastIndexOf(10, boundary - 1);
      const part = chunk.subarray(newline + 1, boundary);
      if (complete) {
        length += part.length;
        if (length <= MAX_LINE_BYTES) parts.push(part);
        else parts = [];
      }
      if (newline < 0) break;
      if (complete && length > 0 && length <= MAX_LINE_BYTES) {
        yield Buffer.concat(parts.reverse(), length).toString("utf8");
      }
      parts = [];
      length = 0;
      complete = true;
      boundary = newline;
    }
  }
  if (minOffset === 0 && complete && length > 0 && length <= MAX_LINE_BYTES) {
    yield Buffer.concat(parts.reverse(), length).toString("utf8");
  }
}

function parseLine(line: string): UnknownRecord | null {
  try {
    return record(JSON.parse(line));
  } catch {
    return null;
  }
}

function removeCached(key: string): void {
  const cached = cache.get(key);
  if (cached !== undefined) cacheBytes -= cached.image.data.length;
  cache.delete(key);
}

function remember(key: string, stamp: string, image: StoredImage): void {
  removeCached(key);
  cache.set(key, { stamp, image });
  cacheBytes += image.data.length;
  while (cacheBytes > MAX_CACHE_BYTES || cache.size > MAX_CACHE_ENTRIES) {
    removeCached(cache.keys().next().value!);
  }
}

export async function readSessionImage(sessionFile: string, imageRef: string, index: number): Promise<StoredImage | null> {
  if (!Number.isInteger(index) || index < 0) return null;
  try {
    const file = await open(sessionFile, "r");
    try {
      const { size, mtimeMs, ino, dev } = await file.stat();
      const stamp = `${dev}:${ino}:${mtimeMs}:${size}`;
      const key = JSON.stringify([sessionFile, imageRef, index]);
      const cached = cache.get(key);
      if (cached?.stamp === stamp) {
        remember(key, stamp, cached.image);
        return cached.image;
      }
      removeCached(key);
      const quotedRef = JSON.stringify(imageRef);
      for await (const line of reverseLines(file, size, { acceptUnterminated: true })) {
        // 大部分行与目标无关，跳过解析及 base64 解码。
        if (!line.includes(quotedRef)) continue;
        const entry = parseLine(line);
        if (entry?.id !== imageRef) continue;
        const content = record(entry.message)?.content ?? entry.content;
        if (!Array.isArray(content)) return null;
        let i = 0;
        for (const part of content) {
          const block = record(part);
          if (block?.type !== "image" || typeof block.data !== "string"
            || !IMAGE_MIME_TYPES.includes(block.mimeType as ImageMimeType)) continue;
          if (i++ !== index) continue;
          const image = { mimeType: block.mimeType as string, data: Buffer.from(block.data, "base64") };
          remember(key, stamp, image);
          return image;
        }
        return null;
      }
    } finally {
      await file.close();
    }
  } catch {
    // 文件缺失、被替换或无法读取时由 HTTP 返回 404。
  }
  return null;
}

/** 实时确认只查有界的尾部，以 pi 自己的消息时间戳和完整内容对齐。 */
export async function findPersistedUserImages(
  sessionFile: string, observed: { timestamp: number; content: unknown },
): Promise<{ imageRef: string; images: ChatEntryImage[] } | null> {
  try {
    const file = await open(sessionFile, "r");
    try {
      const { size } = await file.stat();
      let match: { imageRef: string; images: ChatEntryImage[] } | null = null;
      for await (const line of reverseLines(file, size, { minOffset: Math.max(0, size - LIVE_TAIL_BYTES) })) {
        // 只解析可能命中的时间戳。
        if (!line.includes(String(observed.timestamp))) continue;
        const entry = parseLine(line);
        const message = record(entry?.message);
        if (typeof entry?.id !== "string" || message?.role !== "user" || message.timestamp !== observed.timestamp
          || !isDeepStrictEqual(message.content, observed.content)) continue;
        if (match !== null) return null; // 同一身份有歧义时保留占位。
        match = { imageRef: entry.id, images: readImageBlocks(message.content) };
      }
      return match;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
