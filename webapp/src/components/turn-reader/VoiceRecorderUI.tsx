import { memo, useContext } from "react";
import { Loader2, Mic, Send, Square, Trash2 } from "lucide-react";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Prominent WeChat-style microphone button rendered directly beside the composer send button.
 * Module-level stable component backed by QuickComposerContext (never defined inline).
 */
export const ComposerVoiceButton = memo(function ComposerVoiceButton() {
  const { voice } = useContext(QuickComposerContext);
  if (!voice) return null;

  const isRecording = voice.state === "recording";
  const isUploading = voice.state === "uploading";
  const modeHint =
    voice.mode === "native_audio"
      ? "原生语音输入（点击开始录音）"
      : voice.mode === "server_stt"
        ? "语音输入（自动经小模型转文字）"
        : "语音输入（点击开始录音）";

  return (
    <Button
      type="button"
      size="icon"
      variant={isRecording ? "destructive" : "secondary"}
      disabled={isUploading}
      title={isRecording ? "结束并发送语音" : modeHint}
      aria-label={isRecording ? "结束并发送语音" : "开始录音"}
      data-slot="tele-voice-record-btn"
      className={cn(
        "size-8 shrink-0 rounded-full transition-all touch-manipulation active:scale-95",
        isRecording
          ? "animate-pulse shadow-sm shadow-destructive/30 motion-reduce:animate-none"
          : "border border-primary/35 bg-primary/12 text-primary hover:bg-primary/20",
      )}
      onClick={() => {
        if (isRecording) {
          haptic("medium");
          void voice.stopAndSend();
        } else {
          haptic("light");
          void voice.startRecording();
        }
      }}
    >
      {isUploading ? (
        <Loader2 className="size-4 animate-spin" />
      ) : isRecording ? (
        <Square className="size-3.5 fill-current" />
      ) : (
        <Mic className="size-4" />
      )}
    </Button>
  );
});

/**
 * Live WeChat-style recording & upload bar rendered right above the composer input.
 */
export const VoiceRecordingBar = memo(function VoiceRecordingBar() {
  const { voice } = useContext(QuickComposerContext);
  if (!voice || voice.state === "idle") return null;

  const isUploading = voice.state === "uploading";
  const modeBadge =
    voice.mode === "native_audio"
      ? "原生音频"
      : voice.mode === "server_stt"
        ? "小模型转写"
        : "语音转文字";

  return (
    <div
      data-slot="tele-voice-recording-bar"
      className="animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none mb-2 rounded-xl border border-destructive/40 bg-destructive/[0.08] px-3 py-2 text-xs shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isUploading ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
          ) : (
            <span className="relative flex size-2.5 shrink-0">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive opacity-75 motion-reduce:animate-none" />
              <span className="relative inline-flex size-2.5 rounded-full bg-destructive" />
            </span>
          )}
          <span className="font-medium text-foreground tabular-nums">
            {isUploading ? "正在上传并处理语音…" : `正在录音 ${formatDuration(voice.elapsedSec)}`}
          </span>
          <Badge
            variant="outline"
            className="h-4 shrink-0 border-primary/35 px-1.5 text-[10px] text-primary"
          >
            {modeBadge}
          </Badge>
        </div>

        {!isUploading && (
          <div className="flex shrink-0 items-center gap-1.5">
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
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1 rounded-full px-3 text-xs touch-manipulation"
              onClick={() => {
                haptic("medium");
                void voice.stopAndSend();
              }}
            >
              <Send className="size-3" />
              发送语音
            </Button>
          </div>
        )}
      </div>

      {voice.liveTranscript && (
        <div className="mt-1.5 rounded-md bg-background/80 px-2 py-1 text-[11px] text-foreground/90 leading-snug break-words">
          {voice.liveTranscript}
        </div>
      )}
    </div>
  );
});
