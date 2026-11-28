import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { PasswordRecord } from "./config.js";

export const MIN_PASSWORD_LENGTH = 8;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const SALT_BYTES = 16;
const HASH_BYTES = 64;

export class PasswordTooShortError extends Error {
  constructor() {
    super(`口令长度不能少于 ${MIN_PASSWORD_LENGTH} 个字符`);
    this.name = "PasswordTooShortError";
  }
}

export function hashPassword(password: string): PasswordRecord {
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(password, salt, HASH_BYTES, SCRYPT_PARAMS);
  return { algo: "scrypt", salt: salt.toString("base64url"), hash: hash.toString("base64url") };
}

export function verifyPassword(password: string, record: PasswordRecord): boolean {
  try {
    if (record.algo !== "scrypt") return false;
    const salt = Buffer.from(record.salt, "base64url");
    const hash = Buffer.from(record.hash, "base64url");
    if (salt.length !== SALT_BYTES || hash.length !== HASH_BYTES) return false;
    return timingSafeEqual(scryptSync(password, salt, HASH_BYTES, SCRYPT_PARAMS), hash);
  } catch {
    return false;
  }
}
