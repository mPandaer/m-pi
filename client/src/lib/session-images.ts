import type { ChatEntry } from "@shared/session.js";

/** 本标签页发出的图片：按乐观条目 id 缓存对象 URL，优先于 HTTP 回读。 */
const localByEntry = new Map<string, string[]>();

export function rememberLocalImages(entryId: string, blobs: Blob[]): void {
  const previous = localByEntry.get(entryId);
  if (previous !== undefined) {
    for (const url of previous) URL.revokeObjectURL(url);
  }
  if (blobs.length === 0) {
    localByEntry.delete(entryId);
    return;
  }
  localByEntry.set(entryId, blobs.map((blob) => URL.createObjectURL(blob)));
}

export function localImageUrls(entryId: string): string[] | undefined {
  return localByEntry.get(entryId);
}

/** 本地对象 URL 优先；否则走 HTTP 按需读取；没有 imageRef 时返回空。 */
export function imageSrcs(sessionId: string, entry: ChatEntry): string[] {
  const local = localByEntry.get(entry.id);
  if (local !== undefined) return local;
  const count = entry.images?.length ?? 0;
  if (entry.imageRef === undefined || count === 0) return [];
  const srcs: string[] = [];
  for (let index = 0; index < count; index += 1) {
    srcs.push(`/api/sessions/${sessionId}/images/${entry.imageRef}/${index}`);
  }
  return srcs;
}

export function forgetLocalImages(entryId: string): void {
  const previous = localByEntry.get(entryId);
  if (previous === undefined) return;
  localByEntry.delete(entryId);
  for (const url of previous) URL.revokeObjectURL(url);
}
