import { useEffect, useRef, useSyncExternalStore, type RefObject, type TouchEvent } from "react";
import { topPullOffset } from "@/lib/scroll-follow";

const motionPreference = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => motionPreference?.matches ?? false;

function subscribeMotionPreference(notify: () => void) {
  motionPreference?.addEventListener("change", notify);
  return () => motionPreference?.removeEventListener("change", notify);
}

export function useTranscriptReducedMotion() {
  return useSyncExternalStore(subscribeMotionPreference, prefersReducedMotion, () => false);
}

// Let code blocks and tool output consume their own vertical gestures.
export function nestedScrollTarget(target: EventTarget, viewport: HTMLElement) {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== viewport;
    node = node.parentElement
  ) {
    if (node.hasAttribute("data-scrollable")) return true;
    if (
      node.scrollHeight > node.clientHeight + 1 &&
      /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)
    ) {
      return true;
    }
  }
  return false;
}

export function useTranscriptTouch(
  contentRef: RefObject<HTMLDivElement | null>,
  reducedMotion: boolean,
  pause: () => void,
) {
  const origin = useRef<{ x: number; y: number; pull: boolean } | null>(null);
  const rebound = useRef<Animation | null>(null);

  useEffect(() => {
    if (reducedMotion) {
      if (origin.current) origin.current.pull = false;
      if (contentRef.current) contentRef.current.style.translate = "";
    }
    return () => rebound.current?.cancel();
  }, [contentRef, reducedMotion]);

  function end() {
    origin.current = null;
    const content = contentRef.current;
    if (!content?.style.translate) return;
    const translate = content.style.translate;
    content.style.translate = "";
    if (!reducedMotion && content.animate) {
      rebound.current = content.animate([{ translate }, { translate: "0 0" }], {
        duration: 270,
        easing: "cubic-bezier(.2,.86,.3,1)",
      });
    }
  }

  function start(event: TouchEvent<HTMLElement>) {
    end();
    rebound.current?.cancel();
    const el = event.currentTarget;
    const point = event.touches[0];
    if (event.touches.length !== 1 || !point || nestedScrollTarget(event.target, el)) return;
    origin.current = {
      x: point.clientX,
      y: point.clientY,
      // iOS WebKit supplies its own rubber band. Never override native scrollTop or momentum.
      pull: !prefersReducedMotion() && el.scrollTop <= 0 && !CSS.supports("-webkit-touch-callout", "none"),
    };
  }

  function move(event: TouchEvent<HTMLElement>) {
    const from = origin.current;
    const point = event.touches[0];
    const content = contentRef.current;
    if (!from || !point || !content) return;
    if (event.touches.length !== 1) return end();
    const dy = point.clientY - from.y;
    const viewport = event.currentTarget;
    if (viewport.scrollHeight <= viewport.clientHeight + 1) return;
    if (dy > 5 && dy > Math.abs(point.clientX - from.x)) {
      pause();
      if (from.pull && viewport.scrollTop === 0) {
        content.style.translate = `0 ${topPullOffset(dy - 5)}px`;
      }
    } else if (from.pull) {
      content.style.translate = "";
    }
  }

  return { start, move, end };
}
