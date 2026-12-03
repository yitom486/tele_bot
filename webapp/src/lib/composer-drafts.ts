import type { CreateAttachment } from "@assistant-ui/react";
import type { TurnAttachmentDto } from "../../../src/shared/contracts";

export const MAX_PERSISTED_ATTACHMENT_SESSIONS = 20;
export const MAX_ATTACHMENTS_PER_SESSION = 10;

export function upsertComposerAttachmentList(
  prev: readonly TurnAttachmentDto[] | undefined,
  next: TurnAttachmentDto,
): TurnAttachmentDto[] {
  const base = (prev ?? []).filter((item) => item.id !== next.id);
  const combined = [...base, next];
  return combined.length > MAX_ATTACHMENTS_PER_SESSION
    ? combined.slice(combined.length - MAX_ATTACHMENTS_PER_SESSION)
    : combined;
}

export function removeComposerAttachmentFromList(
  prev: readonly TurnAttachmentDto[] | undefined,
  attachmentId: string,
): TurnAttachmentDto[] {
  if (!prev || prev.length === 0) return [];
  return prev.filter((item) => item.id !== attachmentId);
}

export function pruneComposerAttachmentsMap(
  map: Record<string, TurnAttachmentDto[]>,
): Record<string, TurnAttachmentDto[]> {
  const entries = Object.entries(map).filter(([, list]) => Array.isArray(list) && list.length > 0);
  const sliced =
    entries.length > MAX_PERSISTED_ATTACHMENT_SESSIONS
      ? entries.slice(entries.length - MAX_PERSISTED_ATTACHMENT_SESSIONS)
      : entries;
  return Object.fromEntries(sliced);
}

/**
 * Converts a persisted server-uploaded `TurnAttachmentDto` into `@assistant-ui/core`'s native
 * `CreateAttachment` payload so it can be re-hydrated into the composer without re-uploading.
 */
export function buildComposerCreateAttachment(
  att: TurnAttachmentDto,
  urls: { viewUrl: string; downloadUrl: string },
): CreateAttachment {
  if (att.kind === "image") {
    return {
      id: att.id,
      type: "image",
      name: att.name,
      contentType: att.mimeType,
      content: [{ type: "image", image: urls.viewUrl, filename: att.name }],
    };
  }
  return {
    id: att.id,
    type: "file",
    name: att.name,
    contentType: att.mimeType,
    content: [
      {
        type: "file",
        data: urls.downloadUrl,
        mimeType: att.mimeType,
        filename: att.name,
      },
    ],
  };
}
