"use client";

import { memo, type FC } from "react";
import { useAuiState, type TextMessagePartProps } from "@assistant-ui/react";
import { StreamdownRenderer } from "@/components/StreamdownRenderer";

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  className?: string;
};

/**
 * Renders assistant Markdown incrementally via Streamdown without @assistant-ui's `useSmooth`
 * wrapper (which resets `displayedText` to `""` whenever `PartByIndexProvider` shifts a part's
 * index and creates a new `aui.part` scope, causing already-rendered text to replay on tool calls).
 *
 * Earlier text segments in an interleaved timeline are automatically frozen (`isStreaming = false`)
 * as soon as a subsequent tool call or segment is appended after them.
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

  const isStreaming = isRunningStatus && isLastPart;

  return (
    <StreamdownRenderer
      markdown={text}
      isStreaming={isStreaming}
      className={className}
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);
