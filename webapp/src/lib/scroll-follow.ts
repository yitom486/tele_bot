const FOLLOW_TIME_CONSTANT_MS = 34;

/** Move toward a bottom that may still be growing, with the same timing across refresh rates. */
export function getNextFollowScrollTop(top: number, bottom: number, elapsedMs: number): number {
  const remaining = bottom - top;
  if (remaining <= 2) return bottom;
  const fraction = -Math.expm1(-Math.max(0, elapsedMs) / FOLLOW_TIME_CONSTANT_MS);
  return top + Math.min(remaining, Math.max(1, remaining * fraction));
}
