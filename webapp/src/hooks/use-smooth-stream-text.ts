import { useEffect, useRef, useState } from "react";

const SMOOTHING_HORIZON_MS = 140;

/**
 * Computes the next monotonically increasing character count for adaptive
 * smooth streaming. Small steady chunks (<= 2 chars) appear immediately with
 * zero lag; large bursty chunks (e.g. Codex 40-100 char flushes) glide out
 * smoothly across ~180-240ms without ever falling far behind.
 */
export function computeNextStreamLength(
  currentLen: number,
  targetLen: number,
  dtMs: number,
): number {
  if (targetLen <= currentLen) return targetLen;
  const remaining = targetLen - currentLen;
  if (remaining <= 2) return targetLen;
  const clampedDt = Math.min(Math.max(dtMs, 8), 50);
  const step = Math.max(1, Math.ceil((remaining * clampedDt) / SMOOTHING_HORIZON_MS));
  return Math.min(targetLen, currentLen + step);
}

/**
 * Avoids slicing a UTF-16 surrogate pair (e.g. emoji) in half.
 */
export function snapToSafeCodepointEnd(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(idx, text.length));
  const prevCode = text.charCodeAt(idx - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return Math.min(text.length, idx + 1);
  }
  return idx;
}

/**
 * Monotonic, non-replaying adaptive smooth stream text hook:
 * - Initializes to `text.length` on mount so switching tabs or mid-stream
 *   reconnection NEVER replays already-visible text from character 0.
 * - Smooths newly appended bursts at 60fps via `requestAnimationFrame`.
 * - Immediately returns full `text` synchronously when `isStreaming` is false.
 */
export function useSmoothStreamText(text: string, isStreaming: boolean): string {
  const [displayedLen, setDisplayedLen] = useState<number>(() => text.length);
  const displayedLenRef = useRef(displayedLen);
  const targetTextRef = useRef(text);
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);

  targetTextRef.current = text;

  // Reset immediately if streaming stops or text shrinks/replaces (e.g. new session)
  if (!isStreaming) {
    displayedLenRef.current = text.length;
  } else if (displayedLenRef.current > text.length) {
    displayedLenRef.current = text.length;
  }

  useEffect(() => {
    if (!isStreaming) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      displayedLenRef.current = text.length;
      setDisplayedLen(text.length);
      return;
    }

    if (displayedLenRef.current >= text.length) {
      return;
    }

    if (
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      displayedLenRef.current = text.length;
      setDisplayedLen(text.length);
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      const target = targetTextRef.current;
      const cur = displayedLenRef.current;
      if (cur >= target.length) {
        rafRef.current = null;
        return;
      }
      const dt = now - lastFrameTimeRef.current;
      lastFrameTimeRef.current = now;
      const rawNext = computeNextStreamLength(cur, target.length, dt);
      const safeNext = snapToSafeCodepointEnd(target, rawNext);
      displayedLenRef.current = safeNext;
      setDisplayedLen(safeNext);

      if (safeNext < target.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [text, isStreaming]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  if (!isStreaming || displayedLen >= text.length) {
    return text;
  }
  return text.slice(0, snapToSafeCodepointEnd(text, displayedLen));
}
