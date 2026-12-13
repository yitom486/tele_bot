"use client";

import { useAui, useAuiState } from "@assistant-ui/react";
import { useAttachmentSrc } from "@/hooks/use-attachment-src";

export function useAttachmentState() {
  const aui = useAui();
  const isComposer = aui.attachment.source !== "message";
  const src = useAttachmentSrc();

  const isImage = useAuiState((s) => s.attachment.type === "image");
  const isAudio = useAuiState((s) => {
    const ct = s.attachment.contentType ?? "";
    if (ct.toLowerCase().startsWith("audio/")) return true;
    return /\.(ogg|oga|opus|webm|mp3|m4a|wav|flac|aac)$/i.test(s.attachment.name);
  });
  const audioSrc = useAuiState((s) => {
    const part = s.attachment.content?.find((p) => p.type === "file");
    if (part && part.type === "file" && typeof part.data === "string" && part.data.length > 0) {
      return part.data;
    }
    return undefined;
  });
  const name = useAuiState((s) => s.attachment.name);
  const typeLabel = useAuiState((s) => {
    if ((s.attachment.contentType ?? "").toLowerCase().startsWith("audio/")) {
      return "Audio";
    }
    const type = s.attachment.type;
    switch (type) {
      case "image":
        return "Image";
      case "document":
        return "Document";
      case "file":
        return "File";
      default:
        return type;
    }
  });

  // An attachment on a submission is still being prepared, whether or not the
  // adapter reports progress while it uploads.
  const uploadState = useAuiState((s) =>
    s.attachment.status.type === "incomplete" &&
    s.attachment.status.reason === "error"
      ? "error"
      : s.attachment.status.type === "running" ||
          (s.optional.message?.submission !== undefined &&
            s.attachment.status.type !== "complete")
        ? "uploading"
        : undefined,
  );
  const isUploading = uploadState === "uploading";
  const isError = uploadState === "error";

  const errorMessage = useAuiState((s) =>
    s.attachment.status.type === "incomplete" &&
    s.attachment.status.reason === "error"
      ? (s.attachment.status.message ?? "Upload failed")
      : undefined,
  );

  return {
    isComposer,
    src,
    isImage,
    isAudio,
    audioSrc,
    name,
    typeLabel,
    isUploading,
    isError,
    errorMessage,
  };
}
