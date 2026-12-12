import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { AlertCircle, Check, Copy, Loader2, X } from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import {
  ComposerDraftBridge,
  THREAD_COMPONENTS,
} from "@/components/turn-reader/ComposerControls";
import { LivePlanCard } from "@/components/turn-reader/LivePlanCard";
import { PermissionApprovalBanner } from "@/components/turn-reader/PermissionApprovalBanner";
import {
  QuickComposerContext,
  type QuickComposerContextValue,
} from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useSessionMutations, useSessionState, useSessionTurns } from "@/hooks/use-queries";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import { useTurnStalenessWatchdog } from "@/hooks/use-turn-staleness-watchdog";
import { api, type BootstrapResponse } from "@/lib/api";
import { createTeleBotAttachmentAdapter } from "@/lib/attachment-adapter";
import { extractPendingQuestion } from "@/lib/pending-question";
import { haptic } from "@/lib/platform";
import {
  buildAssistantContent,
  toCompleteAttachments,
  turnToMessages,
} from "@/lib/turn-messages";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type {
  ApprovalModeDto,
  PromptBusyModeDto,
  TurnAttachmentDto,
  TurnRecordDto,
  TurnPhaseDto,
} from "@shared/contracts";

const PAGE_SIZE = 30;
const INITIAL_PROGRESSIVE_TURNS = 8;

const LiveTurnBadge = memo(function LiveTurnBadge({
  phase,
  toolCount,
  elapsedSec,
}: {
  phase: TurnPhaseDto;
  toolCount: number;
  elapsedSec: number;
}) {
  const [localElapsedSec, setLocalElapsedSec] = useState(elapsedSec);
  useEffect(() => {
    const receivedAt = performance.now();
    const timer = window.setInterval(() => {
      const estimate = elapsedSec + Math.floor((performance.now() - receivedAt) / 1000);
      setLocalElapsedSec((previous) => Math.max(previous, estimate));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [elapsedSec]);

  return (
    <Badge variant="outline" className="gap-1 shrink-0 border-primary/40 bg-primary/15 text-primary">
      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
      {phase === "tooling" ? `工具 ${toolCount} 项` : phase === "thinking" ? "思考中" : "生成中"}
      {" · "}{Math.max(elapsedSec, localElapsedSec)}s
    </Badge>
  );
});

function createRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function TurnReaderView({
  sessionId,
  isActive = true,
}: {
  sessionId: string | null;
  isActive?: boolean;
}) {
  const qc = useQueryClient();
  const wsConnected = useWorkbenchStore((s) => s.wsConnected);
  const liveStream = useWorkbenchStore((s) => (sessionId ? s.liveStreams[sessionId] : undefined));
  const upsertLiveStream = useWorkbenchStore((s) => s.upsertLiveStream);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const pendingPermissionsMap = useWorkbenchStore((s) => s.pendingPermissions);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const queuedPromptsMap = useWorkbenchStore((s) => s.queuedPrompts);
  const setSessionQueuedPrompts = useWorkbenchStore((s) => s.setSessionQueuedPrompts);
  const upsertQueuedPrompt = useWorkbenchStore((s) => s.upsertQueuedPrompt);
  const reconcileSessionQueuedPrompts = useWorkbenchStore((s) => s.reconcileSessionQueuedPrompts);
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);
  const clearComposerDraft = useWorkbenchStore((s) => s.clearComposerDraft);
  const addComposerAttachment = useWorkbenchStore((s) => s.addComposerAttachment);
  const removeComposerAttachment = useWorkbenchStore((s) => s.removeComposerAttachment);
  const clearComposerAttachments = useWorkbenchStore((s) => s.clearComposerAttachments);
  const busySubmitTriggerRef = useRef<((mode: "follow_up" | "steer") => void) | null>(null);
  const slashKeyHandlerRef = useRef<
    ((e: KeyboardEvent<HTMLTextAreaElement>) => boolean) | null
  >(null);
  const [isConnectingCommands, setIsConnectingCommands] = useState(false);

  const turnsQuery = useSessionTurns(sessionId);
  const stateQuery = useSessionState(sessionId, false);
  const {
    sendPrompt,
    stopTurn,
    updateConfig,
    respondPermission,
    cancelQueuedPrompt,
    clearQueuedPrompts,
    steerQueuedPrompt,
  } = useSessionMutations(sessionId);

  const [copiedLatest, setCopiedLatest] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isAwaitingBusySubmit, setIsAwaitingBusySubmit] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{
    state: "uploading" | "done" | "error";
    label?: string;
  } | null>(null);
  const [exhaustedEarlier, setExhaustedEarlier] = useState(false);
  const [expandedInitialWindow, setExpandedInitialWindow] = useState(false);
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0);
  const updateConfigMutateRef = useRef(updateConfig.mutate);
  updateConfigMutateRef.current = updateConfig.mutate;

  // Reset per-session transient UI state when sessionId changes
  useEffect(() => {
    setExhaustedEarlier(false);
    setExpandedInitialWindow(false);
    setSendError(null);
    setUploadStatus(null);
    setIsConnectingCommands(false);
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

  // Fallback sync for pending permissions & queued prompts ONLY when WebSocket is disconnected.
  // While WS is connected, `hello` + live `permission_*` / `queue_updated` frames already keep
  // Zustand authoritative across all sessions with zero redundant HTTP calls on session switch.
  useEffect(() => {
    if (!sessionId || !isActive || wsConnected) return;
    const boot = qc.getQueryData<BootstrapResponse>(["bootstrap"]);
    const bootState = qc.getQueryState(["bootstrap"]);
    if (
      sessionId === boot?.initialSessionId &&
      (!bootState?.dataUpdatedAt ||
        boot.initialPendingPermissions !== undefined ||
        boot.initialQueuedPrompts !== undefined)
    ) {
      return;
    }
    let cancelled = false;
    void api
      .listPermissions(sessionId)
      .then((res) => {
        if (cancelled) return;
        for (const p of res.permissions) {
          upsertPendingPermission(p);
        }
      })
      .catch(() => undefined);
    const queueStartRev = useWorkbenchStore.getState().queueRevisions[sessionId] ?? 0;
    void api
      .listQueue(sessionId)
      .then((res) => {
        if (cancelled) return;
        reconcileSessionQueuedPrompts(sessionId, res.items, queueStartRev);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    isActive,
    wsConnected,
    qc,
    upsertPendingPermission,
    reconcileSessionQueuedPrompts,
  ]);

  useTurnStalenessWatchdog(isActive ? sessionId : null, liveStream, clearLiveStream);

  const allTurns = turnsQuery.data ?? [];
  const visibleTurns = useMemo(() => {
    if (expandedInitialWindow || allTurns.length <= INITIAL_PROGRESSIVE_TURNS) {
      return allTurns;
    }
    return allTurns.slice(0, INITIAL_PROGRESSIVE_TURNS);
  }, [allTurns, expandedInitialWindow]);

  const view = stateQuery.data;

  const sessionPermissions = useMemo(
    () =>
      sessionId
        ? Object.values(pendingPermissionsMap)
            .filter((p) => p.sessionId === sessionId)
            .sort((a, b) => a.createdAt - b.createdAt)
        : [],
    [pendingPermissionsMap, sessionId],
  );

  const attachmentHandle = useMemo(
    () =>
      sessionId
        ? createTeleBotAttachmentAdapter(sessionId, {
            onStatus: (st) => {
              setUploadStatus(st);
              if (st?.state === "error" && st.label) {
                setSendError(st.label);
              }
            },
            onUploaded: (att) => {
              addComposerAttachment(sessionId, att);
            },
            onRemoved: (serverId) => {
              removeComposerAttachment(sessionId, serverId);
            },
          })
        : null,
    [sessionId, addComposerAttachment, removeComposerAttachment],
  );

  const queuedItems = useMemo(
    () => (sessionId ? queuedPromptsMap[sessionId] ?? [] : []),
    [queuedPromptsMap, sessionId],
  );

  const liveTurnId = liveStream?.turnId;

  const historicalMessages = useMemo<ThreadMessageLike[]>(() => {
    if (!sessionId) return [];
    // listTurns returns newest first; render chronological oldest -> newest.
    // Memoized independently of liveStream text deltas so streaming never re-parses historical turns.
    const ordered = [...visibleTurns]
      .filter((t) => !(liveTurnId && t.id === liveTurnId))
      .reverse();
    const list: ThreadMessageLike[] = [];
    for (const t of ordered) {
      list.push(...turnToMessages(t, sessionId));
    }
    return list;
  }, [sessionId, visibleTurns, liveTurnId]);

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
  }, [sessionId, liveStream]);

  const messages = useMemo<ThreadMessageLike[]>(
    () => (liveMessages.length === 0 ? historicalMessages : [...historicalMessages, ...liveMessages]),
    [historicalMessages, liveMessages],
  );

  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!sessionId) return;
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();

      const completeAttachments = message.attachments ?? [];
      const attachmentIds = completeAttachments
        .map((a) => attachmentHandle?.resolveServerAttachmentId(a.id) ?? a.id)
        .filter(Boolean);
      const persistedAttachments =
        useWorkbenchStore.getState().composerAttachments[sessionId] ?? [];
      const attachmentDtos: TurnAttachmentDto[] = completeAttachments.map((a) => {
        const resolvedId = attachmentHandle?.resolveServerAttachmentId(a.id) ?? a.id;
        const cached =
          attachmentHandle?.getUploadedByServerId(resolvedId) ??
          persistedAttachments.find((item) => item.id === resolvedId);
        if (cached) return cached;
        return {
          id: resolvedId,
          kind: a.type === "image" ? "image" : "file",
          name: a.name,
          mimeType: a.contentType || "application/octet-stream",
          size: 0,
          relPath: "",
        };
      });

      if (!text && attachmentIds.length === 0) return;

      const displayPrompt =
        text ||
        (attachmentDtos.some((a) => a.kind === "image") ? "请查看附图" : "请查看附件");

      const wasRunning = Boolean(useWorkbenchStore.getState().liveStreams[sessionId]);
      const requestId = createRequestId();

      setSendError(null);
      haptic("light");
      clearComposerDraft(sessionId);
      clearComposerAttachments(sessionId);
      probeRealtimeConnection(3000);

      if (!wasRunning) {
        setScrollToBottomSignal((n) => n + 1);
        upsertLiveStream({
          sessionId,
          userPrompt: displayPrompt,
          attachments: attachmentDtos.length > 0 ? attachmentDtos : undefined,
          startedAt: Date.now(),
          phase: "thinking",
          elapsedSec: 0,
          thoughtLength: 0,
          thoughtText: "",
          toolCount: 0,
          tools: [],
          answerLength: 0,
          answerMarkdown: "",
          answerPreview: "",
        });
      }

      try {
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued) {
          if (res.item) {
            upsertQueuedPrompt(sessionId, res.item);
          }
          if (!wasRunning) {
            clearLiveStream(sessionId);
          }
        }
      } catch (err) {
        if (!wasRunning) {
          clearLiveStream(sessionId);
        }
        const msg = err instanceof Error ? err.message : "发送失败，请重试";
        setSendError(msg);
      }
    },
    [
      sessionId,
      attachmentHandle,
      upsertLiveStream,
      clearLiveStream,
      upsertQueuedPrompt,
      clearComposerDraft,
      clearComposerAttachments,
      sendPrompt,
    ],
  );

  const handleBusySubmit = useCallback(
    async (mode: PromptBusyModeDto, text: string, attachmentIds: string[]): Promise<boolean> => {
      if (!sessionId) return false;
      setSendError(null);
      setIsAwaitingBusySubmit(true);
      try {
        const { serverIds: resolvedIds, failedIds } = attachmentHandle
          ? await attachmentHandle.awaitAttachmentIds(attachmentIds)
          : { serverIds: attachmentIds, failedIds: [] };

        if (failedIds.length > 0) {
          setSendError("有附件尚未上传完成或上传失败，请移除失败附件后重试");
          return false;
        }
        if (!text.trim() && resolvedIds.length === 0) {
          return false;
        }

        const requestId = createRequestId();
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: resolvedIds.length > 0 ? resolvedIds : undefined,
          requestId,
          whenBusy: mode,
        });
        clearComposerDraft(sessionId);
        clearComposerAttachments(sessionId);
        if (res.queued && res.item) {
          upsertQueuedPrompt(sessionId, res.item);
        } else if (res.status === "steered" || res.steeredInPlace) {
          setScrollToBottomSignal((n) => n + 1);
        } else if (!res.queued) {
          const resolvedDtos = resolvedIds
            .map((id) => attachmentHandle?.getUploadedByServerId(id))
            .filter((a): a is TurnAttachmentDto => Boolean(a));
          const displayPrompt =
            text.trim() ||
            (resolvedDtos.some((a) => a.kind === "image")
              ? "请查看附图"
              : resolvedIds.length > 0
                ? "请查看附件"
                : "");
          setScrollToBottomSignal((n) => n + 1);
          upsertLiveStream({
            sessionId,
            userPrompt: displayPrompt,
            attachments: resolvedDtos.length > 0 ? resolvedDtos : undefined,
            startedAt: Date.now(),
            phase: "thinking",
            elapsedSec: 0,
            thoughtLength: 0,
            thoughtText: "",
            toolCount: 0,
            tools: [],
            answerLength: 0,
            answerMarkdown: "",
            answerPreview: "",
          });
        }
        return true;
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "加入队列失败，请重试");
        return false;
      } finally {
        setIsAwaitingBusySubmit(false);
      }
    },
    [
      sessionId,
      attachmentHandle,
      sendPrompt,
      clearComposerDraft,
      clearComposerAttachments,
      upsertQueuedPrompt,
      upsertLiveStream,
    ],
  );

  const handleSteerQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void steerQueuedPrompt
        .mutateAsync(queueId)
        .then((res) => {
          setSessionQueuedPrompts(sessionId, res.items);
        })
        .catch((err) => {
          setSendError(err instanceof Error ? err.message : "插队失败，请重试");
        });
    },
    [sessionId, steerQueuedPrompt, setSessionQueuedPrompts],
  );

  const handleCancelQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void cancelQueuedPrompt
        .mutateAsync(queueId)
        .then((res) => {
          setSessionQueuedPrompts(sessionId, res.items);
        })
        .catch((err) => {
          setSendError(err instanceof Error ? err.message : "撤回排队指令失败");
        });
    },
    [sessionId, cancelQueuedPrompt, setSessionQueuedPrompts],
  );

  const handleClearQueue = useCallback(() => {
    if (!sessionId) return;
    setSendError(null);
    void clearQueuedPrompts
      .mutateAsync()
      .then((res) => {
        setSessionQueuedPrompts(sessionId, res.items);
      })
      .catch((err) => {
        setSendError(err instanceof Error ? err.message : "清空排队队列失败");
      });
  }, [sessionId, clearQueuedPrompts, setSessionQueuedPrompts]);

  const onCancel = useCallback(async () => {
    if (!sessionId) return;
    haptic("medium");
    await stopTurn.mutateAsync();
  }, [sessionId, stopTurn]);

  const bootstrapData = qc.getQueryData<BootstrapResponse>(["bootstrap"]);
  const isBootstrapTurnWindow =
    bootstrapData?.initialSessionId === sessionId &&
    typeof bootstrapData.initialHasMoreTurns === "boolean" &&
    !turnsQuery.isFetchedAfterMount &&
    allTurns.length <= 8;
  const hasEarlier =
    !exhaustedEarlier &&
    (isBootstrapTurnWindow
      ? Boolean(bootstrapData.initialHasMoreTurns)
      : allTurns.length >= PAGE_SIZE);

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
      // Persist paginated history directly inside TanStack Query cache so switching away never loses it
      qc.setQueryData<TurnRecordDto[]>(["session-turns", sessionId], (prev) => {
        const base = prev ?? [];
        const seen = new Set(base.map((t) => t.id));
        const extra = res.turns.filter((t) => !seen.has(t.id));
        return extra.length > 0 ? [...base, ...extra] : base;
      });
    }
  }, [sessionId, allTurns.length, qc]);

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: Boolean(liveStream),
    hasEarlier,
    onLoadEarlier,
    convertMessage: (m) => m,
    onNew,
    onCancel,
    adapters: attachmentHandle ? { attachments: attachmentHandle.adapter } : undefined,
  });

  const handleQuickUpdateConfig = useCallback(
    (payload: {
      configId?: string;
      value?: string | boolean;
      approvalMode?: ApprovalModeDto;
    }) => {
      updateConfigMutateRef.current(payload);
    },
    [],
  );

  const handleRequestConnectCommands = useCallback(() => {
    if (!sessionId) return;
    setIsConnectingCommands(true);
    void api
      .getSessionState(sessionId, true)
      .then((res) => {
        qc.setQueryData(["session-state", sessionId], res.view);
      })
      .catch(() => undefined)
      .finally(() => {
        setIsConnectingCommands(false);
      });
  }, [sessionId, qc]);

  const isTurnRunning = Boolean(liveStream);

  const resolveServerAttachmentId = useCallback(
    (attachmentId: string) => attachmentHandle?.resolveServerAttachmentId(attachmentId) ?? attachmentId,
    [attachmentHandle],
  );

  const handleHydrateAttachment = useCallback(
    (att: TurnAttachmentDto) => {
      attachmentHandle?.registerHydrated(att);
    },
    [attachmentHandle],
  );

  const pendingQuestion = useMemo(
    () => (liveStream ? null : extractPendingQuestion(allTurns[0])),
    [liveStream, allTurns],
  );

  const handleSubmitPendingQuestion = useCallback(
    async (answerText: string) => {
      if (!sessionId) return;
      const trimmed = answerText.trim();
      if (!trimmed) return;
      const requestId = createRequestId();
      setSendError(null);
      probeRealtimeConnection(3000);
      setScrollToBottomSignal((n) => n + 1);
      upsertLiveStream({
        sessionId,
        userPrompt: trimmed,
        startedAt: Date.now(),
        phase: "thinking",
        elapsedSec: 0,
        thoughtLength: 0,
        thoughtText: "",
        toolCount: 0,
        tools: [],
        answerLength: 0,
        answerMarkdown: "",
        answerPreview: "",
      });
      try {
        const res = await sendPrompt.mutateAsync({
          prompt: trimmed,
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued) {
          if (res.item) upsertQueuedPrompt(sessionId, res.item);
          clearLiveStream(sessionId);
        }
      } catch (err) {
        clearLiveStream(sessionId);
        setSendError(err instanceof Error ? err.message : "提交选项失败，请重试");
      }
    },
    [sessionId, upsertLiveStream, sendPrompt, upsertQueuedPrompt, clearLiveStream],
  );

  const quickComposerValue = useMemo<QuickComposerContextValue>(
    () => ({
      sessionId,
      view,
      isUpdating: updateConfig.isPending,
      isTurnRunning,
      isSubmittingBusy: isAwaitingBusySubmit || sendPrompt.isPending,
      isMutatingQueue:
        cancelQueuedPrompt.isPending ||
        clearQueuedPrompts.isPending ||
        steerQueuedPrompt.isPending,
      isConnectingCommands,
      uploadStatus,
      queuedItems,
      pendingQuestion,
      slashKeyHandlerRef,
      onRequestConnectCommands: handleRequestConnectCommands,
      onUpdateConfig: handleQuickUpdateConfig,
      onBusySubmit: handleBusySubmit,
      onSubmitPendingQuestion: handleSubmitPendingQuestion,
      resolveServerAttachmentId,
      onSteerQueued: handleSteerQueued,
      onCancelQueued: handleCancelQueued,
      onClearQueue: handleClearQueue,
    }),
    [
      sessionId,
      view,
      updateConfig.isPending,
      isTurnRunning,
      isAwaitingBusySubmit,
      sendPrompt.isPending,
      cancelQueuedPrompt.isPending,
      clearQueuedPrompts.isPending,
      steerQueuedPrompt.isPending,
      isConnectingCommands,
      uploadStatus,
      queuedItems,
      pendingQuestion,
      handleRequestConnectCommands,
      handleQuickUpdateConfig,
      handleBusySubmit,
      handleSubmitPendingQuestion,
      resolveServerAttachmentId,
      handleSteerQueued,
      handleCancelQueued,
      handleClearQueue,
    ],
  );

  const handleComposerTextChange = useCallback(
    (text: string) => {
      if (!sessionId) return;
      setComposerDraft(sessionId, text);
    },
    [sessionId, setComposerDraft],
  );

  const handleBusyEnter = useCallback((mode: "follow_up" | "steer") => {
    busySubmitTriggerRef.current?.(mode);
  }, []);

  const handleComposerKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    return slashKeyHandlerRef.current?.(e) ?? false;
  }, []);

  if (!sessionId) {
    return (
      <Card className="h-full flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
        请在左侧或「会话」页选择一个隔离会话，或创建新会话开始对话。
      </Card>
    );
  }

  const latestAnswer = liveStream?.answerMarkdown || allTurns[0]?.answerMarkdown || "";

  return (
    <div className="flex flex-col h-full min-h-0 gap-2">
      {/* Slim status strip */}
      <div className="shrink-0 flex items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-2.5 sm:px-3 py-1">
        <div className="flex min-w-0 items-center gap-1.5 text-xs overflow-hidden">
          {view && (
            <>
              <Badge variant="secondary" className="hidden sm:inline-flex shrink-0">
                {view.meta.modelLabel}
              </Badge>
              {view.meta.thinkingLabel !== "—" && (
                <Badge variant="outline" className="hidden sm:inline-flex shrink-0">
                  {view.meta.thinkingLabel}
                </Badge>
              )}
            </>
          )}
          <span className="text-[11px] text-muted-foreground shrink-0">{allTurns.length} 轮记录</span>
          {liveStream && (
            <LiveTurnBadge
              key={`${sessionId}:${liveStream.startedAt ?? liveStream.turnId ?? ""}`}
              phase={liveStream.phase}
              toolCount={liveStream.toolCount}
              elapsedSec={liveStream.elapsedSec}
            />
          )}
        </div>

        {latestAnswer && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 sm:h-7 shrink-0 px-2 text-[11px] sm:text-xs"
            onClick={() => {
              void navigator.clipboard.writeText(latestAnswer);
              haptic("success");
              setCopiedLatest(true);
              setTimeout(() => setCopiedLatest(false), 1500);
            }}
          >
            {copiedLatest ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            复制最新回复
          </Button>
        )}
      </div>

      {/* Dismissible send error alert */}
      {sendError && (
        <div className="animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none shrink-0 flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{sendError}</span>
          </span>
          <Button
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 text-destructive"
            onClick={() => setSendError(null)}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      )}

      {/* Inline Tool Permission Approval Cards */}
      <PermissionApprovalBanner
        items={sessionPermissions}
        isSubmitting={respondPermission.isPending}
        onRespond={(token, choice) => {
          void respondPermission
            .mutateAsync({ token, ...choice })
            .then(() => removePendingPermission(token))
            .catch((err) => {
              setSendError(err instanceof Error ? err.message : "审批提交失败");
            });
        }}
      />

      {/* Compact collapsible live plan checklist */}
      <LivePlanCard plan={liveStream?.plan} />

      {/* assistant-ui Thread */}
      <Card className="flex-1 min-h-0 overflow-hidden py-0">
        <QuickComposerContext.Provider value={quickComposerValue}>
          <AssistantRuntimeProvider runtime={runtime}>
            <ComposerDraftBridge
              sessionId={sessionId}
              busySubmitTriggerRef={busySubmitTriggerRef}
              onHydrateAttachment={handleHydrateAttachment}
            />
            <Thread
              components={THREAD_COMPONENTS}
              autoFocus={false}
              scrollerKey={sessionId}
              scrollToBottomSignal={scrollToBottomSignal}
              onComposerTextChange={handleComposerTextChange}
              onBusyEnter={handleBusyEnter}
              onComposerKeyDown={handleComposerKeyDown}
            />
          </AssistantRuntimeProvider>
        </QuickComposerContext.Provider>
      </Card>
    </div>
  );
}
