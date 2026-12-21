import { useLayoutEffect, useRef, useState } from "react";
import { StreamPacer } from "../lib/stream-pacer";

/** Keep a single frame loop per mounted part. New chunks update its target without restarting it. */
export function useSmoothStreamText(text: string, isStreaming: boolean): string {
  const [pacer] = useState(() => new StreamPacer(text, performance.now()));
  const [shown, setShown] = useState(text.length);
  const frame = useRef<number | null>(null);
  const wasStreaming = useRef(isStreaming);
  const instant = useRef(false);

  useLayoutEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!isStreaming) return;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = () => {
      instant.current = document.hidden || Boolean(motion?.matches);
      if (!instant.current) return;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      setShown(pacer.flush(performance.now()));
    };
    update();
    document.addEventListener("visibilitychange", update);
    motion?.addEventListener?.("change", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      motion?.removeEventListener?.("change", update);
    };
  }, [isStreaming, pacer]);

  useLayoutEffect(() => {
    const now = performance.now();
    const finishing = wasStreaming.current && !isStreaming;
    wasStreaming.current = isStreaming;
    if ((!isStreaming && !finishing) || instant.current || typeof window.requestAnimationFrame !== "function") {
      pacer.snap(text, now);
      setShown(text.length);
      return;
    }

    pacer.append(text, now);
    if (finishing) pacer.finish(now);
    if (!pacer.pending) {
      setShown(text.length);
      return;
    }

    const tick = () => {
      setShown(pacer.advance(performance.now()));
      frame.current = pacer.pending ? requestAnimationFrame(tick) : null;
    };
    if (frame.current === null) frame.current = requestAnimationFrame(tick);
  }, [pacer, text, isStreaming]);

  return text.slice(0, shown);
}
