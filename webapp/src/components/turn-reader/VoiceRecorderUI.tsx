import { memo, useContext, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { FileText, Loader2, Mic, Send, Trash2, X } from "lucide-react";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";
import type { VoiceReleaseIntent } from "@/hooks/use-voice-recorder";

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const SLIDE_UP_CANCEL_PX = 48;
const SLIDE_LEFT_TRANSCRIBE_PX = 52;

/**
 * Prominent WeChat-style Hold-to-Talk microphone button rendered directly beside the Send button.
 * - Press & hold: start recording
 * - Release: send immediately
 * - Slide up while holding: cancel
 * - Slide left while holding: transcribe into composer input box (editable before sending)
 * Module-level stable component backed by QuickComposerContext (never defined inline).
 */
export const ComposerVoiceButton = memo(function ComposerVoiceButton() {
  const { voice } = useContext(QuickComposerContext);
  const originRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const lastIntentRef = useRef<VoiceReleaseIntent>("send");

  if (!voice) return null;

  const isRecording = voice.state === "recording";
  const isBusy = voice.state === "uploading" || voice.state === "transcribing";
  const intent = voice.releaseIntent;

  const modeHint =
    voice.mode === "native_audio"
      ? "按住说话，松开发送（上滑取消，左滑转文字）"
      : voice.mode === "server_stt"
        ? "按住说话，松开经小模型转写发送（上滑取消，左滑转文字）"
        : "按住说话，松开发送（上滑取消）";

  const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (isBusy) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }
    originRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    lastIntentRef.current = "send";
    haptic("light");
    void voice.beginHold();
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    const dy = origin.y - e.clientY;
    const dx = origin.x - e.clientX;

    let nextIntent: VoiceReleaseIntent = "send";
    if (dy >= SLIDE_UP_CANCEL_PX) {
      nextIntent = "cancel";
    } else if (voice.canTranscribeToInput && dx >= SLIDE_LEFT_TRANSCRIBE_PX) {
      nextIntent = "transcribe";
    }

    if (nextIntent !== lastIntentRef.current) {
      lastIntentRef.current = nextIntent;
      voice.updateReleaseIntent(nextIntent);
      haptic(nextIntent === "cancel" ? "error" : "light");
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    originRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    haptic(lastIntentRef.current === "cancel" ? "light" : "medium");
    voice.endHold();
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    originRef.current = null;
    voice.endHold({ cancelledBySystem: true });
  };

  return (
    <Button
      type="button"
      size="icon"
      variant={
        isRecording
          ? intent === "cancel"
            ? "destructive"
            : "default"
          : "secondary"
      }
      disabled={isBusy}
      title={modeHint}
      aria-label="按住说话，松开发送"
      data-slot="tele-voice-record-btn"
      className={cn(
        "size-8 shrink-0 rounded-full transition-all touch-none select-none",
        isRecording
          ? intent === "cancel"
            ? "scale-110 shadow-md shadow-destructive/35"
            : intent === "transcribe"
              ? "scale-110 bg-amber-500 text-white hover:bg-amber-500 shadow-md shadow-amber-500/35"
              : "scale-110 shadow-md shadow-primary/35 ring-4 ring-primary/25"
          : "border border-primary/35 bg-primary/12 text-primary hover:bg-primary/20 active:scale-95",
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onContextMenu={(e) => e.preventDefault()}
    >
      {isBusy ? (
        <Loader2 className="size-4 animate-spin" />
      ) : isRecording && intent === "cancel" ? (
        <X className="size-4" />
      ) : isRecording && intent === "transcribe" ? (
        <FileText className="size-4" />
      ) : (
        <Mic className="size-4" />
      )}
    </Button>
  );
});

/**
 * Live WeChat-style recording & gesture status bar rendered directly above the composer input.
 */
export const VoiceRecordingBar = memo(function VoiceRecordingBar() {
  const { voice } = useContext(QuickComposerContext);
  if (!voice || voice.state === "idle") return null;

  const isUploading = voice.state === "uploading";
  const isTranscribing = voice.state === "transcribing";
  const isBusy = isUploading || isTranscribing;
  const intent = voice.releaseIntent;

  const modeBadge =
    voice.mode === "native_audio"
      ? "原生音频"
      : voice.mode === "server_stt"
        ? "小模型转写"
        : "语音转文字";

  const gestureText =
    intent === "cancel"
      ? "松开手指，取消发送"
      : intent === "transcribe"
        ? "松开手指，转文字到输入框"
        : voice.canTranscribeToInput
          ? "松开发送 · 上滑取消 · 左滑转文字"
          : "松开发送 · 上滑取消";

  return (
    <div
      data-slot="tele-voice-recording-bar"
      className={cn(
        "animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none mb-2 rounded-xl border px-3 py-2 text-xs shadow-xs transition-colors select-none",
        !isBusy && intent === "cancel"
          ? "border-destructive/60 bg-destructive/15"
          : !isBusy && intent === "transcribe"
            ? "border-amber-500/60 bg-amber-500/15"
            : "border-primary/40 bg-primary/[0.08]",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isBusy ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
          ) : (
            <span className="relative flex size-2.5 shrink-0">
              <span
                className={cn(
                  "absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 motion-reduce:animate-none",
                  intent === "cancel"
                    ? "bg-destructive"
                    : intent === "transcribe"
                      ? "bg-amber-500"
                      : "bg-primary",
                )}
              />
              <span
                className={cn(
                  "relative inline-flex size-2.5 rounded-full",
                  intent === "cancel"
                    ? "bg-destructive"
                    : intent === "transcribe"
                      ? "bg-amber-500"
                      : "bg-primary",
                )}
              />
            </span>
          )}
          <span className="font-medium text-foreground tabular-nums shrink-0">
            {isTranscribing
              ? "正在转写为文字…"
              : isUploading
                ? "正在发送语音…"
                : formatDuration(voice.elapsedSec)}
          </span>
          {!isBusy && (
            <span
              className={cn(
                "truncate font-medium",
                intent === "cancel"
                  ? "text-destructive"
                  : intent === "transcribe"
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-muted-foreground",
              )}
            >
              {gestureText}
            </span>
          )}
        </div>

        <Badge
          variant="outline"
          className="h-4 shrink-0 border-primary/35 px-1.5 text-[10px] text-primary"
        >
          {modeBadge}
        </Badge>
      </div>

      {!isBusy && (
        <div className="mt-1.5 hidden sm:flex items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-destructive"
            onClick={() => voice.cancelRecording()}
          >
            <Trash2 className="size-3" />
            取消
          </Button>
          {voice.canTranscribeToInput && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => void voice.stopAndTranscribe()}
            >
              <FileText className="size-3" />
              转文字
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="h-6 gap-1 rounded-full px-2.5 text-[11px]"
            onClick={() => void voice.stopAndSend()}
          >
            <Send className="size-3" />
            发送
          </Button>
        </div>
      )}

      {voice.liveTranscript && (
        <div className="mt-1.5 rounded-md bg-background/80 px-2 py-1 text-[11px] text-foreground/90 leading-snug break-words">
          {voice.liveTranscript}
        </div>
      )}
    </div>
  );
});
