import { scryptSync } from "node:crypto";
import { expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/server/password.js";

it("哈希可验证且两次盐不同", () => {
  const a = hashPassword("correct horse");
  const b = hashPassword("correct horse");
  expect(a.algo).toBe("scrypt");
  expect(a.salt).not.toBe(b.salt);
  expect(verifyPassword("correct horse", a)).toBe(true);
  expect(verifyPassword("wrong", a)).toBe(false);
});

it("畸形记录返回 false 而不抛错", () => {
  expect(verifyPassword("x", { algo: "scrypt", salt: "%%%", hash: "%%%" })).toBe(false);
  expect(verifyPassword("x", { algo: "scrypt", salt: "", hash: "" })).toBe(false);
});

it("哈希使用固定的 scrypt 参数与 16 字节盐", () => {
  const record = hashPassword("correct horse");
  const salt = Buffer.from(record.salt, "base64url");
  const hash = Buffer.from(record.hash, "base64url");
  expect(salt).toHaveLength(16);
  expect(hash).toHaveLength(64);
  const expected = scryptSync("correct horse", salt, 64, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  });
  expect(hash.equals(expected)).toBe(true);
});

it("非 scrypt 记录返回 false", () => {
  const record = hashPassword("correct horse");
  expect(verifyPassword("correct horse", { ...record, algo: "plaintext" } as never)).toBe(false);
});
