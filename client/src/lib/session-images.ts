import type { ChatEntry } from "@shared/session.js";

interface LocalImages {
  blobs: readonly Blob[];
  urls: string[] | undefined;
}

/** 本标签页发出的图片，按全局唯一的乐观条目 id 索引。 */
const localByEntry = new Map<string, LocalImages>();

export function rememberLocalImages(entryId: string, blobs: readonly Blob[]): void {
  forgetLocalImages(entryId);
  if (blobs.length > 0) {
    localByEntry.set(entryId, { blobs, urls: blobs.map((blob) => URL.createObjectURL(blob)) });
  }
}

export function localImageBlobs(entryId: string): readonly Blob[] | undefined {
  return localByEntry.get(entryId)?.blobs;
}

export function localImageUrls(entryId: string): string[] | undefined {
  return localByEntry.get(entryId)?.urls;
}

/** 本地对象 URL 优先；否则走 HTTP 按需读取；没有 imageRef 时返回空。 */
export function imageSrcs(sessionId: string, entry: ChatEntry): string[] {
  return localImageUrls(entry.id) ?? (entry.imageRef === undefined ? [] :
    (entry.images ?? []).map((_, index) => `/api/sessions/${sessionId}/images/${entry.imageRef}/${index}`));
}

/** 未订阅的排队气泡暂不展示，保留 Blob 以便回到会话后撤回。 */
export function releaseLocalImageUrls(entryId: string): void {
  const local = localByEntry.get(entryId);
  if (local?.urls === undefined) return;
  for (const url of local.urls) URL.revokeObjectURL(url);
  local.urls = undefined;
}

export function forgetLocalImages(entryId: string): void {
  releaseLocalImageUrls(entryId);
  localByEntry.delete(entryId);
}
