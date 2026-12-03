import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  attachmentToInput,
  blobToBase64,
  compressImage,
  fitDimensions,
  type CompressDeps,
} from "../../client/src/lib/image-attach.js";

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
function fakeCanvas({ sizes }: { sizes: number[] }): CompressDeps & {
  qualities: number[];
  edges: number[];
} {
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
    const size = sizes.length > 0 ? sizes.shift()! : sizes[sizes.length - 1]!;
    return new Blob([new Uint8Array(size)], { type: "image/webp" });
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
