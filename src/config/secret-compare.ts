import { timingSafeEqual } from "node:crypto";

/** Constant-time string compare used for webhook secrets (see also webapp/auth.ts). */
export function timingSafeEqualText(provided: string, expected: string): boolean {
  const actualBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function isHttpsPublicUrl(url: string): boolean {
  return /^https:\/\//i.test(url.trim());
}
