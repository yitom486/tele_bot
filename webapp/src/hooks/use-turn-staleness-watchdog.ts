import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import type { TurnRecordDto } from "@shared/contracts";
import { isFinalPhase } from "@/lib/realtime-sync";
import { api } from "@/lib/api";
import { useWorkbenchStore, type LiveStreamState } from "@/stores/workbench-store";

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

  useEffect(() => {
    if (liveStream) {
      lastLiveUpdateRef.current = Date.now();
    }
  }, [liveStream]);

  useEffect(() => {
    if (!sessionId || !isStreaming) return;
    let cancelled = false;
    let checking = false;
    const watchdog = window.setInterval(() => {
      if (cancelled || checking) return;
      if (Date.now() - lastLiveUpdateRef.current < STALENESS_THRESHOLD_MS) return;
      lastLiveUpdateRef.current = Date.now();
      probeRealtimeConnection(REALTIME_PROBE_TIMEOUT_MS);
      const current = useWorkbenchStore.getState().liveStreams[sessionId];
      // During a cold start the optimistic stream precedes the runtime's running flag.
      if (!current?.turnId) return;
      checking = true;
      const stillCurrent = () =>
        !cancelled && useWorkbenchStore.getState().liveStreams[sessionId] === current;
      void api
        .getSessionState(sessionId, false)
        .then(async (res) => {
          if (!stillCurrent() || res.view?.isTurnRunning !== false) return;
          // Silence and an idle snapshot alone cannot prove that this turn finished.
          const queryKey = ["session-turns", sessionId];
          await qc.refetchQueries({ queryKey }, { throwOnError: true });
          const turns = qc.getQueryData<TurnRecordDto[]>(queryKey);
          const match = turns?.find((turn) => turn.id === current.turnId);
          if (!stillCurrent() || !isFinalPhase(match?.phase)) return;
          clearLiveStream(sessionId);
          void qc.invalidateQueries({ queryKey: ["sessions"] });
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    }, WATCHDOG_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(watchdog);
    };
  }, [sessionId, isStreaming, qc, clearLiveStream]);
}
