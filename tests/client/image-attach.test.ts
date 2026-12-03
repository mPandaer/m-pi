import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  attachmentToInput,
  blobToBase64,
  compressImage,
  fitDimensions,
} from "../../client/src/core/image-attach.js";

function pngFile(size = 1_000_000): File {
  return new File([new Uint8Array(size)], "image.png", { type: "image/png" });
}

function gifFile(size: number): File {
  return new File([new Uint8Array(size)], "image.gif", { type: "image/gif" });
}

/**
 * 假 canvas：createBitmap 返回一张 3840x2160 的位图；toBlob 按调用顺序取 sizes，
 * 并记录质量序列与出现过的长边，供降级断言使用。
 */
function fakeCanvas({ sizes, mimeType = "image/webp" }: { sizes: Array<number | null>; mimeType?: string }) {
  const qualities: number[] = [];
  const edges: number[] = [];
  const createBitmap = vi.fn(async () => ({
    width: 3840,
    height: 2160,
    close: () => {},
  }));
  const toBlob = vi.fn(async (_bitmap: unknown, width: number, height: number, _type: string, quality: number) => {
    qualities.push(quality);
    const edge = Math.max(width, height);
    if (edges[edges.length - 1] !== edge) edges.push(edge);
    const size = sizes.shift();
    if (size === undefined) throw new Error("fakeCanvas: sizes 已耗尽");
    if (size === null) return null;
    return new Blob([new Uint8Array(size)], { type: mimeType });
  });
  return { createBitmap, toBlob, qualities, edges };
}

beforeEach(() => {
  // 纯逻辑测试不依赖浏览器 object URL；统一用假实现，兼容没有 createObjectURL 的 Node。
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:test"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("按长边等比缩放", () => {
  expect(fitDimensions(3840, 2160, 1536)).toEqual({ width: 1536, height: 864 });
  expect(fitDimensions(800, 600, 1536)).toEqual({ width: 800, height: 600 });
});

it("质量逐级降到能装下为止", async () => {
  const deps = fakeCanvas({ sizes: [2_000_000, 1_600_000, 1_200_000] });
  const attachment = await compressImage(pngFile(), deps);
  expect(deps.qualities).toEqual([0.82, 0.7, 0.55]);
  expect(attachment.bytes).toBe(1_200_000);
});

it("三档都超标时长边降到 1024 再来一轮", async () => {
  const deps = fakeCanvas({ sizes: [2_000_000, 2_000_000, 2_000_000, 900_000] });
  const attachment = await compressImage(pngFile(), deps);
  expect(deps.edges).toEqual([1536, 1024]);
  expect(attachment.bytes).toBe(900_000);
});

it("GIF 不转码，超限直接报错", async () => {
  await expect(compressImage(gifFile(2_000_000), fakeCanvas({ sizes: [] })))
    .rejects.toThrow("单张图片不能超过 1.5MB");
});

it("blobToBase64 编码为 base64 且不含 data: 前缀", async () => {
  const blob = new Blob([new Uint8Array([0x66, 0x6f, 0x6f])], { type: "image/png" });
  await expect(blobToBase64(blob)).resolves.toBe("Zm9v");
});

it("attachmentToInput 输出 mimeType 与 base64 data", async () => {
  const attachment = await compressImage(pngFile(3), fakeCanvas({ sizes: [3] }));
  const input = await attachmentToInput(attachment);
  expect(input.mimeType).toBe("image/webp");
  expect(input.data).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
});

it("toBlob 返回 null 后继续降低质量", async () => {
  const deps = fakeCanvas({ sizes: [null, 900_000] });
  const attachment = await compressImage(pngFile(), deps);
  expect(deps.qualities).toEqual([0.82, 0.7]);
  expect(attachment.bytes).toBe(900_000);
});

it("浏览器将不支持的 WebP 编码回退到 PNG 时使用实际 MIME", async () => {
  const deps = fakeCanvas({ sizes: [900_000], mimeType: "image/png" });
  const attachment = await compressImage(pngFile(), deps);
  expect(attachment.mimeType).toBe("image/png");
});

it("编码结果的 MIME 不在白名单时拒绝", async () => {
  const deps = fakeCanvas({ sizes: Array(6).fill(900_000), mimeType: "application/octet-stream" });
  await expect(compressImage(pngFile(), deps)).rejects.toThrow("图片压缩失败，请换一张");
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it("六次编码均超限则报告压缩失败", async () => {
  const deps = fakeCanvas({ sizes: Array(6).fill(1_500_001) });
  await expect(compressImage(pngFile(), deps)).rejects.toThrow("图片压缩失败，请换一张");
  expect(deps.qualities).toEqual([0.82, 0.7, 0.55, 0.82, 0.7, 0.55]);
  expect(deps.edges).toEqual([1536, 1024]);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it("恰好 1_500_000 字节的 GIF 原样返回", async () => {
  const gif = gifFile(1_500_000);
  const deps = fakeCanvas({ sizes: [] });
  const attachment = await compressImage(gif, deps);
  expect(attachment.blob).toBe(gif);
  expect(attachment).toMatchObject({ mimeType: "image/gif", bytes: 1_500_000 });
  expect(deps.createBitmap).not.toHaveBeenCalled();
  expect(deps.toBlob).not.toHaveBeenCalled();
});

it.each(["缺省", "拒绝"])("createImageBitmap %s时用 Image 解码并回收临时 URL", async (mode) => {
  vi.stubGlobal("createImageBitmap", mode === "缺省" ? undefined : vi.fn().mockRejectedValue(new Error("decode error")));
  class TestImage {
    width = 3840;
    height = 2160;
    onload?: () => void;
    set src(_url: string) { this.onload?.(); }
  }
  vi.stubGlobal("Image", TestImage);
  const drawImage = vi.fn();
  const encoded = new Blob(["webp"], { type: "image/webp" });
  const toBlob = vi.fn((callback: (blob: Blob | null) => void) => callback(encoded));
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage }), toBlob }) });
  vi.mocked(URL.createObjectURL).mockReturnValueOnce("blob:decode").mockReturnValueOnce("blob:preview");

  const attachment = await compressImage(pngFile());
  expect(attachment).toMatchObject({ blob: encoded, previewUrl: "blob:preview" });
  expect(drawImage).toHaveBeenCalledWith(expect.any(TestImage), 0, 0, 1536, 864);
  expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/webp", 0.82);
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:decode");
});

it("备用解码失败时回收临时 URL 并给出可读提示", async () => {
  vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("native decode error")));
  vi.stubGlobal("Image", class {
    onerror?: (error: Error) => void;
    set src(_url: string) { this.onerror?.(new Error("image load error")); }
  });

  await expect(compressImage(pngFile())).rejects.toThrow("图片压缩失败，请换一张");
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:test");
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
});

it("编码器抛出浏览器错误时关闭位图并给出可读提示", async () => {
  const deps = fakeCanvas({ sizes: [] });
  const close = vi.fn();
  deps.createBitmap.mockResolvedValueOnce({ width: 100, height: 100, close });
  deps.toBlob.mockRejectedValueOnce(new Error("native encode error"));

  await expect(compressImage(pngFile(), deps)).rejects.toThrow("图片压缩失败，请换一张");
  expect(close).toHaveBeenCalledTimes(1);
});
