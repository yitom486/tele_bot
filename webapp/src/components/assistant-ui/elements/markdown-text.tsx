"use client";

import { memo, type FC } from "react";
import { useAuiState, type TextMessagePartProps } from "@assistant-ui/react";
import { StreamdownRenderer } from "@/components/StreamdownRenderer";
import { cn } from "@/lib/utils";

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  className?: string;
};

/**
 * Renders assistant Markdown incrementally via Streamdown without @assistant-ui's `useSmooth`
 * wrapper (which resets `displayedText` to `""` whenever `PartByIndexProvider` shifts a part's
 * index and creates a new `aui.part` scope, causing already-rendered text to replay on tool calls).
 *
 * Earlier text segments in an interleaved timeline are automatically frozen (`isStreaming = false`)
 * as soon as a subsequent tool call or segment is appended after them, and styled as muted interim
 * progress narration so users can immediately distinguish them from the final answer.
 */
const MarkdownTextImpl: FC<MarkdownTextProps> = ({
  text: propText,
  status: propStatus,
  className,
}) => {
  const text = useAuiState((s) => {
    if (s.part.type === "text" || s.part.type === "reasoning") return s.part.text;
    return propText ?? "";
  });

  const isRunningStatus = useAuiState((s) => {
    const status = s.part.status ?? propStatus;
    return status?.type === "running";
  });

  const isLastPart = useAuiState((s) => {
    const parts = s.message.parts;
    return parts.length === 0 || parts[parts.length - 1] === s.part;
  });

  const isInterimNarration = useAuiState((s) => {
    if (s.part.type !== "text") return false;
    const parts = s.message.parts;
    const idx = parts.indexOf(s.part);
    if (idx < 0) return false;
    for (let i = idx + 1; i < parts.length; i += 1) {
      const nextType = parts[i]?.type;
      if (nextType === "tool-call" || nextType === "reasoning") {
        return true;
      }
    }
    return false;
  });

  const isMessageRunning = useAuiState((s) => s.message.status?.type === "running");

  const isStreaming = isRunningStatus && isLastPart;

  if (isInterimNarration) {
    return (
      <div
        data-slot="tele-interim-narration"
        data-streaming={isMessageRunning ? "true" : undefined}
        className={cn(
          "my-2 border-l-2 pl-2.5 text-[13px] leading-relaxed text-muted-foreground transition-colors",
          isMessageRunning ? "border-primary/45" : "border-border/80",
        )}
      >
        {isMessageRunning && (
          <div className="mb-0.5 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground/90">
            <span className="size-1.5 rounded-full bg-primary/75 animate-pulse motion-reduce:animate-none" />
            <span className="shimmer shimmer-speed-140">过程播报 · 非最终回答</span>
          </div>
        )}
        <StreamdownRenderer
          markdown={text}
          isStreaming={isStreaming}
          className={cn("opacity-90", className)}
        />
      </div>
    );
  }

  return (
    <StreamdownRenderer
      markdown={text}
      isStreaming={isStreaming}
      className={className}
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);
