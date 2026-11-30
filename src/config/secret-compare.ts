import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time string compare used for webhook secrets (length-independent via SHA-256). */
export function timingSafeEqualText(provided: string, expected: string): boolean {
  const actualBuf = createHash("sha256").update(provided).digest();
  const expectedBuf = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function isHttpsPublicUrl(url: string): boolean {
  return /^https:\/\//i.test(url.trim());
}
