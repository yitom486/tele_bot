const FOLLOW_TIME_CONSTANT_MS = 34;

/** Move toward a bottom that may still be growing, with the same timing across refresh rates. */
export function getNextFollowScrollTop(top: number, bottom: number, elapsedMs: number): number {
  const remaining = bottom - top;
  if (remaining <= 2) return bottom;
  const fraction = -Math.expm1(-Math.max(0, elapsedMs) / FOLLOW_TIME_CONSTANT_MS);
  return top + Math.min(remaining, Math.max(1, remaining * fraction));
}

/**
 * Returns the scrollTop delta needed to restore an anchored message's position in the viewport
 * after content above it changes height or older messages are prepended.
 */
export function computeAnchorScrollDelta(
  currentTopInViewport: number,
  savedOffsetTop: number,
  deadzonePx = 1,
): number {
  const delta = currentTopInViewport - savedOffsetTop;
  return Math.abs(delta) > deadzonePx ? delta : 0;
}

/** Rows are laid out vertically. Read only the positions needed to locate the viewport. */
export function firstPositionAfter(length: number, threshold: number, read: (index: number) => number) {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (read(middle) <= threshold) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function pairMessageReplies<T extends { dataset: { from?: string } }>(messages: T[]) {
  const replies = new Map<T, T>();
  let question: T | undefined;
  for (const message of messages) {
    if (message.dataset.from === "user") {
      question = message;
    } else if (question && message.dataset.from === "assistant") {
      replies.set(question, message);
      question = undefined;
    }
  }
  return replies;
}
