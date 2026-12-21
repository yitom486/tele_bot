// Exact critically damped spring, in CSS pixels and milliseconds. Carry velocity
// across new chunks and keep fractional positions even on integer scrollTop engines.
export function stepFollowSpring(top: number, velocity: number, bottom: number, elapsedMs: number, liveViewport?: number) {
  const gap = bottom - top;
  if (gap <= 0.5) return { top: bottom, velocity: 0 };
  const dt = Math.max(0, elapsedMs);
  // Live prose should glide across a line wrap. Large inserts must still catch up.
  if (dt >= 250) return { top: bottom, velocity: 0 };
  const threshold = liveViewport ? Math.max(100, liveViewport * 0.3) : 0;
  const excess = Math.max(0, gap - threshold);
  const cap = liveViewport ? 0.86 + excess / 260 : Infinity;
  const rate = liveViewport ? 0.019 + 0.008 * Math.min(1, gap / threshold) : 0.036;
  if (liveViewport) velocity = Math.min(velocity, cap, rate * gap);
  const decay = Math.exp(-rate * dt);
  const slope = rate * gap - velocity;
  const remaining = (gap + slope * dt) * decay;
  if (remaining <= 0.5) return { top: bottom, velocity: 0 };
  return {
    top: liveViewport ? Math.min(top + dt * cap, bottom - remaining) : bottom - remaining,
    velocity: Math.min(cap, (velocity + rate * slope * dt) * decay),
  };
}

/** Rubber-band only the excess drag beyond the beginning of a scrollable transcript. */
export function topPullOffset(drag: number): number {
  return -42 * Math.expm1(-Math.max(0, drag) / 104);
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
