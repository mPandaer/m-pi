import { readFileSync, statSync, type Stats } from "node:fs";
import { IMAGE_MIME_TYPES } from "../../shared/images.js";

/** 从会话文件里读回的一张图片：mime 来自条目，字节是解码后的 Buffer。 */
export interface StoredImage {
  mimeType: string;
  data: Buffer;
}

interface ParsedSessionFile {
  mtimeMs: number;
  size: number;
  images: Map<string, StoredImage[]>;
}

/** 解析缓存上限：按 LRU 淘汰，最多同时缓存 8 个会话文件。 */
const MAX_CACHED_FILES = 8;
const cache = new Map<string, ParsedSessionFile>();

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

/** 与 history/content 里的 readImageBlocks 用同一白名单，保证下标对齐。 */
function imageBlocks(content: unknown): StoredImage[] {
  if (!Array.isArray(content)) return [];
  const images: StoredImage[] = [];
  for (const part of content) {
    const block = record(part);
    if (block === null || block.type !== "image") continue;
    const { mimeType, data } = block;
    if (typeof mimeType !== "string" || typeof data !== "string") continue;
    if (!(IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) continue;
    images.push({ mimeType, data: Buffer.from(data, "base64") });
  }
  return images;
}

function parse(sessionFile: string, stats: Stats): ParsedSessionFile {
  const text = readFileSync(sessionFile, "utf8");
  const images = new Map<string, StoredImage[]>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const item = record(entry);
    if (item === null || typeof item.id !== "string") continue;
    const message = record(item.message);
    const content = message !== null ? message.content : item.content;
    const blocks = imageBlocks(content);
    if (blocks.length > 0) images.set(item.id, blocks);
  }
  return { mtimeMs: stats.mtimeMs, size: stats.size, images };
}

/**
 * 按 pi 条目 id（imageRef）与下标读回图片字节。
 * 命中缓存时把条目移到末尾作为最近使用；文件缺失或读不到时返回 null（调用方转 404）。
 */
export function readSessionImage(sessionFile: string, imageRef: string, index: number): StoredImage | null {
  if (!Number.isInteger(index) || index < 0) return null;

  let stats: Stats;
  try {
    stats = statSync(sessionFile);
  } catch {
    return null;
  }

  const cached = cache.get(sessionFile);
  let parsed: ParsedSessionFile;
  if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    cache.delete(sessionFile);
    parsed = cached;
  } else {
    try {
      parsed = parse(sessionFile, stats);
    } catch {
      return null;
    }
  }
  cache.set(sessionFile, parsed);
  if (cache.size > MAX_CACHED_FILES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return parsed.images.get(imageRef)?.[index] ?? null;
}
