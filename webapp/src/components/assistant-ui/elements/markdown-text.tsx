"use client";

import { memo, type FC } from "react";
import { useAuiState, type TextMessagePartProps } from "@assistant-ui/react";
import { StreamdownRenderer } from "@/components/StreamdownRenderer";

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  className?: string;
};

const MarkdownTextImpl: FC<MarkdownTextProps> = ({ text: propText, status: propStatus, className }) => {
  const part = useAuiState((s) => {
    if (s.part.type !== "text" && s.part.type !== "reasoning") return null;
    return s.part;
  });

  const text = part?.text ?? propText ?? "";
  const isStreaming = (part?.status?.type ?? propStatus?.type) === "running";

  return (
    <StreamdownRenderer
      markdown={text}
      isStreaming={isStreaming}
      className={className}
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);
