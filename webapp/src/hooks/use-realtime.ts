import { useEffect } from "react";
import type {
  LiveStreamDeltaDto,
  TurnRecordDto,
  WebAppClientMessage,
  WebAppRealtimeEvent,
} from "@shared/contracts";
import { isAuthRequiredMessage } from "@shared/acp-format";
import { useQueryClient } from "@tanstack/react-query";
import { api, type SessionRuntimeView, type SessionSummary } from "@/lib/api";
import { computeReconnectInvalidations, reconnectDelay } from "@/lib/realtime-sync";
import { connection } from "@/lib/connection";
import type { SocketLike } from "@/lib/webrtc-transport";
import { appendAuthQueryParams, haptic } from "@/lib/platform";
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

export function useRealtimeSocket(enabled = true): void {
  const qc = useQueryClient();
  const setWsConnected = useWorkbenchStore((s) => s.setWsConnected);
  const applyRealtimeSnapshot = useWorkbenchStore((s) => s.applyRealtimeSnapshot);
  const batchUpsertLiveStreams = useWorkbenchStore((s) => s.batchUpsertLiveStreams);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const setSessionQueuedPrompts = useWorkbenchStore((s) => s.setSessionQueuedPrompts);
  const reconcileSessionQueuedPrompts = useWorkbenchStore((s) => s.reconcileSessionQueuedPrompts);
  const pushInAppNotification = useWorkbenchStore((s) => s.pushInAppNotification);
  const upsertAuthFlow = useWorkbenchStore((s) => s.upsertAuthFlow);
  const selectTurn = useWorkbenchStore((s) => s.selectTurn);

  useEffect(() => {
    if (!enabled) {
      setWsConnected(false);
      return;
    }
    let closed = false;
    let hasConnectedOnce = false;
    let ws: SocketLike | null = null;
    let socketRouteKey = "";
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;
    let pongDeadline = 0;
    let failures = 0;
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
      clearTimeout(handshakeTimer);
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
      }, reconnectDelay(failures++, delayMs));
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

      const deadline = performance.now() + timeoutMs;
      if (pongTimer) {
        // A foreground probe can shorten the background deadline, never extend it.
        if (deadline >= pongDeadline) return;
        clearTimeout(pongTimer);
      } else {
        try {
          current.send('{"type":"ping"}');
        } catch {
          ws = null;
          clearHeartbeatTimers();
          setWsConnected(false);
          scheduleReconnect(300);
          current.close();
          return;
        }
      }
      pongDeadline = deadline;
      pongTimer = setTimeout(() => {
        pongTimer = null;
        if (ws === current && !closed) {
          // A late chat pong alone does not prove that the whole DataChannel failed.
          if (socketRouteKey === "webrtc") {
            if (connection.snapshot().recoveringIce) return;
            void connection.keepAlive();
          }
          // Half-open zombie socket: force close and immediately reconnect
          ws = null;
          clearHeartbeatTimers();
          setWsConnected(false);
          scheduleReconnect(200);
          current.close();
          if (socketRouteKey !== "webrtc") connection.failed(socketRouteKey);
        }
      }, timeoutMs);
    };

    const connect = () => {
      if (closed) return;
      clearHeartbeatTimers();
      const previous = ws;
      ws = null;
      if (previous && (previous.readyState === WebSocket.OPEN || previous.readyState === WebSocket.CONNECTING)) {
        try {
          previous.close();
        } catch {
          // ignore
        }
      }

      const params = new URLSearchParams();
      appendAuthQueryParams(params);

      socketRouteKey = connection.routeKey();
      let opened: ReturnType<typeof connection.openSocket>;
      try {
        opened = connection.openSocket("/ws", params);
      } catch {
        setWsConnected(false);
        scheduleReconnect(500);
        connection.failed(socketRouteKey, "聊天连接建立失败");
        return;
      }
      socketRouteKey = opened.routeKey;
      const socket = opened.socket;
      ws = socket;
      handshakeTimer = setTimeout(() => {
        if (ws !== socket || closed) return;
        ws = null;
        clearHeartbeatTimers();
        setWsConnected(false);
        socket.close();
        scheduleReconnect(500);
        connection.failed(socketRouteKey, "聊天握手超时");
      }, socketRouteKey ? 6_000 : 12_000);

      const sendPresence = (visibleOverride?: boolean) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const visible =
          visibleOverride ?? (typeof document === "undefined" || document.visibilityState === "visible");
        const activeSessionId = useWorkbenchStore.getState().selectedSessionId;
        const msg: WebAppClientMessage = {
          type: "presence",
          visible,
          activeSessionId,
        };
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          // ignore closing socket
        }
      };

      const resolveSessionTitle = (sessionId: string): string => {
        const list = qc.getQueryData<SessionSummary[]>(["sessions"]);
        return list?.find((s) => s.id === sessionId)?.displayTitle ?? "会话";
      };

      const maybeFireBrowserNotification = (title: string, body: string) => {
        if (
          typeof document === "undefined" ||
          document.visibilityState === "visible" ||
          typeof Notification === "undefined" ||
          Notification.permission !== "granted"
        ) {
          return;
        }
        try {
          new Notification(title, { body });
        } catch {
          // ignore restricted WebView Notification API
        }
      };

      socket.onopen = () => {
        if (ws !== socket || closed) return;
        sendPresence();
        pingTimer = setInterval(() => {
          sendPing(PONG_TIMEOUT_MS);
        }, PING_INTERVAL_MS);
      };

      socket.onclose = (event) => {
        if (ws !== socket) return;
        clearHeartbeatTimers();
        setWsConnected(false);
        ws = null;
        if (!closed) {
          scheduleReconnect(event.code === 4001 ? 100 : 2500);
          if (event.code !== 4001) connection.failed(socketRouteKey);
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
            if (!data.ok) {
              socket.close();
              return;
            }
            flushPendingDeltas();
            const storeSnapshot = useWorkbenchStore.getState();
            applyRealtimeSnapshot(data);
            failures = 0;
            clearTimeout(handshakeTimer);
            const sync = computeReconnectInvalidations({
              isReconnect: hasConnectedOnce,
              previousStreams: Object.values(storeSnapshot.liveStreams),
              nextActiveStreams: data.activeStreams ?? [],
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
            const cur = useWorkbenchStore.getState();
            const isHidden =
              typeof document !== "undefined" && document.visibilityState !== "visible";
            const isLookingAtSession =
              !isHidden &&
              cur.activeTab === "reader" &&
              cur.selectedSessionId === data.payload.sessionId;
            if (!isLookingAtSession) {
              const title = resolveSessionTitle(data.payload.sessionId);
              const kind = data.payload.requestKind === "question" ? "question" : "permission";
              haptic("medium");
              pushInAppNotification({
                id: `perm:${data.payload.token}`,
                sessionId: data.payload.sessionId,
                sessionTitle: title,
                kind,
                summary: data.payload.title,
              });
              maybeFireBrowserNotification(
                kind === "question" ? `待选择 · ${title}` : `待审批 · ${title}`,
                data.payload.title,
              );
            }
          } else if (data.type === "permission_resolved") {
            removePendingPermission(data.token);
          } else if (data.type === "auth_flow_updated") {
            upsertAuthFlow(data.payload);
            if (data.payload.status === "succeeded") {
              void qc.invalidateQueries({ queryKey: ["sessions"] });
              void qc.invalidateQueries({ queryKey: ["session-state", data.payload.sessionId] });
            }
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
                  // An evicted session needs a full first page on reopen, not one fresh row.
                  if (!prev) return undefined;
                  const list = prev;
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
            const isHidden =
              typeof document !== "undefined" && document.visibilityState !== "visible";
            const isLookingAtSession =
              !isHidden && cur.activeTab === "reader" && cur.selectedSessionId === data.sessionId;
            if (isLookingAtSession && data.turnId) {
              selectTurn(data.turnId);
            } else if (!isLookingAtSession) {
              const title = resolveSessionTitle(data.sessionId);
              const isErr = data.turn?.phase === "error";
              const rawSummary = isErr
                ? data.turn?.errorMessage || "执行出错，点击查看详情"
                : (data.turn?.answerMarkdown || "已完成回复")
                    .replace(/[#*`>_~[\]()]/g, " ")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 72);
              haptic(isErr ? "error" : "success");
              pushInAppNotification({
                id: `turn:${data.turnId}`,
                sessionId: data.sessionId,
                sessionTitle: title,
                kind: isErr ? "error" : "done",
                summary: rawSummary || "已完成回复",
              });
              maybeFireBrowserNotification(
                isErr ? `出错 · ${title}` : `新回复 · ${title}`,
                rawSummary || "已完成回复",
              );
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
      const { queueRevisions, snapshotRevision } = useWorkbenchStore.getState();
      void api
        .listQueue(sid)
        .then((res) => {
          if (closed) return;
          reconcileSessionQueuedPrompts(sid, res.items, queueRevisions[sid] ?? 0, snapshotRevision);
        })
        .catch(() => undefined);
    };

    const handleResumeFromBackground = () => {
      if (closed || document.hidden || hiddenAt === null) return;
      const hiddenSince = hiddenAt;
      hiddenAt = null;
      broadcastPresence(true);
      sendPing(FOREGROUND_PONG_TIMEOUT_MS);
      // A reconnect already reconciles queue, sessions and history on hello.
      if (!useWorkbenchStore.getState().wsConnected) return;
      refreshSelectedSessionQueue();

      // If the Mini App was backgrounded for a while, proactively refresh the visible session
      if (qc.getQueryState(["bootstrap"])?.status === "error") {
        void qc.invalidateQueries({ queryKey: ["bootstrap"] }, { cancelRefetch: false });
      }
      if (Date.now() - hiddenSince >= HIDDEN_REFETCH_THRESHOLD_MS) {
        const sid = useWorkbenchStore.getState().selectedSessionId;
        const refresh = (queryKey: string[]) => {
          const state = qc.getQueryState(queryKey);
          if (!state || state.dataUpdatedAt >= hiddenSince) return;
          void qc.invalidateQueries({ queryKey }, { cancelRefetch: false });
        };
        refresh(["sessions"]);
        if (sid) {
          refresh(["session-turns", sid]);
          refresh(["session-state", sid]);
        }
      }

      // If the active session is awaiting auth (e.g. user just logged in via Tailscale),
      // trigger an automatic status sync when returning to the Mini App.
      const activeSid = useWorkbenchStore.getState().selectedSessionId;
      if (activeSid) {
        const cachedView = qc.getQueryData<SessionRuntimeView>(["session-state", activeSid]);
        if (
          cachedView &&
          (cachedView.connectionStatus === "awaiting_auth" ||
            isAuthRequiredMessage(cachedView.lastError))
        ) {
          void api
            .getAuthStatus(activeSid)
            .then((res) => {
              if (res.status?.synced) {
                void qc.invalidateQueries({ queryKey: ["sessions"] });
                void qc.invalidateQueries({ queryKey: ["session-state", activeSid] });
              }
            })
            .catch(() => undefined);
        }
      }
    };

    const broadcastPresence = (visible: boolean) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const activeSessionId = useWorkbenchStore.getState().selectedSessionId;
      const msg: WebAppClientMessage = { type: "presence", visible, activeSessionId };
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignore closing socket
      }
    };

    const onPageHide = () => {
      if (hiddenAt !== null) return;
      hiddenAt = Date.now();
      broadcastPresence(false);
    };

    const onVisibilityChange = () => {
      if (document.hidden) onPageHide();
      else handleResumeFromBackground();
    };

    const onOnline = () => {
      sendPing(FOREGROUND_PONG_TIMEOUT_MS);
      broadcastPresence(document.visibilityState === "visible");
      refreshSelectedSessionQueue();
    };

    let prevTrackedSessionId = useWorkbenchStore.getState().selectedSessionId;
    const unsubscribeSessionPresence = useWorkbenchStore.subscribe((state) => {
      if (state.selectedSessionId !== prevTrackedSessionId) {
        prevTrackedSessionId = state.selectedSessionId;
        broadcastPresence(
          typeof document === "undefined" || document.visibilityState === "visible",
        );
      }
    });

    activeProbeFn = sendPing;
    const unsubscribeRoute = connection.subscribe(() => {
      if (closed || socketRouteKey === connection.routeKey()) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      flushPendingDeltas();
      setWsConnected(false);
      connect();
    });
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", handleResumeFromBackground);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("tele-bot:deactivated", onPageHide);
    window.addEventListener("tele-bot:activated", handleResumeFromBackground);

    connect();
    return () => {
      closed = true;
      unsubscribeRoute();
      if (activeProbeFn === sendPing) activeProbeFn = null;
      unsubscribeSessionPresence();
      flushPendingDeltas();
      clearHeartbeatTimers();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", handleResumeFromBackground);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("tele-bot:deactivated", onPageHide);
      window.removeEventListener("tele-bot:activated", handleResumeFromBackground);
      ws?.close();
      ws = null;
    };
  }, [
    enabled,
    qc,
    setWsConnected,
    applyRealtimeSnapshot,
    batchUpsertLiveStreams,
    clearLiveStream,
    upsertPendingPermission,
    removePendingPermission,
    setSessionQueuedPrompts,
    reconcileSessionQueuedPrompts,
    pushInAppNotification,
    upsertAuthFlow,
    selectTurn,
  ]);
}
