import { useCallback, useEffect, useMemo, useState } from "react";
import { createTeleBotAttachmentAdapter } from "@/lib/attachment-adapter";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { TurnAttachmentDto } from "@shared/contracts";

export function useComposerAttachments(
  sessionId: string | null,
  setSendError: (error: string | null) => void,
) {
  const addComposerAttachment = useWorkbenchStore((s) => s.addComposerAttachment);
  const removeComposerAttachment = useWorkbenchStore((s) => s.removeComposerAttachment);
  const [uploadStatus, setUploadStatus] = useState<{
    state: "uploading" | "done" | "error";
    label?: string;
  } | null>(null);
  useEffect(() => setUploadStatus(null), [sessionId]);
  const attachmentHandle = useMemo(
    () =>
      sessionId
        ? createTeleBotAttachmentAdapter(sessionId, {
            onStatus: (st) => {
              setUploadStatus(st);
              if (st?.state === "error" && st.label) {
                setSendError(st.label);
              }
            },
            onUploaded: (att) => {
              addComposerAttachment(sessionId, att);
            },
            onRemoved: (serverId) => {
              removeComposerAttachment(sessionId, serverId);
            },
          })
        : null,
    [sessionId, addComposerAttachment, removeComposerAttachment],
  );

  const resolveServerAttachmentId = useCallback(
    (attachmentId: string) => attachmentHandle?.resolveServerAttachmentId(attachmentId) ?? attachmentId,
    [attachmentHandle],
  );

  const handleHydrateAttachment = useCallback(
    (att: TurnAttachmentDto) => {
      attachmentHandle?.registerHydrated(att);
    },
    [attachmentHandle],
  );

  return { attachmentHandle, uploadStatus, resolveServerAttachmentId, handleHydrateAttachment };
}
