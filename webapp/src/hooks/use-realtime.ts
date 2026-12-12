import { useEffect } from "react";
import type { LiveStreamDeltaDto, TurnRecordDto, WebAppRealtimeEvent } from "@shared/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { computeReconnectInvalidations } from "@/lib/realtime-sync";
import { appendAuthQueryParams } from "@/lib/platform";
import { writeCachedSessionTurns } from "@/lib/session-cache";
import { useWorkbenchStore } from "@/stores/workbench-store";

type WsEvent = WebAppRealtimeEvent;

const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 8_000;
const FOREGROUND_PONG_TIMEOUT_MS = 3_000;
const HIDDEN_REFETCH_THRESHOLD_MS = 10_000;

let activeProbeFn: ((timeoutMs?: number) => void) | null = null;

/**
 * Triggers an immediate heartbeat probe on the active `/ws` connection.
 * If the socket is a half-open zombie (common after mobile WebView sleep or Cloudflare Tunnel idle),
 * it forces a close and immediate reconnect within `timeoutMs`.
 */
export function probeRealtimeConnection(timeoutMs = FOREGROUND_PONG_TIMEOUT_MS): void {
  activeProbeFn?.(timeoutMs);
}

export function useRealtimeSocket(): void {
  const qc = useQueryClient();
  const setWsConnected = useWorkbenchStore((s) => s.setWsConnected);
  const hydrateLiveStreams = useWorkbenchStore((s) => s.hydrateLiveStreams);
  const batchUpsertLiveStreams = useWorkbenchStore((s) => s.batchUpsertLiveStreams);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const hydratePendingPermissions = useWorkbenchStore((s) => s.hydratePendingPermissions);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const hydrateQueuedPrompts = useWorkbenchStore((s) => s.hydrateQueuedPrompts);
  const setSessionQueuedPrompts = useWorkbenchStore((s) => s.setSessionQueuedPrompts);
  const reconcileSessionQueuedPrompts = useWorkbenchStore((s) => s.reconcileSessionQueuedPrompts);
  const selectTurn = useWorkbenchStore((s) => s.selectTurn);

  useEffect(() => {
    let closed = false;
    let hasConnectedOnce = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;
    let hiddenAt: number | null = null;
    let pendingDeltas: LiveStreamDeltaDto[] = [];
    let deltaFlushRaf: number | null = null;

    const flushPendingDeltas = () => {
      if (deltaFlushRaf !== null) {
        window.cancelAnimationFrame(deltaFlushRaf);
        deltaFlushRaf = null;
      }
      if (pendingDeltas.length === 0) return;
      const batch = pendingDeltas;
      pendingDeltas = [];
      batchUpsertLiveStreams(batch);
    };

    const enqueueDelta = (payload: LiveStreamDeltaDto) => {
      pendingDeltas.push(payload);
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushPendingDeltas();
        return;
      }
      if (deltaFlushRaf === null) {
        deltaFlushRaf = window.requestAnimationFrame(() => {
          deltaFlushRaf = null;
          flushPendingDeltas();
        });
      }
    };

    const clearHeartbeatTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (pongTimer) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
    };

    const scheduleReconnect = (delayMs = 2500) => {
      if (closed || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const sendPing = (timeoutMs = PONG_TIMEOUT_MS) => {
      if (closed) return;
      const current = ws;
      if (!current || current.readyState === WebSocket.CLOSED || current.readyState === WebSocket.CLOSING) {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        connect();
        return;
      }
      if (current.readyState !== WebSocket.OPEN) return;

      if (pongTimer) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      try {
        current.send('{"type":"ping"}');
      } catch {
        setWsConnected(false);
        try {
          current.close();
        } catch {
          // ignore
        }
        scheduleReconnect(300);
        return;
      }

      pongTimer = setTimeout(() => {
        pongTimer = null;
        if (ws === current && !closed) {
          // Half-open zombie socket: force close and immediately reconnect
          setWsConnected(false);
          try {
            current.close();
          } catch {
            // ignore
          }
          ws = null;
          scheduleReconnect(200);
        }
      }, timeoutMs);
    };

    const connect = () => {
      if (closed) return;
      clearHeartbeatTimers();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams();
      appendAuthQueryParams(params);

      const url = `${proto}//${window.location.host}/ws?${params.toString()}`;
      const socket = new WebSocket(url);
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket || closed) return;
        setWsConnected(true);
        pingTimer = setInterval(() => {
          sendPing(PONG_TIMEOUT_MS);
        }, PING_INTERVAL_MS);
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        clearHeartbeatTimers();
        setWsConnected(false);
        ws = null;
        if (!closed) {
          scheduleReconnect(2500);
        }
      };

      socket.onerror = () => {
        if (ws !== socket) return;
        setWsConnected(false);
      };

      socket.onmessage = (ev) => {
        if (ws !== socket) return;
        // Any inbound frame proves the connection is alive
        if (pongTimer) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        try {
          const data = JSON.parse(String(ev.data)) as WsEvent;
          if (data.type === "pong") {
            return;
          }
          if (data.type === "hello") {
            flushPendingDeltas();
            const storeSnapshot = useWorkbenchStore.getState();
            const prevLiveStreamSessionIds = Object.keys(storeSnapshot.liveStreams);
            const activeStreams = data.activeStreams ?? [];
            hydrateLiveStreams(activeStreams);
            hydratePendingPermissions(data.pendingPermissions ?? []);
            hydrateQueuedPrompts(data.queuedPrompts ?? []);
            const sync = computeReconnectInvalidations({
              isReconnect: hasConnectedOnce,
              prevLiveStreamSessionIds,
              nextActiveStreams: activeStreams,
              selectedSessionId: storeSnapshot.selectedSessionId,
            });
            hasConnectedOnce = true;
            if (sync.invalidateBootstrapAndSessions) {
              void qc.invalidateQueries({ queryKey: ["sessions"] });
              void qc.invalidateQueries({ queryKey: ["bootstrap"] });
              for (const sid of sync.sessionIdsToRefresh) {
                void qc.invalidateQueries({ queryKey: ["session-turns", sid] });
                void qc.invalidateQueries({ queryKey: ["session-state", sid] });
              }
            }
          } else if (data.type === "queue_updated") {
            setSessionQueuedPrompts(data.sessionId, data.items);
          } else if (data.type === "permission_requested") {
            upsertPendingPermission(data.payload);
          } else if (data.type === "permission_resolved") {
            removePendingPermission(data.token);
          } else if (data.type === "session_updated") {
            void qc.invalidateQueries({ queryKey: ["sessions"] });
            if (data.sessionId) {
              void qc.invalidateQueries({ queryKey: ["session-state", data.sessionId] });
            }
          } else if (data.type === "quota_updated") {
            void qc.invalidateQueries({ queryKey: ["sessions"] });
            void qc.invalidateQueries({ queryKey: ["session-state", data.sessionId] });
          } else if (data.type === "turn_delta") {
            enqueueDelta(data.payload);
          } else if (data.type === "turn_finished") {
            flushPendingDeltas();
            const finishedAt = Date.now();
            const clearGuard = {
              ...(data.turnId ? { expectedTurnId: data.turnId } : {}),
              maxStartedAt: finishedAt,
            };
            if (data.turn) {
              const finishedTurn = data.turn;
              const updated = qc.setQueryData<TurnRecordDto[]>(
                ["session-turns", data.sessionId],
                (prev) => {
                  const list = prev ?? [];
                  if (list.some((t) => t.id === finishedTurn.id)) {
                    return list.map((t) => (t.id === finishedTurn.id ? finishedTurn : t));
                  }
                  return [finishedTurn, ...list];
                },
              );
              if (updated) {
                writeCachedSessionTurns(data.sessionId, updated);
              }
              clearLiveStream(data.sessionId, clearGuard);
            } else {
              void qc
                .refetchQueries({ queryKey: ["session-turns", data.sessionId] })
                .finally(() => clearLiveStream(data.sessionId, clearGuard));
            }
            void qc.invalidateQueries({ queryKey: ["sessions"] });
            void qc.invalidateQueries({ queryKey: ["session-state", data.sessionId] });
            const cur = useWorkbenchStore.getState();
            if (cur.selectedSessionId === data.sessionId && cur.activeTab === "reader" && data.turnId) {
              selectTurn(data.turnId);
            }
          }
        } catch {
          // ignore malformed ws message
        }
      };
    };

    const refreshSelectedSessionQueue = () => {
      if (closed) return;
      const sid = useWorkbenchStore.getState().selectedSessionId;
      if (!sid) return;
      const startRev = useWorkbenchStore.getState().queueRevisions[sid] ?? 0;
      void api
        .listQueue(sid)
        .then((res) => {
          if (closed) return;
          reconcileSessionQueuedPrompts(sid, res.items, startRev);
        })
        .catch(() => undefined);
    };

    const handleResumeFromBackground = () => {
      if (closed) return;
      const hiddenDurationMs = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = null;
      sendPing(FOREGROUND_PONG_TIMEOUT_MS);
      refreshSelectedSessionQueue();

      // If the Mini App was backgrounded for a while, proactively refresh the visible session
      if (hiddenDurationMs >= HIDDEN_REFETCH_THRESHOLD_MS) {
        const sid = useWorkbenchStore.getState().selectedSessionId;
        void qc.invalidateQueries({ queryKey: ["sessions"] });
        if (sid) {
          void qc.invalidateQueries({ queryKey: ["session-turns", sid] });
          void qc.invalidateQueries({ queryKey: ["session-state", sid] });
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
      } else if (document.visibilityState === "visible") {
        handleResumeFromBackground();
      }
    };

    const onOnline = () => {
      sendPing(FOREGROUND_PONG_TIMEOUT_MS);
      refreshSelectedSessionQueue();
    };

    activeProbeFn = sendPing;
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", handleResumeFromBackground);

    connect();
    return () => {
      closed = true;
      if (activeProbeFn === sendPing) activeProbeFn = null;
      flushPendingDeltas();
      clearHeartbeatTimers();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", handleResumeFromBackground);
      ws?.close();
      ws = null;
    };
  }, [
    qc,
    setWsConnected,
    hydrateLiveStreams,
    batchUpsertLiveStreams,
    clearLiveStream,
    hydratePendingPermissions,
    upsertPendingPermission,
    removePendingPermission,
    hydrateQueuedPrompts,
    setSessionQueuedPrompts,
    reconcileSessionQueuedPrompts,
    selectTurn,
  ]);
}
