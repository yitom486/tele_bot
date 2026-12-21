import { useCallback, useMemo } from "react";
import { type QuickComposerContextValue } from "@/components/turn-reader/QuickComposerContext";
import { useSessionMutations } from "@/hooks/use-queries";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { LiveStreamState } from "@/stores/workbench-store";

export function useTurnQueueActions(
  sessionId: string | null,
  liveStream: LiveStreamState | undefined,
  mutations: ReturnType<typeof useSessionMutations>,
  setSendError: (error: string | null) => void,
) {
  const { sendPrompt, stopTurn, steerQueuedPrompt, cancelQueuedPrompt, clearQueuedPrompts } = mutations;
  const queuedPromptsMap = useWorkbenchStore((s) => s.queuedPrompts);
  const queuedItems = useMemo(
    () => (sessionId ? (queuedPromptsMap[sessionId] ?? []) : []),
    [queuedPromptsMap, sessionId],
  );

  const handleSteerQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void steerQueuedPrompt.mutateAsync(queueId).catch((err) => {
        setSendError(err instanceof Error ? err.message : "插队失败，请重试");
      });
    },
    [sessionId, steerQueuedPrompt],
  );

  const handleCancelQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void cancelQueuedPrompt.mutateAsync(queueId).catch((err) => {
        setSendError(err instanceof Error ? err.message : "撤回排队指令失败");
      });
    },
    [sessionId, cancelQueuedPrompt],
  );

  const handleClearQueue = useCallback(() => {
    if (!sessionId) return;
    setSendError(null);
    void clearQueuedPrompts.mutateAsync().catch((err) => {
      setSendError(err instanceof Error ? err.message : "清空排队队列失败");
    });
  }, [sessionId, clearQueuedPrompts]);

  const onCancel = useCallback(async () => {
    if (!sessionId) return;
    haptic("medium");
    await stopTurn.mutateAsync();
  }, [sessionId, stopTurn]);

  const receipt = sendPrompt.context;
  const queueAdvanced = useWorkbenchStore(
    (s) =>
      !!receipt &&
      (receipt.snapshotRevision !== s.snapshotRevision ||
        receipt.revision !== (s.queueRevisions[receipt.id] ?? 0)),
  );
  const submission = sendPrompt.variables;
  const target = submission?.busyTurn;
  const sameTurn =
    liveStream &&
    target &&
    (target.turnId ? target.turnId === liveStream.turnId : target.startedAt === liveStream.startedAt);
  const busyFeedback = useMemo<QuickComposerContextValue["busyFeedback"]>(() => {
    if (!submission || !sameTurn || queuedItems.some((item) => item.requestId === submission.requestId)) {
      return null;
    }
    const text = submission.prompt || `附件（${submission.attachmentIds?.length ?? 0}）`;
    if (sendPrompt.isPending) {
      if (queueAdvanced) return null;
      return { text, label: submission.whenBusy === "steer" ? "正在插队" : "正在排队" };
    }
    if (sendPrompt.data?.status === "steered" || sendPrompt.data?.steeredInPlace) {
      return { text, label: "已送入本轮" };
    }
    return null;
  }, [submission, sameTurn, queuedItems, queueAdvanced, sendPrompt.isPending, sendPrompt.data]);

  return { onCancel, handleSteerQueued, handleClearQueue, handleCancelQueued, busyFeedback, queuedItems };
}
