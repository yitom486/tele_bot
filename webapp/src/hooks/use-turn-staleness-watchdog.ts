import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import { api } from "@/lib/api";
import type { LiveStreamState } from "@/stores/workbench-store";

const STALENESS_THRESHOLD_MS = 15_000;
const WATCHDOG_INTERVAL_MS = 8_000;
const REALTIME_PROBE_TIMEOUT_MS = 3_000;

/**
 * Watchdog for active live streams: if no WS updates arrive for 15s (e.g. a
 * half-open mobile WebView socket), probe the WS and verify backend running
 * state via REST so completed replies never stay stuck behind a stale spinner.
 */
export function useTurnStalenessWatchdog(
  sessionId: string | null,
  liveStream: LiveStreamState | undefined,
  clearLiveStream: (sessionId: string) => void,
): void {
  const qc = useQueryClient();
  const lastLiveUpdateRef = useRef<number>(Date.now());
  const isStreaming = Boolean(liveStream);
  const liveProgressKey = liveStream
    ? `${liveStream.turnId ?? ""}:${liveStream.phase}:${liveStream.elapsedSec}:${liveStream.thoughtLength}:${liveStream.answerLength}:${liveStream.toolCount}`
    : "";

  useEffect(() => {
    if (isStreaming) {
      lastLiveUpdateRef.current = Date.now();
    }
  }, [liveProgressKey, isStreaming]);

  useEffect(() => {
    if (!sessionId || !isStreaming) return;
    let cancelled = false;
    const watchdog = window.setInterval(() => {
      if (cancelled) return;
      if (Date.now() - lastLiveUpdateRef.current < STALENESS_THRESHOLD_MS) return;
      probeRealtimeConnection(REALTIME_PROBE_TIMEOUT_MS);
      void api
        .getSessionState(sessionId, false)
        .then((res) => {
          if (cancelled) return;
          if (!res.view.isTurnRunning) {
            void qc
              .refetchQueries({ queryKey: ["session-turns", sessionId] })
              .finally(() => {
                if (!cancelled) clearLiveStream(sessionId);
              });
            void qc.invalidateQueries({ queryKey: ["sessions"] });
          } else {
            lastLiveUpdateRef.current = Date.now();
          }
        })
        .catch(() => undefined);
    }, WATCHDOG_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(watchdog);
    };
  }, [sessionId, isStreaming, qc, clearLiveStream]);
}
