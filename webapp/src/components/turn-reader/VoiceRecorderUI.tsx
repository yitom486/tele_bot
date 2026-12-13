import { memo, useContext, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { Check, Loader2, Mic, Send, Square, Trash2, X } from "lucide-react";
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
const SLIDE_LEFT_DIRECT_SEND_PX = 52;

/**
 * ChatGPT-style dictate-first microphone button (also supporting WeChat hold-to-talk):
 * - Hold & release (or quick tap to start, tap again to finish): transcribe into composer input box
 * - Slide up while holding: cancel
 * - Slide left while holding: send raw voice directly
 * Module-level stable component backed by QuickComposerContext (never defined inline).
 */
export const ComposerVoiceButton = memo(function ComposerVoiceButton() {
  const { voice } = useContext(QuickComposerContext);
  const originRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const lastIntentRef = useRef<VoiceReleaseIntent>("transcribe");

  if (!voice) return null;

  const isRecording = voice.state === "recording";
  const isBusy = voice.state === "uploading" || voice.state === "transcribing";
  const intent = voice.releaseIntent;
  const isDictateDefault = voice.defaultIntent === "transcribe";

  const modeHint = isDictateDefault
    ? "按住或点按说话，结束自动转文字到输入框（上滑取消，左滑直发原声）"
    : "按住或点按说话，结束发送语音（上滑取消）";

  const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (isBusy) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();

    // Second tap in hands-free mode finishes immediately and returns to composer input
    if (isRecording && voice.isHandsFree) {
      haptic("medium");
      if (isDictateDefault) {
        void voice.stopAndTranscribe();
      } else {
        void voice.stopAndSend();
      }
      return;
    }

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }
    originRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    lastIntentRef.current = voice.defaultIntent;
    haptic("light");
    void voice.beginHold();
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    const dy = origin.y - e.clientY;
    const dx = origin.x - e.clientX;

    let nextIntent: VoiceReleaseIntent = voice.defaultIntent;
    if (dy >= SLIDE_UP_CANCEL_PX) {
      nextIntent = "cancel";
    } else if (isDictateDefault && dx >= SLIDE_LEFT_DIRECT_SEND_PX) {
      nextIntent = "send";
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
      aria-label={isRecording ? "结束语音输入" : "语音输入（按住或点按说话）"}
      data-slot="tele-voice-record-btn"
      className={cn(
        "size-8 shrink-0 rounded-full transition-all touch-none select-none",
        isRecording
          ? intent === "cancel"
            ? "scale-110 shadow-md shadow-destructive/35"
            : intent === "send" && isDictateDefault
              ? "scale-110 bg-emerald-600 text-white hover:bg-emerald-600 shadow-md shadow-emerald-600/35"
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
      ) : isRecording && intent === "send" && isDictateDefault ? (
        <Send className="size-3.5" />
      ) : isRecording && voice.isHandsFree ? (
        <Square className="size-3.5 fill-current" />
      ) : (
        <Mic className="size-4" />
      )}
    </Button>
  );
});

/**
 * Live recording & dictation status bar rendered directly above the composer input.
 */
export const VoiceRecordingBar = memo(function VoiceRecordingBar() {
  const { voice } = useContext(QuickComposerContext);
  if (!voice || voice.state === "idle") return null;

  const isUploading = voice.state === "uploading";
  const isTranscribing = voice.state === "transcribing";
  const isBusy = isUploading || isTranscribing;
  const intent = voice.releaseIntent;
  const isDictateDefault = voice.defaultIntent === "transcribe";

  const modeBadge = isDictateDefault
    ? "语音输入"
    : voice.mode === "native_audio"
      ? "原生音频"
      : "语音转文字";

  const gestureText = voice.isHandsFree
    ? isDictateDefault
      ? "录音中，说完点「完成转字」填入输入框"
      : "录音中，说完点「发送语音」"
    : intent === "cancel"
      ? "松开手指，取消录音"
      : intent === "send" && isDictateDefault
        ? "松开手指，直接发送原声"
        : isDictateDefault
          ? "松开转文字入框 · 上滑取消 · 左滑直发"
          : "松开发送 · 上滑取消";

  return (
    <div
      data-slot="tele-voice-recording-bar"
      className={cn(
        "animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none mb-2 rounded-xl border px-3 py-2 text-xs shadow-xs transition-colors select-none",
        !isBusy && intent === "cancel"
          ? "border-destructive/60 bg-destructive/15"
          : !isBusy && intent === "send" && isDictateDefault
            ? "border-emerald-500/60 bg-emerald-500/15"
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
                    : intent === "send" && isDictateDefault
                      ? "bg-emerald-500"
                      : "bg-primary",
                )}
              />
              <span
                className={cn(
                  "relative inline-flex size-2.5 rounded-full",
                  intent === "cancel"
                    ? "bg-destructive"
                    : intent === "send" && isDictateDefault
                      ? "bg-emerald-500"
                      : "bg-primary",
                )}
              />
            </span>
          )}
          <span className="font-medium text-foreground tabular-nums shrink-0">
            {isTranscribing
              ? "正在转文字填入输入框…"
              : isUploading
                ? "正在发送原声…"
                : formatDuration(voice.elapsedSec)}
          </span>
          {!isBusy && (
            <span
              className={cn(
                "truncate font-medium",
                intent === "cancel"
                  ? "text-destructive"
                  : intent === "send" && isDictateDefault
                    ? "text-emerald-700 dark:text-emerald-300"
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

      {!isBusy && voice.isHandsFree && (
        <div className="mt-2 flex items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive touch-manipulation"
            onClick={() => {
              haptic("light");
              voice.cancelRecording();
            }}
          >
            <Trash2 className="size-3.5" />
            取消
          </Button>
          {isDictateDefault && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
              onClick={() => {
                haptic("medium");
                void voice.stopAndSend();
              }}
            >
              <Send className="size-3" />
              直发原声
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1 rounded-full px-3 text-xs touch-manipulation"
            onClick={() => {
              haptic("medium");
              if (isDictateDefault) {
                void voice.stopAndTranscribe();
              } else {
                void voice.stopAndSend();
              }
            }}
          >
            {isDictateDefault ? <Check className="size-3.5" /> : <Send className="size-3" />}
            {isDictateDefault ? "完成转字" : "发送语音"}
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
