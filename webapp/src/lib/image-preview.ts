import { api, ApiResponseError } from "./api";

import { readExport } from "./media-download";
import { MediaReadError } from "./media-transport";

const MAX_BYTES = 10 * 1024 * 1024;
const PREVIEW_TIMEOUT_MS = 30_000;

class PreviewError extends Error {}

export async function withPreviewTimeout<T>(
  parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent.aborted) throw parent.reason;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  parent.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, PREVIEW_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (!parent.aborted && controller.signal.aborted) throw new PreviewError("请求超时");
    throw error;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", cancel);
  }
}

export function rasterType(type: string) {
  const mime = type.split(";", 1)[0].trim().toLowerCase();
  return /^image\/(png|jpeg|gif|webp)$/.test(mime) ? mime : null;
}

export function previewFailure(error: unknown) {
  if (error instanceof MediaReadError) {
    return { reason: error.message, canExport: !error.status || error.status === 422 || error.status >= 500 };
  }
  if (error instanceof ApiResponseError) {
    const status = error.status;
    const detail = status === 401 ? "登录已过期，请重开小程序"
      : status === 403 ? "没有访问权限"
      : status === 404 || error.message === "File not found" ? "找不到文件"
      : /exceeds .* MB limit/i.test(error.message) ? "超过预览上限"
      : "请求失败";
    return { reason: detail + "（HTTP " + status + "）", canExport: status >= 500 };
  }
  return {
    reason: error instanceof PreviewError ? error.message : "网络请求失败",
    canExport: true,
  };
}

// Explicit user action only. Keep the signed download URL out of the DOM,
// browser referrers, and query cache. Never send a document to Telegram.
export async function downloadImagePreview(sessionId: string, path: string, signal: AbortSignal) {
  const file = await api.exportWorkspaceFile({ sessionId, path, deliverToChat: false }, signal);
  const mime = rasterType(file.mimeType);
  if (!mime || file.size <= 0 || file.size > MAX_BYTES) throw new PreviewError("仅支持 10 MB 以内的位图");
  const { blob } = await readExport(file, signal);
  if (blob.size !== file.size || rasterType(blob.type) !== mime) {
    throw new PreviewError("图片大小或格式与原文件不符");
  }
  return inlineImage(blob, signal);
}

// Some embedded browsers can decode the same raster bytes inline but cannot load blob: URLs.
export function inlineImage(blob: Blob, signal: AbortSignal) {
  const mime = rasterType(blob.type);
  if (!mime || !blob.size || blob.size > MAX_BYTES) throw new PreviewError("无法转换图片");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new PreviewError("图片转换失败"));
    };
    reader.readAsDataURL(blob.slice(0, blob.size, mime));
  });
}
