import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "m_pi_session";
export const SESSION_TTL_MS = 604_800_000;

const VERSION = "v1";

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

export function createSessionToken(secret: string, nowMs: number): string {
  const body = `${VERSION}.${nowMs}.${nowMs + SESSION_TTL_MS}`;
  return `${body}.${sign(secret, body)}`;
}

export function verifySessionToken(secret: string, token: string | undefined, nowMs: number): boolean {
  try {
    if (typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== VERSION) return false;
    const iat = parts[1];
    const exp = parts[2];
    const sig = parts[3];
    if (!iat || !exp || !sig || !/^\d+$/.test(iat) || !/^\d+$/.test(exp)) return false;
    if (Number(exp) <= nowMs) return false;

    const expected = sign(secret, `${VERSION}.${iat}.${exp}`);
    if (sig.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(sig, "base64url"), Buffer.from(expected, "base64url"));
  } catch {
    return false;
  }
}
