import type {
  Attachment,
  AttachmentAdapter,
  CompleteAttachment,
  CreateAttachment,
  PendingAttachment,
} from "@assistant-ui/react";
import type { TurnAttachmentDto } from "@shared/contracts";
import { LARGE_UPLOAD_LIMIT as MAX_FILE_BYTES, SIMPLE_UPLOAD_LIMIT } from "@shared/large-upload";
import { connection } from "./connection";
import { api, buildAttachmentUrl } from "./api";
import { buildComposerCreateAttachment } from "./composer-drafts";
import { isTransientUploadError, planImageCompression } from "./image-compression";

export function toCreateAttachment(
  sessionId: string,
  att: TurnAttachmentDto,
): CreateAttachment {
  return buildComposerCreateAttachment(att, {
    viewUrl: buildAttachmentUrl(sessionId, att.id),
    downloadUrl: buildAttachmentUrl(sessionId, att.id, { download: true }),
  });
}

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const JPEG_QUALITY = 0.78;
const RASTER_COMPRESSIBLE = new Set(["image/jpeg", "image/png", "image/webp"]);
const SERVER_ATTACHMENT_ID_REGEX = /^att_[a-zA-Z0-9_-]+$/;

export function isValidServerAttachmentId(id: string): boolean {
  return SERVER_ATTACHMENT_ID_REGEX.test(id);
}

function isRasterImageFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  return (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/webp" ||
    mime === "image/gif"
  );
}

async function decodeImageForCanvas(
  file: File,
): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; cleanup: () => void } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
        cleanup: () => bitmap.close(),
      };
    } catch {
      // fall through to HTMLImageElement
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = objectUrl;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

async function maybeCompressImage(file: File): Promise<File> {
  if (!RASTER_COMPRESSIBLE.has(file.type.toLowerCase())) return file;
  if (typeof document === "undefined") return file;

  const decoded = await decodeImageForCanvas(file);
  if (!decoded) return file;

  try {
    const plan = planImageCompression({
      width: decoded.width,
      height: decoded.height,
      sizeBytes: file.size,
    });
    if (!plan.shouldCompress) {
      return file;
    }

    const canvas = document.createElement("canvas");
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;

    // Fill white background before drawing so transparent PNGs convert cleanly to JPEG on iOS/iPadOS WebKit
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, plan.width, plan.height);
    decoded.draw(ctx, plan.width, plan.height);

    // Always use image/jpeg (iOS/iPadOS Safari/WKWebView does NOT support canvas WebP encoding and silently falls back to uncompressed PNG!)
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/jpeg", JPEG_QUALITY),
    );
    if (!blob || blob.size === 0 || blob.size >= file.size) return file;

    const baseName = file.name.replace(/\.[^.]+$/, "") || "image";
    return new File([blob], `${baseName}.jpg`, {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  } finally {
    decoded.cleanup();
  }
}

export interface TeleBotAttachmentAdapterHandle {
  adapter: AttachmentAdapter;
  getUploadedByServerId: (serverId: string) => TurnAttachmentDto | undefined;
  resolveServerAttachmentId: (attachmentId: string) => string;
  awaitAttachmentIds: (
    attachmentIds: string[],
  ) => Promise<{ serverIds: string[]; failedIds: string[] }>;
  registerHydrated: (attachment: TurnAttachmentDto) => void;
  clearCache: () => void;
}

export interface AttachmentUploadCallbacks {
  onStatus?: (status: { state: "uploading" | "done" | "error"; label?: string } | null) => void;
  onUploaded?: (attachment: TurnAttachmentDto) => void;
  onRemoved?: (serverAttachmentId: string) => void;
}

// All mounted composers share the mobile uplink. Do not hash or send another
// file until the previous one has settled, including its reconnect window.
let uploadTail = Promise.resolve();

export function createTeleBotAttachmentAdapter(
  sessionId: string,
  callbacks?: AttachmentUploadCallbacks,
): TeleBotAttachmentAdapterHandle {
  const byClientId = new Map<string, TurnAttachmentDto>();
  const byServerId = new Map<string, TurnAttachmentDto>();
  const pendingUploads = new Map<
    string,
    { controller: AbortController; promise: Promise<TurnAttachmentDto | null>; settle: (value: TurnAttachmentDto | null) => void }
  >();
  let counter = 0;
  let activeId: string | undefined;

  const adapter: AttachmentAdapter = {
    accept: "*",

    async *add({ file }: { file: File }): AsyncGenerator<PendingAttachment, void> {
      counter += 1;
      const clientId = `local-${Date.now()}-${counter}`;
      const isImage = isRasterImageFile(file);
      const attachmentType = isImage ? "image" : "file";
      const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;

      if (file.size === 0) {
        callbacks?.onStatus?.({ state: "error", label: "不能上传空文件" });
        yield {
          id: clientId,
          type: attachmentType,
          name: file.name || "file",
          contentType: file.type || "application/octet-stream",
          file,
          status: { type: "incomplete", reason: "error", message: "不能上传空文件" },
        };
        return;
      }

      if (file.size > maxBytes) {
        const msg = isImage ? "图片超过 15 MiB 上限" : "文件超过 2 GiB 上限";
        callbacks?.onStatus?.({ state: "error", label: msg });
        yield {
          id: clientId,
          type: attachmentType,
          name: file.name || "file",
          contentType: file.type || "application/octet-stream",
          file,
          status: { type: "incomplete", reason: "error", message: msg },
        };
        return;
      }

      let settleUpload!: (value: TurnAttachmentDto | null) => void;
      const uploadPromise = new Promise<TurnAttachmentDto | null>((resolve) => {
        settleUpload = resolve;
      });
      const controller = new AbortController();
      pendingUploads.set(clientId, { controller, promise: uploadPromise, settle: settleUpload });

      if (!activeId) callbacks?.onStatus?.({ state: "uploading", label: "等待上传 " + file.name });
      yield {
        id: clientId,
        type: attachmentType,
        name: file.name || "upload",
        contentType: file.type || "application/octet-stream",
        file,
        status: { type: "running", reason: "uploading", progress: 0 },
      };

      const previous = uploadTail;
      let unlock!: () => void;
      uploadTail = new Promise<void>((resolve) => { unlock = resolve; });
      await previous;
      const release = () => {
        if (activeId === clientId) activeId = undefined;
        unlock();
      };
      let result: PendingAttachment;
      try {
        if (controller.signal.aborted) return;
        activeId = clientId;
        const prepared = isImage ? await maybeCompressImage(file) : file;
        if (controller.signal.aborted) return;
        const sizeKb = Math.max(1, Math.round(prepared.size / 1024));
        callbacks?.onStatus?.({
          state: "uploading",
          label: `正在上传 (${sizeKb} KB)...`,
        });

        const initialOrigin = connection.uploadOrigin();
        const uploadOnce = () =>
          api.uploadAttachment(sessionId, prepared, (pct, stage, detail) => {
            if (controller.signal.aborted) return;
            const total = (prepared.size / 1048576).toFixed(1);
            const route = connection.uploadRoute(prepared.size > SIMPLE_UPLOAD_LIMIT);
            const label = stage === "hash" ? `计算指纹 ${pct}%` :
              stage === "recover" ? `网络中断 · ${pct}% · ${detail}` :
              stage === "verify" ? "正在核验完整文件" :
              stage === "upload" ? [route, `${pct}% / ${total} MiB`, detail].filter(Boolean).join(" · ") :
              pct >= 99 ? "等待服务端确认" : `${route} · 上传中 ${pct}% (${sizeKb} KB)`;
            callbacks?.onStatus?.({ state: "uploading", label: file.name + " · " + label });
          }, controller.signal);

        let res: Awaited<ReturnType<typeof api.uploadAttachment>>;
        try {
          res = await uploadOnce();
        } catch (firstErr) {
          if (controller.signal.aborted || prepared.size > SIMPLE_UPLOAD_LIMIT ||
              initialOrigin !== connection.uploadOrigin() || !isTransientUploadError(firstErr)) throw firstErr;
          callbacks?.onStatus?.({
            state: "uploading",
            label: `网络波动，正在自动重试 (${sizeKb} KB)...`,
          });
          await new Promise((r) => window.setTimeout(r, 600));
          if (controller.signal.aborted || initialOrigin !== connection.uploadOrigin()) throw firstErr;
          res = await uploadOnce();
        }

        if (controller.signal.aborted) return;
        byClientId.set(clientId, res.attachment);
        byServerId.set(res.attachment.id, res.attachment);
        settleUpload(res.attachment);
        callbacks?.onUploaded?.(res.attachment);
        callbacks?.onStatus?.({ state: "done", label: `已上传 ${res.attachment.name}` });

        result = {
          id: clientId,
          type: res.attachment.kind === "image" ? "image" : "file",
          name: res.attachment.name,
          contentType: res.attachment.mimeType,
          file: prepared,
          status: { type: "requires-action", reason: "composer-send" },
        };
      } catch (err) {
        settleUpload(null);
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : "上传失败";
        callbacks?.onStatus?.({ state: "error", label: message });
        result = {
          id: clientId,
          type: attachmentType,
          name: file.name || "upload",
          contentType: file.type || "application/octet-stream",
          file,
          status: { type: "incomplete", reason: "error", message },
        };
      } finally {
        release();
        pendingUploads.delete(clientId);
      }
      yield result;
    },

    async send(attachment: PendingAttachment): Promise<CompleteAttachment> {
      let uploaded = byClientId.get(attachment.id);
      if (!uploaded) {
        const pending = pendingUploads.get(attachment.id);
        if (pending) {
          uploaded = (await pending.promise) ?? undefined;
        }
      }
      if (!uploaded) {
        if (attachment.file.size > SIMPLE_UPLOAD_LIMIT) throw new Error("大文件尚未上传完成，请重新选择原文件续传");
        const prepared = isRasterImageFile(attachment.file)
          ? await maybeCompressImage(attachment.file)
          : attachment.file;
        const res = await api.uploadAttachment(sessionId, prepared);
        uploaded = res.attachment;
        byClientId.set(attachment.id, uploaded);
        byServerId.set(uploaded.id, uploaded);
      }

      if (!activeId) callbacks?.onStatus?.(null);

      const url = buildAttachmentUrl(sessionId, uploaded.id);
      if (uploaded.kind === "image") {
        return {
          id: uploaded.id,
          type: "image",
          name: uploaded.name,
          contentType: uploaded.mimeType,
          status: { type: "complete" },
          content: [{ type: "image", image: url, filename: uploaded.name }],
        };
      }

      return {
        id: uploaded.id,
        type: "file",
        name: uploaded.name,
        contentType: uploaded.mimeType,
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data:
              uploaded.kind === "audio"
                ? url
                : buildAttachmentUrl(sessionId, uploaded.id, { download: true }),
            mimeType: uploaded.mimeType,
            filename: uploaded.name,
          },
        ],
      };
    },

    async remove(attachment: Attachment): Promise<void> {
      const pending = pendingUploads.get(attachment.id);
      if (pending) {
        pending.controller.abort();
        pending.settle(null);
        pendingUploads.delete(attachment.id);
      }
      const uploaded = byClientId.get(attachment.id);
      const serverId = uploaded?.id ?? attachment.id;
      if (uploaded) {
        byClientId.delete(attachment.id);
      }
      callbacks?.onRemoved?.(serverId);
      if (!activeId || activeId === attachment.id) callbacks?.onStatus?.(null);
    },
  };

  return {
    adapter,
    getUploadedByServerId: (serverId: string) => byServerId.get(serverId),
    resolveServerAttachmentId: (attachmentId: string) =>
      byClientId.get(attachmentId)?.id ?? attachmentId,
    awaitAttachmentIds: async (attachmentIds: string[]) => {
      const serverIds: string[] = [];
      const failedIds: string[] = [];
      for (const rawId of attachmentIds) {
        const mapped = byClientId.get(rawId)?.id;
        if (mapped && isValidServerAttachmentId(mapped)) {
          serverIds.push(mapped);
          continue;
        }
        const pending = pendingUploads.get(rawId);
        if (pending) {
          const uploaded = await pending.promise;
          if (uploaded && isValidServerAttachmentId(uploaded.id)) {
            serverIds.push(uploaded.id);
          } else {
            failedIds.push(rawId);
          }
          continue;
        }
        if (isValidServerAttachmentId(rawId)) {
          serverIds.push(rawId);
          continue;
        }
        failedIds.push(rawId);
      }
      return { serverIds, failedIds };
    },
    registerHydrated: (attachment: TurnAttachmentDto) => {
      byServerId.set(attachment.id, attachment);
    },
    clearCache: () => {
      for (const entry of pendingUploads.values()) {
        entry.controller.abort();
        entry.settle(null);
      }
      pendingUploads.clear();
      byClientId.clear();
      byServerId.clear();
    },
  };
}
