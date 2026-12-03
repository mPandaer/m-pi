import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, imageBase64Bytes, validateImageInputs } from "../src/shared/images.js";

const ok = { mimeType: "image/png", data: "AAAA" };

describe("imageBase64Bytes", () => {
  it("按 base64 长度换算解码字节", () => {
    expect(imageBase64Bytes("")).toBe(0);
    expect(imageBase64Bytes("AAAA")).toBe(3);
    expect(imageBase64Bytes("AA==")).toBe(1);
  });
});

describe("validateImageInputs", () => {
  it("缺省或空数组视为没有图片", () => {
    expect(validateImageInputs(undefined)).toEqual({ ok: true, images: [] });
    expect(validateImageInputs([])).toEqual({ ok: true, images: [] });
  });

  it("非数组拒绝", () => {
    expect(validateImageInputs("x")).toEqual({ ok: false, reason: "图片格式不合法" });
  });

  it("接受白名单 mime 与合法 base64", () => {
    expect(validateImageInputs([ok])).toEqual({ ok: true, images: [ok] });
  });

  it("恰好 4 张通过", () => {
    const images = [ok, ok, ok, ok];
    expect(validateImageInputs(images)).toEqual({ ok: true, images });
  });

  it("超过 4 张拒绝", () => {
    expect(validateImageInputs([ok, ok, ok, ok, ok])).toEqual({
      ok: false, reason: "一条消息最多 4 张图片",
    });
  });

  it("非白名单 mime 拒绝", () => {
    expect(validateImageInputs([{ mimeType: "image/tiff", data: "AAAA" }]).ok).toBe(false);
  });

  it("非 base64 拒绝", () => {
    expect(validateImageInputs([{ mimeType: "image/png", data: "not base64!!" }]).ok).toBe(false);
  });

  it("非规范 base64 拒绝：长度须为 4 的倍数，填充与长度联动", () => {
    for (const data of ["A", "AAA", "A==", "AA=", "AAAA=", "AAAA=="]) {
      expect(validateImageInputs([{ mimeType: "image/png", data }]), data).toEqual({
        ok: false, reason: "图片数据不合法",
      });
    }
  });

  it("单张恰好 1.5MB 通过", () => {
    const data = "A".repeat(2_000_000); // 解码后 1_500_000 字节
    expect(imageBase64Bytes(data)).toBe(1_500_000);
    expect(validateImageInputs([{ mimeType: "image/png", data }])).toEqual({
      ok: true, images: [{ mimeType: "image/png", data }],
    });
  });

  it("校验通过的图片解码字节都是整数", () => {
    for (const data of ["AAAA", "AA==", "AAA=", "A".repeat(2_000_000)]) {
      expect(validateImageInputs([{ mimeType: "image/png", data }]).ok).toBe(true);
      expect(Number.isInteger(imageBase64Bytes(data))).toBe(true);
    }
  });

  it("单张超过 1.5MB 拒绝", () => {
    const data = "A".repeat(2_000_004); // 解码后 1_500_003 字节
    expect(MAX_IMAGE_BYTES).toBe(1_500_000);
    expect(validateImageInputs([{ mimeType: "image/png", data }]).ok).toBe(false);
  });
});
