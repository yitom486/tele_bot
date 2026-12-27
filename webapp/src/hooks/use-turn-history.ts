import { useCallback, useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type ThreadMessageLike } from "@assistant-ui/react";
import { useSessionTurns } from "@/hooks/use-queries";
import { useTurnStalenessWatchdog } from "@/hooks/use-turn-staleness-watchdog";
import { api, type BootstrapResponse } from "@/lib/api";
import { appendHistoryPage, TURN_PAGE_SIZE as PAGE_SIZE } from "@/lib/history-cache";
import { connection } from "@/lib/connection";
import { isTurnInProgress } from "@/lib/realtime-sync";
import { clearReaderPosition, readerPosition } from "@/lib/session-lru";
import { buildAssistantContent, toCompleteAttachments, turnToMessages } from "@/lib/turn-messages";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { TurnRecordDto } from "@shared/contracts";
import type { LiveStreamState } from "@/stores/workbench-store";

const INITIAL_PROGRESSIVE_TURNS = 8;

export function useTurnHistory(
  sessionId: string | null,
  isActive: boolean,
  liveStream: LiveStreamState | undefined,
) {
  const qc = useQueryClient();
  const wsConnected = useWorkbenchStore((s) => s.wsConnected);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const turnsQuery = useSessionTurns(sessionId);
  const [exhaustedEarlier, setExhaustedEarlier] = useState(false);
  const [expandedInitialWindow, setExpandedInitialWindow] = useState(false);
  useEffect(() => {
    setExhaustedEarlier(false);
    setExpandedInitialWindow(false);
  }, [sessionId]);

  // Progressive first-frame mount: render the latest 8 turns immediately, then reveal full history
  // on the next frame so long 30-turn Markdown threads never freeze mobile WebView on first paint.
  useEffect(() => {
    if (expandedInitialWindow || !isActive) return;
    let rafId = 0;
    let timerId = 0;
    rafId = window.requestAnimationFrame(() => {
      timerId = window.setTimeout(() => {
        setExpandedInitialWindow(true);
      }, 16);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
    };
  }, [expandedInitialWindow, isActive, sessionId]);

  useTurnStalenessWatchdog(isActive ? sessionId : null, liveStream, clearLiveStream);

  const allTurns = turnsQuery.data ?? [];
  // A turn may finish between the HTTP snapshot and the first socket hello.
  // Reconcile once per unmatched turn, regardless of which snapshot arrives first.
  const head = allTurns[0];
  const hasMatchingStream = liveStream && (!liveStream.turnId || liveStream.turnId === head?.id);
  const unmatchedTurnId =
    isActive && wsConnected && !turnsQuery.isPreview && !hasMatchingStream && isTurnInProgress(head?.phase)
      ? head.id : null;
  const refetchTurns = turnsQuery.refetch;
  useEffect(() => {
    // An in-flight history read may itself predate the handshake.
    if (unmatchedTurnId) void refetchTurns();
  }, [unmatchedTurnId, refetchTurns]);

  const visibleTurns = useMemo(() => {
    if (expandedInitialWindow || allTurns.length <= INITIAL_PROGRESSIVE_TURNS) {
      return allTurns;
    }
    return allTurns.slice(0, INITIAL_PROGRESSIVE_TURNS);
  }, [allTurns, expandedInitialWindow]);

  const liveTurnId = liveStream?.turnId;
  // Rebuild attachment URLs when the network changes, including on fallback.
  const attachmentOrigin = useSyncExternalStore(connection.subscribe, connection.origin);

  // Unchanged records retain object identity across pagination and streaming updates.
  const messageCache = useMemo(
    () => new WeakMap<TurnRecordDto, ThreadMessageLike[]>(),
    [sessionId, attachmentOrigin],
  );
  const historicalMessages = useMemo<ThreadMessageLike[]>(() => {
    if (!sessionId) return [];
    // listTurns returns newest first; render chronological oldest -> newest.
    // Memoized independently of liveStream text deltas so streaming never re-parses historical turns.
    const list: ThreadMessageLike[] = [];
    for (let i = visibleTurns.length - 1; i >= 0; i--) {
      const turn = visibleTurns[i];
      if (liveTurnId && turn.id === liveTurnId) continue;
      let parts = messageCache.get(turn);
      if (!parts) {
        parts = turnToMessages(turn, sessionId);
        messageCache.set(turn, parts);
      }
      list.push(...parts);
    }
    return list;
  }, [sessionId, visibleTurns, liveTurnId, messageCache]);

  const liveMessages = useMemo<ThreadMessageLike[]>(() => {
    if (!sessionId || !liveStream) return [];
    const list: ThreadMessageLike[] = [];
    const liveBaseId = liveStream.turnId || `live-${liveStream.sessionId}`;
    const liveAttachments = liveStream.attachments ?? [];
    if (liveStream.userPrompt || liveAttachments.length > 0) {
      list.push({
        id: `${liveBaseId}-user`,
        role: "user",
        content: liveStream.userPrompt ? [{ type: "text", text: liveStream.userPrompt }] : [],
        ...(liveAttachments.length > 0
          ? { attachments: toCompleteAttachments(sessionId, liveAttachments) }
          : {}),
      });
    }
    list.push({
      id: `${liveBaseId}-assistant`,
      role: "assistant",
      status: { type: "running" },
      metadata: { custom: { phase: liveStream.phase } },
      content: buildAssistantContent({
        sessionId,
        thoughtText: liveStream.thoughtText,
        tools: liveStream.tools ?? [],
        answerMarkdown: liveStream.answerMarkdown || liveStream.answerPreview,
        outputImages: liveStream.outputImages,
        segments: liveStream.segments,
        isStreaming: true,
      }),
    });
    return list;
  }, [sessionId, liveStream, attachmentOrigin]);

  const messages = useMemo<ThreadMessageLike[]>(
    () => (liveMessages.length === 0 ? historicalMessages : [...historicalMessages, ...liveMessages]),
    [historicalMessages, liveMessages],
  );

  const bootstrapData = qc.getQueryData<BootstrapResponse>(["bootstrap"]);
  const isBootstrapTurnWindow =
    bootstrapData?.initialSessionId === sessionId &&
    typeof bootstrapData.initialHasMoreTurns === "boolean" &&
    !turnsQuery.isPreview &&
    allTurns.length <= 8;
  const hasEarlier =
    !exhaustedEarlier &&
    (isBootstrapTurnWindow ? Boolean(bootstrapData.initialHasMoreTurns) : allTurns.length >= PAGE_SIZE);

  const onLoadEarlier = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.listTurns(sessionId, {
      limit: PAGE_SIZE,
      offset: allTurns.length,
    });
    if (res.turns.length < PAGE_SIZE) {
      setExhaustedEarlier(true);
    }
    if (res.turns.length > 0) {
      qc.setQueryData<TurnRecordDto[]>(["session-turns", sessionId], (prev) =>
        appendHistoryPage(prev, allTurns.length, res.turns),
      );
    }
  }, [sessionId, allTurns.length, qc]);

  // Eviction trims the query to one page. Only refill missing pages for a
  // bookmarked reader. Allow one extra page if new turns pushed it past the old window.
  const hasMessage = useEffectEvent((id: string) => messages.some(message => message.id === id));
  useEffect(() => {
    const saved = readerPosition(sessionId);
    if (!saved || !isActive || !expandedInitialWindow || turnsQuery.isFetching ||
        turnsQuery.isPreview || !turnsQuery.data || hasMessage(saved.messageId)) return;
    if (!hasEarlier || allTurns.length > saved.loadedTurns) {
      clearReaderPosition(sessionId);
      return;
    }
    void onLoadEarlier().catch(() => {
      if (readerPosition(sessionId) === saved) clearReaderPosition(sessionId);
    });
  }, [sessionId, isActive, expandedInitialWindow, turnsQuery.isFetching, turnsQuery.isPreview, turnsQuery.data, allTurns.length, hasEarlier, onLoadEarlier]);

  return {
    allTurns, messages, onLoadEarlier, hasEarlier, isPreview: turnsQuery.isPreview,
    retryHistory: turnsQuery.error && !turnsQuery.isFetching ? refetchTurns : undefined,
  };
}
