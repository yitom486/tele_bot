import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { LARGE_UPLOAD_LIMIT, UPLOAD_PART_BYTES, type UploadReceipt } from "@shared/large-upload";

type Request = (path: string, init: RequestInit) => Promise<UploadReceipt>;
export type UploadProgress = (percent: number, stage?: "hash" | "upload" | "verify") => void;

async function digestFile(file: File, signal: AbortSignal, progress?: UploadProgress) {
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += UPLOAD_PART_BYTES) {
    signal.throwIfAborted();
    const bytes = await file.slice(start, start + UPLOAD_PART_BYTES).arrayBuffer();
    hash.update(new Uint8Array(bytes));
    progress?.(Math.floor(100 * (start + bytes.byteLength) / file.size), "hash");
  }
  return bytesToHex(hash.digest());
}

// Only replay operations that have a stable digest, offset and idempotent receipt.
async function post(request: Request, path: string, body: string | ArrayBuffer, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 60_000);
    try {
      const receipt = await request(path, {
        method: "POST", body, signal: controller.signal,
        headers: { "content-type": typeof body === "string" ? "application/json" : "application/octet-stream" },
      });
      signal.throwIfAborted();
      return receipt;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && "status" in error && ![408, 502, 503, 504].includes(Number(error.status))) throw error;
      if (attempt >= 2) throw new Error("传输中断，请在本会话重新选择原文件续传");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
  }
}

export async function uploadLargeFile(
  request: Request, sessionId: string, file: File, progress?: UploadProgress,
  signal: AbortSignal = new AbortController().signal,
) {
  if (file.size > LARGE_UPLOAD_LIMIT || file.size === 0) throw new Error("单文件限 2 GiB，不能上传空文件");
  const digest = await digestFile(file, signal, progress);
  signal.throwIfAborted();
  const base = "/api/sessions/" + encodeURIComponent(sessionId) + "/uploads/" + digest + "/" + file.size + "/";
  const meta = JSON.stringify({ name: file.name });
  const cancel = () => {
    // An explicit removal discards the partial file. Disconnection alone keeps it for resume.
    void request(base + "cancel", { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let receipt = await post(request, base + "begin", meta, signal);
    let offset = receipt.offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size ||
        (offset !== file.size && offset % UPLOAD_PART_BYTES)) throw new Error("无效的续传位置");
    while (offset < file.size) {
      progress?.(Math.floor(100 * offset / file.size), "upload");
      const body = await file.slice(offset, offset + UPLOAD_PART_BYTES).arrayBuffer();
      const hash = bytesToHex(sha256(new Uint8Array(body)));
      receipt = await post(request, base + "part?offset=" + offset + "&hash=" + hash, body, signal);
      if (receipt.offset !== offset + body.byteLength) throw new Error("分片回执位置不符，请重新选择原文件");
      offset = receipt.offset;
    }
    progress?.(99, "verify");
    if (!receipt.attachment) receipt = await post(request, base + "finish", meta, signal);
    const attachment = receipt.attachment;
    if (receipt.offset !== file.size || !attachment || attachment.size !== file.size ||
        attachment.kind !== "file" || !/^att_[a-f0-9]{16}$/.test(attachment.id)) {
      throw new Error("大文件未获得有效的保存回执");
    }
    progress?.(100);
    return { ok: true, attachment };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
