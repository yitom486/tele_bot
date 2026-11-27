"use client";

import { memo, useMemo, type FC } from "react";
import { INTERNAL, useAuiState, type TextMessagePartProps } from "@assistant-ui/react";
import { StreamdownRenderer } from "@/components/StreamdownRenderer";

const { useSmooth, withSmoothContextProvider } = INTERNAL;

const SMOOTH_STREAM_OPTIONS = {
  drainMs: 320,
  maxCharIntervalMs: 12,
  maxCharsPerFrame: 6,
  minCommitMs: 48,
} as const;

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  className?: string;
};

const MarkdownTextImpl: FC<MarkdownTextProps> = ({ text: propText, status: propStatus, className }) => {
  const part = useAuiState((s) => {
    if (s.part.type !== "text" && s.part.type !== "reasoning") return null;
    return s.part;
  });

  const partState = useMemo(
    () => ({
      type: (part?.type ?? "text") as "text" | "reasoning",
      text: part?.text ?? propText ?? "",
      status: part?.status ?? propStatus ?? ({ type: "complete", reason: "stop" } as const),
    }),
    [part?.type, part?.text, part?.status, propText, propStatus],
  );

  const smoothState = useSmooth(
    partState as Parameters<typeof useSmooth>[0],
    SMOOTH_STREAM_OPTIONS,
  );
  const isStreaming = smoothState.status.type === "running";

  return (
    <StreamdownRenderer
      markdown={smoothState.text}
      isStreaming={isStreaming}
      className={className}
    />
  );
};

export const MarkdownText = memo(withSmoothContextProvider(MarkdownTextImpl));
