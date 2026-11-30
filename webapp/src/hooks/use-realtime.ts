import { useEffect } from "react";
import type { TurnRecordDto, WebAppRealtimeEvent } from "@shared/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { computeReconnectInvalidations } from "@/lib/realtime-sync";
import { appendAuthQueryParams } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";

type WsEvent = WebAppRealtimeEvent;

export function useRealtimeSocket(): void {
  const qc = useQueryClient();
  const setWsConnected = useWorkbenchStore((s) => s.setWsConnected);
  const hydrateLiveStreams = useWorkbenchStore((s) => s.hydrateLiveStreams);
  const upsertLiveStream = useWorkbenchStore((s) => s.upsertLiveStream);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const hydratePendingPermissions = useWorkbenchStore((s) => s.hydratePendingPermissions);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const hydrateQueuedPrompts = useWorkbenchStore((s) => s.hydrateQueuedPrompts);
  const setSessionQueuedPrompts = useWorkbenchStore((s) => s.setSessionQueuedPrompts);
  const selectTurn = useWorkbenchStore((s) => s.selectTurn);

  useEffect(() => {
    let closed = false;
    let hasConnectedOnce = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams();
      appendAuthQueryParams(params);

      const url = `${proto}//${window.location.host}/ws?${params.toString()}`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          retryTimer = setTimeout(connect, 2500);
        }
      };

      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as WsEvent;
          if (data.type === "hello") {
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
            void qc.invalidateQueries({ queryKey: ["bootstrap"] });
            if (data.sessionId) {
              void qc.invalidateQueries({ queryKey: ["session-state", data.sessionId] });
            }
          } else if (data.type === "quota_updated") {
            void qc.invalidateQueries({ queryKey: ["sessions"] });
            void qc.invalidateQueries({ queryKey: ["session-state", data.sessionId] });
          } else if (data.type === "turn_delta") {
            upsertLiveStream(data.payload);
          } else if (data.type === "turn_finished") {
            if (data.turn) {
              const finishedTurn = data.turn;
              qc.setQueryData<TurnRecordDto[]>(["session-turns", data.sessionId], (prev) => {
                const list = prev ?? [];
                if (list.some((t) => t.id === finishedTurn.id)) {
                  return list.map((t) => (t.id === finishedTurn.id ? finishedTurn : t));
                }
                return [finishedTurn, ...list];
              });
              clearLiveStream(data.sessionId);
            } else {
              void qc
                .refetchQueries({ queryKey: ["session-turns", data.sessionId] })
                .finally(() => clearLiveStream(data.sessionId));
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

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, [
    qc,
    setWsConnected,
    hydrateLiveStreams,
    upsertLiveStream,
    clearLiveStream,
    hydratePendingPermissions,
    upsertPendingPermission,
    removePendingPermission,
    hydrateQueuedPrompts,
    setSessionQueuedPrompts,
    selectTurn,
  ]);
}
