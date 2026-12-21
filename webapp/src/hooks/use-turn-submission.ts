import { useCallback, useState } from "react";
import { type AppendMessage } from "@assistant-ui/react";
import { type QuickComposerContextValue } from "@/components/turn-reader/QuickComposerContext";
import { useSessionMutations } from "@/hooks/use-queries";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import { createTeleBotAttachmentAdapter } from "@/lib/attachment-adapter";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { TurnAttachmentDto } from "@shared/contracts";
import { createRequestId } from "@/lib/request-id";

export function useTurnSubmission(
  sessionId: string | null,
  sendPrompt: ReturnType<typeof useSessionMutations>["sendPrompt"],
  attachmentHandle: ReturnType<typeof createTeleBotAttachmentAdapter> | null,
  setSendError: (error: string | null) => void,
) {
  const upsertLiveStream = useWorkbenchStore((s) => s.upsertLiveStream);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const clearComposerDraft = useWorkbenchStore((s) => s.clearComposerDraft);
  const clearComposerAttachments = useWorkbenchStore((s) => s.clearComposerAttachments);
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0);
  const previewPrompt = useCallback(
    (id: string, userPrompt: string, attachments?: TurnAttachmentDto[]) => {
      if (useWorkbenchStore.getState().liveStreams[id]) return;
      setScrollToBottomSignal((n) => n + 1);
      upsertLiveStream({
        sessionId: id,
        userPrompt,
        attachments,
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
      const preview = useWorkbenchStore.getState().liveStreams[id];
      return () => {
        // An acknowledgement can only remove the placeholder it created.
        if (useWorkbenchStore.getState().liveStreams[id] === preview) clearLiveStream(id);
      };
    },
    [upsertLiveStream, clearLiveStream],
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
      const persistedAttachments = useWorkbenchStore.getState().composerAttachments[sessionId] ?? [];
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
        text || (attachmentDtos.some((a) => a.kind === "image") ? "请查看附图" : "请查看附件");

      const requestId = createRequestId();

      setSendError(null);
      haptic("light");
      clearComposerDraft(sessionId);
      clearComposerAttachments(sessionId);
      probeRealtimeConnection(3000);

      const rollback = previewPrompt(
        sessionId,
        displayPrompt,
        attachmentDtos.length ? attachmentDtos : undefined,
      );

      try {
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued) rollback?.();
      } catch (err) {
        rollback?.();
        const msg = err instanceof Error ? err.message : "发送失败，请重试";
        setSendError(msg);
      }
    },
    [sessionId, attachmentHandle, previewPrompt, clearComposerDraft, clearComposerAttachments, sendPrompt],
  );

  const handleBusySubmit = useCallback<QuickComposerContextValue["onBusySubmit"]>(
    async (mode, text, attachmentIds) => {
      if (!sessionId || !attachmentHandle) return false;
      const stream = useWorkbenchStore.getState().liveStreams[sessionId];
      if (!stream) return false;
      setSendError(null);
      try {
        const { serverIds, failedIds } = await attachmentHandle.awaitAttachmentIds(attachmentIds);
        if (failedIds.length) {
          setSendError("附件上传未完成，请检查附件后重试");
          return false;
        }
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: serverIds.length ? serverIds : undefined,
          requestId: createRequestId(),
          whenBusy: mode,
          busyTurn: { turnId: stream.turnId, startedAt: stream.startedAt },
        });
        // A handoff delta (or even the final reply) can arrive before this receipt.
        if (!res.queued) setScrollToBottomSignal((n) => n + 1);
        return true;
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "提交失败，请重试");
        return false;
      }
    },
    [sessionId, attachmentHandle, sendPrompt],
  );

  const handleSubmitPendingQuestion = useCallback(
    async (answerText: string) => {
      if (!sessionId) return;
      const trimmed = answerText.trim();
      if (!trimmed) return;
      const requestId = createRequestId();
      setSendError(null);
      probeRealtimeConnection(3000);
      const rollback = previewPrompt(sessionId, trimmed);
      try {
        const res = await sendPrompt.mutateAsync({
          prompt: trimmed,
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued) rollback?.();
      } catch (err) {
        rollback?.();
        setSendError(err instanceof Error ? err.message : "提交选项失败，请重试");
      }
    },
    [sessionId, previewPrompt, sendPrompt],
  );

  return { previewPrompt, onNew, handleBusySubmit, handleSubmitPendingQuestion, scrollToBottomSignal };
}
