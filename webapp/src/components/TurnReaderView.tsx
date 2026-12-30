import { ReaderGalleryScope } from "@/components/turn-reader/ReaderGalleryScope";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import { AlertCircle, Minimize2, Target, X } from "lucide-react";
import { CopyLatestReply } from "@/components/turn-reader/CopyLatestReply";
import { ReaderWorkspaceContext } from "@/components/turn-reader/ReaderWorkspaceContext";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { ComposerDraftBridge, THREAD_COMPONENTS } from "@/components/turn-reader/ComposerControls";
import { LivePlanCard } from "@/components/turn-reader/LivePlanCard";
import { PermissionApprovalBanner } from "@/components/turn-reader/PermissionApprovalBanner";
import { ProposedPlanBanner } from "@/components/turn-reader/ProposedPlanBanner";
import { RemoteAuthCard } from "@/components/RemoteAuthCard";
import {
  QuickComposerContext,
  type QuickComposerContextValue,
} from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useSessionMutations, useSessionState } from "@/hooks/use-queries";
import { api } from "@/lib/api";
import { extractPendingQuestion, extractProposedPlan, extractTurnPlan } from "@/lib/pending-question";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { ApprovalModeDto } from "@shared/contracts";
import { LiveTurnBadge } from "@/components/turn-reader/LiveTurnBadge";
import { LiveNoticeBanner } from "@/components/turn-reader/LiveNoticeBanner";
import { useComposerAttachments } from "@/hooks/use-composer-attachments";
import { useComposerShortcuts } from "@/hooks/use-composer-shortcuts";
import { useComposerVoice } from "@/hooks/use-composer-voice";
import { useReaderSync } from "@/hooks/use-reader-sync";
import { useTurnHistory } from "@/hooks/use-turn-history";
import { useTurnQueueActions } from "@/hooks/use-turn-queue-actions";
import { useTurnSubmission } from "@/hooks/use-turn-submission";

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export function TurnReaderView({
  sessionId,
  isActive = true,
}: {
  sessionId: string | null;
  isActive?: boolean;
}) {
  const qc = useQueryClient();
  const liveStream = useWorkbenchStore((s) => (sessionId ? s.liveStreams[sessionId] : undefined));
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const setPendingComposerDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);
  const [isConnectingCommands, setIsConnectingCommands] = useState(false);

  const stateQuery = useSessionState(sessionId, false);
  const mutations = useSessionMutations(sessionId);
  const {
    sendPrompt,
    updateConfig,
    compactSession,
    respondPermission,
    cancelQueuedPrompt,
    clearQueuedPrompts,
    steerQueuedPrompt,
  } = mutations;
  const [sendError, setSendError] = useState<string | null>(null);
  const [dismissedProposedPlanKey, setDismissedProposedPlanKey] = useState<string | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const updateConfigMutateRef = useRef(updateConfig.mutate);
  updateConfigMutateRef.current = updateConfig.mutate;

  // Reset per-session transient UI state when sessionId changes
  useEffect(() => {
    setSendError(null);
    setIsConnectingCommands(false);
    setDismissedProposedPlanKey(null);
    setGoalExpanded(false);
  }, [sessionId]);

  const view = stateQuery.data;
  const workspaceRoot = view?.record.id === sessionId ? view?.record.workspaceRoot : undefined;
  const readerWorkspace = useMemo(() => ({ sessionId, root: workspaceRoot }), [sessionId, workspaceRoot]);

  const { sessionPermissions } = useReaderSync(sessionId, isActive);
  const { allTurns, messages, hasEarlier, onLoadEarlier, isPreview, retryHistory } =
    useTurnHistory(sessionId, isActive, liveStream);
  const { attachmentHandle, uploadStatus, resolveServerAttachmentId, handleHydrateAttachment } =
    useComposerAttachments(sessionId, setSendError);
  const { onNew, previewPrompt, handleBusySubmit, handleSubmitPendingQuestion, scrollToBottomSignal } =
    useTurnSubmission(sessionId, sendPrompt, attachmentHandle, setSendError);
  const { onCancel, handleSteerQueued, handleClearQueue, handleCancelQueued, busyFeedback, queuedItems } =
    useTurnQueueActions(sessionId, liveStream, mutations, setSendError);
  const { voiceRecorder } = useComposerVoice(sessionId, view, sendPrompt, previewPrompt, setSendError);
  const {
    busySubmitTriggerRef,
    slashKeyHandlerRef,
    handleBusyEnter,
    handleComposerTextChange,
    handleComposerKeyDown,
  } = useComposerShortcuts(sessionId);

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
    (payload: { configId?: string; value?: string | boolean; approvalMode?: ApprovalModeDto }) => {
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

  // Only a live response can offer a follow-up action from the last turn.
  const latestTurn = isPreview ? undefined : allTurns[0];
  const pendingQuestion = useMemo(
    () => (liveStream ? null : extractPendingQuestion(latestTurn)),
    [liveStream, latestTurn],
  );

  const latestTurnPlan = useMemo(
    () => (liveStream?.plan?.length ? undefined : extractTurnPlan(latestTurn)),
    [liveStream?.plan, latestTurn],
  );

  const activeProposedPlan = useMemo(() => {
    if (liveStream?.proposedPlan?.trim()) {
      return { key: `live:${liveStream.turnId ?? "current"}`, text: liveStream.proposedPlan.trim() };
    }
    const fromTurn = extractProposedPlan(latestTurn);
    if (fromTurn && latestTurn) {
      return { key: `turn:${latestTurn.id}`, text: fromTurn };
    }
    return null;
  }, [liveStream?.proposedPlan, liveStream?.turnId, latestTurn]);

  const contextUsageInfo = useMemo(() => {
    const cu = view?.contextUsage;
    if (!cu || cu.used <= 0) return null;
    const pct = cu.size && cu.size > 0 ? Math.min(100, Math.round((cu.used / cu.size) * 100)) : null;
    return {
      pct,
      label: pct !== null ? `ctx ${pct}%` : `ctx ${formatCompactTokens(cu.used)}`,
      isWarn: pct !== null && pct >= 75 && pct < 90,
      isHigh: pct !== null && pct >= 90,
    };
  }, [view?.contextUsage]);

  const quickComposerValue = useMemo<QuickComposerContextValue>(
    () => ({
      sessionId,
      view,
      isUpdating: updateConfig.isPending,
      isTurnRunning,
      submitBusyDraft: handleBusyEnter,
      busyFeedback,
      promotingId: steerQueuedPrompt.isPending ? steerQueuedPrompt.variables : undefined,
      isSubmittingBusy: sendPrompt.isPending,
      isMutatingQueue:
        cancelQueuedPrompt.isPending || clearQueuedPrompts.isPending || steerQueuedPrompt.isPending,
      isConnectingCommands,
      uploadStatus,
      queuedItems,
      pendingQuestion,
      voice: voiceRecorder,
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
      handleBusyEnter,
      busyFeedback,
      steerQueuedPrompt.variables,
      sendPrompt.isPending,
      cancelQueuedPrompt.isPending,
      clearQueuedPrompts.isPending,
      steerQueuedPrompt.isPending,
      isConnectingCommands,
      uploadStatus,
      queuedItems,
      pendingQuestion,
      voiceRecorder,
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
          <span className="text-[11px] text-muted-foreground shrink-0">
            {isPreview ? "缓存预览" : `${allTurns.length} 轮记录`}
          </span>
          {retryHistory && (
            <Button variant="outline" size="xs" onClick={() => void retryHistory()}>重试历史</Button>
          )}
          {contextUsageInfo && (
            <Badge
              variant="outline"
              className={cn(
                "h-5 shrink-0 px-1.5 font-mono text-[10px] tabular-nums",
                contextUsageInfo.isHigh
                  ? "border-destructive/50 bg-destructive/10 text-destructive"
                  : contextUsageInfo.isWarn
                    ? "border-amber-500/45 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                    : "border-border/70 text-muted-foreground",
              )}
              title="当前上下文占用"
            >
              {contextUsageInfo.label}
            </Badge>
          )}
          {contextUsageInfo &&
            (contextUsageInfo.pct ?? 0) >= 70 &&
            view?.capabilities.supportsCompact &&
            !isTurnRunning && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-5 shrink-0 gap-1 px-1.5 text-[10px] border-amber-500/40 text-amber-700 dark:text-amber-300 touch-manipulation"
                disabled={compactSession.isPending}
                onClick={() => {
                  haptic("light");
                  compactSession.mutate(undefined, {
                    onError: (err) => setSendError(err instanceof Error ? err.message : "上下文压缩失败"),
                  });
                }}
              >
                <Minimize2 className="size-2.5" />
                {compactSession.isPending ? "压缩中" : "压缩"}
              </Button>
            )}
          {liveStream && (
            <LiveTurnBadge
              key={`${sessionId}:${liveStream.startedAt ?? liveStream.turnId ?? ""}`}
              phase={liveStream.phase}
              tools={liveStream.tools}
              elapsedSec={liveStream.elapsedSec}
            />
          )}
        </div>

        {latestAnswer && <CopyLatestReply markdown={latestAnswer} />}
      </div>

      {/* Active /goal objective pill */}
      {view?.threadGoal?.objective && (
        <button
          type="button"
          data-slot="tele-thread-goal-strip"
          onClick={() => setGoalExpanded((prev) => !prev)}
          className="shrink-0 flex w-full items-start gap-1.5 rounded-lg border border-primary/25 bg-primary/[0.05] px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-primary/[0.09] touch-manipulation"
        >
          <Target className="mt-0.5 size-3.5 shrink-0 text-primary" />
          <span
            className={cn(
              "min-w-0 flex-1 text-foreground/90",
              goalExpanded ? "whitespace-pre-wrap break-words" : "truncate",
            )}
          >
            <span className="me-1 font-medium text-primary">目标</span>
            {view.threadGoal.objective}
          </span>
          {view.threadGoal.status && (
            <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px]">
              {view.threadGoal.status}
            </Badge>
          )}
        </button>
      )}

      {/* Live provider notice / rate-limit retry countdown */}
      {liveStream?.liveNotice && <LiveNoticeBanner notice={liveStream.liveNotice} />}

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

      {/* Auto-surfaced Remote Auth card when expired or auth flow is active */}
      <RemoteAuthCard sessionId={sessionId} view={view} />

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

      {/* Proposed Plan review banner (Codex / Claude Plan mode) */}
      {activeProposedPlan && dismissedProposedPlanKey !== activeProposedPlan.key && (
        <ProposedPlanBanner
          planText={activeProposedPlan.text}
          isTurnRunning={isTurnRunning}
          onApprove={() => {
            setDismissedProposedPlanKey(activeProposedPlan.key);
            void handleSubmitPendingQuestion("批准该计划，请开始按计划执行。");
          }}
          onRequestRevision={() => {
            setPendingComposerDraft("关于这个计划，我建议调整：");
          }}
          onDismiss={() => setDismissedProposedPlanKey(activeProposedPlan.key)}
        />
      )}

      {/* Compact collapsible live OR latest persisted plan checklist */}
      <LivePlanCard
        plan={liveStream?.plan?.length ? liveStream.plan : latestTurnPlan}
        isHistorical={!liveStream?.plan?.length}
      />

      {/* assistant-ui Thread */}
      <Card className="flex-1 min-h-0 overflow-hidden py-0">
        <ReaderGalleryScope sessionId={sessionId} active={isActive}>
          <ReaderWorkspaceContext.Provider value={readerWorkspace}>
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
                  isActive={isActive}
                  scrollToBottomSignal={scrollToBottomSignal}
                  onComposerTextChange={handleComposerTextChange}
                  onBusyEnter={handleBusyEnter}
                  onComposerKeyDown={handleComposerKeyDown}
                />
              </AssistantRuntimeProvider>
            </QuickComposerContext.Provider>
          </ReaderWorkspaceContext.Provider>
        </ReaderGalleryScope>
      </Card>
    </div>
  );
}
