import { useCallback, useEffect, useRef } from "react";
import { type QuickComposerContextValue } from "@/components/turn-reader/QuickComposerContext";
import { useSessionMutations } from "@/hooks/use-queries";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import { useVoiceRecorder } from "@/hooks/use-voice-recorder";
import { api } from "@/lib/api";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { createRequestId } from "@/lib/request-id";
import type { useTurnSubmission } from "./use-turn-submission";

export function useComposerVoice(
  sessionId: string | null,
  view: QuickComposerContextValue["view"],
  sendPrompt: ReturnType<typeof useSessionMutations>["sendPrompt"],
  previewPrompt: ReturnType<typeof useTurnSubmission>["previewPrompt"],
  setSendError: (error: string | null) => void,
) {
  const setPendingComposerDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);
  const handleVoiceRecorded = useCallback(
    async ({
      file,
      transcript,
      action,
    }: {
      file: File;
      transcript?: string;
      action: "send" | "transcribe";
    }) => {
      if (!sessionId) return;
      setSendError(null);

      if (action === "transcribe") {
        if (view?.capabilities.sttConfigured) {
          const { attachment: uploaded } = await api.uploadAttachment(sessionId, file);
          const res = await api.transcribeAudio(sessionId, uploaded.id);
          const text = res.text.trim();
          if (text) {
            haptic("success");
            setPendingComposerDraft(text);
          } else {
            setSendError("未识别到清晰人声，请重试。");
          }
          return;
        }
        const cleaned = transcript?.trim();
        if (cleaned) {
          haptic("success");
          setPendingComposerDraft(cleaned);
        } else {
          setSendError("当前未配置后端语音转文字模型 (media.stt)，请重试。");
        }
        return;
      }

      const { attachment: uploaded } = await api.uploadAttachment(sessionId, file);
      const requestId = createRequestId();
      const cleanedTranscript = transcript?.trim();
      const displayPrompt = cleanedTranscript ? `🎙️ ${cleanedTranscript}` : "🎙️ 语音消息";

      probeRealtimeConnection(3000);
      const rollback = previewPrompt(sessionId, displayPrompt, [uploaded]);

      try {
        const res = await sendPrompt.mutateAsync({
          prompt: "",
          attachmentIds: [uploaded.id],
          ...(cleanedTranscript ? { audioFallbackText: cleanedTranscript } : {}),
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued) rollback?.();
      } catch (err) {
        rollback?.();
        setSendError(err instanceof Error ? err.message : "语音发送失败，请重试");
      }
    },
    [sessionId, view?.capabilities.sttConfigured, setPendingComposerDraft, sendPrompt, previewPrompt],
  );

  const voiceRecorder = useVoiceRecorder({
    capabilities: view?.capabilities,
    onRecorded: handleVoiceRecorded,
    onError: setSendError,
  });

  const cancelVoiceRef = useRef(voiceRecorder.cancelRecording);
  cancelVoiceRef.current = voiceRecorder.cancelRecording;

  useEffect(() => {
    cancelVoiceRef.current();
  }, [sessionId]);

  return { voiceRecorder };
}
