import { useEffect, useMemo, useRef, useState } from "react";
import { getComplexMarkdownRanges, paceComplexMarkdown } from "../lib/streaming-markdown";

const SMOOTHING_TIME_CONSTANT_MS = 60;

/**
 * Keep fractional progress so more frequent callbacks do not speed up a burst
 * by rounding up one character on every frame.
 */
export function computeNextStreamPosition(
  currentLen: number,
  targetLen: number,
  dtMs: number,
): number {
  if (targetLen <= currentLen) return targetLen;
  const remaining = targetLen - currentLen;
  if (remaining <= 2) return targetLen;
  return currentLen - remaining * Math.expm1(-Math.max(dtMs, 0) / SMOOTHING_TIME_CONSTANT_MS);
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
 * - Uses the WebView's animation frames and elapsed time for newly appended prose.
 * - Releases complex Markdown in batches instead of animating each character.
 * - Immediately returns full `text` synchronously when `isStreaming` is false.
 */
export function useSmoothStreamText(text: string, isStreaming: boolean): string {
  const [displayedLen, setDisplayedLen] = useState<number>(() => text.length);
  const displayedLenRef = useRef(displayedLen);
  const positionRef = useRef(displayedLen);
  const complexRanges = useMemo(
    () => isStreaming ? getComplexMarkdownRanges(text) : [],
    [text, isStreaming],
  );
  const targetRef = useRef({ text, complexRanges });
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const lastPaintTimeRef = useRef(-Infinity);

  useEffect(() => {
    const isAppend = text.startsWith(targetRef.current.text);
    targetRef.current = { text, complexRanges };
    if (
      !isStreaming ||
      !isAppend ||
      typeof window.requestAnimationFrame !== "function" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      displayedLenRef.current = text.length;
      positionRef.current = text.length;
      lastPaintTimeRef.current = -Infinity;
      setDisplayedLen(text.length);
      return;
    }

    if (displayedLenRef.current >= text.length) {
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      const { text: target, complexRanges: ranges } = targetRef.current;
      const cur = displayedLenRef.current;
      if (cur >= target.length) {
        rafRef.current = null;
        return;
      }
      const dt = now - lastFrameTimeRef.current;
      lastFrameTimeRef.current = now;
      const nextPosition = computeNextStreamPosition(positionRef.current, target.length, dt);
      const pacedPosition = paceComplexMarkdown(
        ranges, cur, nextPosition, now - lastPaintTimeRef.current,
      );
      const safeNext = snapToSafeCodepointEnd(target, Math.floor(pacedPosition));
      positionRef.current = Math.max(pacedPosition, safeNext);
      if (safeNext > cur) {
        displayedLenRef.current = safeNext;
        lastPaintTimeRef.current = now;
        setDisplayedLen(safeNext);
      }

      if (safeNext < target.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [text, complexRanges, isStreaming]);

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
