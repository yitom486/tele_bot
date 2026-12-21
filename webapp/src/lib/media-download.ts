import { DOWNLOAD_PART_BYTES, type WorkspaceFileExportResponseDto } from "@shared/contracts";
import { connection } from "./connection";
import { getHostPlatformName, triggerPlatformDownload } from "./platform";
import { transferLabel, type MediaRead } from "./media-transport";

function validate(file: WorkspaceFileExportResponseDto) {
  const token = /^\/dl\/([a-f0-9]{48})\/[^/?#]+$/i.exec(file.downloadUrl)?.[1];
  if (!token || (file.transferPath && file.transferPath !== "/api/downloads/" + token) ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 25 * 1024 * 1024) {
    throw new Error("文件地址或大小无效");
  }
}

export async function readExport(file: WorkspaceFileExportResponseDto, signal: AbortSignal): Promise<MediaRead> {
  validate(file);
  const start = performance.now();
  // During a rolling deploy an older gateway may only advertise the signed HTTPS URL.
  if (!file.transferPath) {
    const response = await fetch(file.downloadUrl, {
      signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const blob = await response.blob();
    if (blob.size !== file.size) throw new Error("文件大小不符");
    return { blob, elapsedMs: Math.round(performance.now() - start), route: "entry", attempts: ["entry"] };
  }
  const chunks: Blob[] = [];
  const attempts: MediaRead["attempts"] = [];
  for (let offset = 0; offset < file.size; offset += DOWNLOAD_PART_BYTES) {
    const part = await connection.readMedia(
      file.transferPath + "?part=" + chunks.length, signal, Math.min(DOWNLOAD_PART_BYTES, file.size - offset),
    );
    chunks.push(part.blob);
    for (const route of part.attempts) if (route !== attempts.at(-1)) attempts.push(route);
  }
  return {
    blob: new Blob(chunks, { type: file.mimeType }),
    route: attempts.at(-1)!, attempts, elapsedMs: Math.round(performance.now() - start),
  };
}

export async function saveExport(file: WorkspaceFileExportResponseDto, signal: AbortSignal) {
  validate(file);
  if (signal.aborted) throw signal.reason;
  if (getHostPlatformName() === "telegram") {
    // Telegram's native download prompt accepts an HTTPS URL, not a blob or a data channel.
    const { url, route } = await connection.nativeDownload(file.downloadUrl, file.size, signal);
    if (signal.aborted) throw signal.reason;
    const dl = await triggerPlatformDownload(url, file.fileName, signal);
    if (dl.method === "unconfirmed") throw new Error("未收到 Telegram 下载确认");
    if (dl.method === "unsupported") throw new Error("当前客户端不支持系统下载，可选择发送到对话");
    return dl.ok ? `Telegram 已接受下载（${route}）` : "已取消下载";
  }
  const result = await readExport(file, signal);
  if (signal.aborted) throw signal.reason;
  const url = URL.createObjectURL(result.blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = file.fileName;
    a.rel = "noopener";
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); }
    return "已请求下载 · " + transferLabel(result);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
