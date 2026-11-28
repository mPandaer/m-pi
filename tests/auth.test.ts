import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import {
  createSessionToken,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  verifySessionToken,
} from "../src/server/auth.js";

const secret = "test-secret";
const now = 1_700_000_000_000;

it("签名令牌可验证", () => {
  const token = createSessionToken(secret, now);
  expect(verifySessionToken(secret, token, now + 1000)).toBe(true);
});

it("过期边界 exp == now 视为无效", () => {
  const token = createSessionToken(secret, now);
  expect(verifySessionToken(secret, token, now + SESSION_TTL_MS)).toBe(false);
});

it("篡改、错误密钥、缺段、空值都返回 false", () => {
  const token = createSessionToken(secret, now);
  const parts = token.split(".");
  const tampered = [parts[0], String(Number(parts[1]) + 1), parts[2], parts[3]].join(".");
  expect(verifySessionToken(secret, tampered, now)).toBe(false);
  expect(verifySessionToken("other", token, now)).toBe(false);
  expect(verifySessionToken(secret, "v1.x", now)).toBe(false);
  expect(verifySessionToken(secret, "", now)).toBe(false);
  expect(verifySessionToken(secret, undefined, now)).toBe(false);
  expect(verifySessionToken(secret, "v2.1.2.3", now)).toBe(false);
});

it("Cookie 名称与有效期固定为 7 天", () => {
  expect(SESSION_COOKIE).toBe("m_pi_session");
  expect(SESSION_TTL_MS).toBe(604_800_000);
});

it("令牌格式为 v1.iat.exp.sig，签名为 base64url HMAC-SHA256", () => {
  const token = createSessionToken(secret, now);
  const parts = token.split(".");
  expect(parts).toHaveLength(4);
  expect(parts[0]).toBe("v1");
  expect(parts[1]).toBe(String(now));
  expect(parts[2]).toBe(String(now + SESSION_TTL_MS));
  const expected = createHmac("sha256", secret).update("v1." + now + "." + (now + SESSION_TTL_MS)).digest("base64url");
  expect(parts[3]).toBe(expected);
});

it("篡改签发时间或非十进制时间戳返回 false", () => {
  const token = createSessionToken(secret, now);
  const parts = token.split(".");
  const tamperedIat = ["v1", String(now + 1), parts[2], parts[3]].join(".");
  expect(verifySessionToken(secret, tamperedIat, now)).toBe(false);

  const body = `v1.${now}.${now + SESSION_TTL_MS}`;
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  expect(verifySessionToken(secret, `v1.abc.${now + SESSION_TTL_MS}.${sig}`, now)).toBe(false);
  expect(verifySessionToken(secret, `v1.${now}.1e20.${sig}`, now)).toBe(false);
});
