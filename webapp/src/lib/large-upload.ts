import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { LARGE_UPLOAD_LIMIT, UPLOAD_PART_BYTES, type UploadReceipt } from "@shared/large-upload";

type Request = (path: string, init: RequestInit) => Promise<UploadReceipt>;
export type UploadProgress = (percent: number, stage?: "hash" | "upload" | "verify" | "recover", detail?: string) => void;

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

// Only ambiguous network failures enter recovery. Never replay a business rejection.
class Interrupted extends Error {}

async function post(request: Request, path: string, body: string | ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("上传超时", "TimeoutError")), 60_000);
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
    throw new Interrupted();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function waitForNetwork(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      if (typeof window !== "undefined") window.removeEventListener("online", wake);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
    if (typeof window !== "undefined") window.addEventListener("online", wake);
  });
}

function estimate(speed: number, remaining: number) {
  const rate = speed >= 1048576 ? (speed / 1048576).toFixed(1) + " MiB/s" : Math.ceil(speed / 1024) + " KiB/s";
  const seconds = Math.ceil(remaining / speed);
  return rate + " · 约 " + (seconds < 60 ? seconds + " 秒" : Math.ceil(seconds / 60) + " 分钟");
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
    let offset = 0;
    let failures = 0;
    let speed = 0;
    for (;;) {
      try {
        // Reconcile after every uncertain response, including a lost finish receipt.
        const start = await post(request, base + "begin", meta, signal);
        if (!Number.isSafeInteger(start.offset) || start.offset < 0 || start.offset > file.size ||
            (start.offset !== file.size && start.offset % UPLOAD_PART_BYTES)) throw new Error("无效的续传位置");
        if (start.offset > offset) failures = 0;
        offset = start.offset;
        while (offset < file.size) {
          const percent = Math.floor(100 * offset / file.size);
          progress?.(percent, "upload", speed ? estimate(speed, file.size - offset) : undefined);
          const body = await file.slice(offset, offset + UPLOAD_PART_BYTES).arrayBuffer();
          const hash = bytesToHex(sha256(new Uint8Array(body)));
          const before = performance.now();
          const part = await post(request, base + "part?offset=" + offset + "&hash=" + hash, body, signal);
          if (part.offset !== offset + body.byteLength) throw new Error("分片回执位置不符，请重新选择原文件");
          const sample = body.byteLength * 1000 / Math.max(1, performance.now() - before);
          speed = speed ? 0.7 * speed + 0.3 * sample : sample;
          offset = part.offset;
          failures = 0;
        }
        progress?.(99, "verify");
        const receipt = start.attachment ? start : await post(request, base + "finish", meta, signal);
        const attachment = receipt.attachment;
        if (receipt.offset !== file.size || !attachment || attachment.size !== file.size ||
            attachment.kind !== "file" || !/^att_[a-f0-9]{16}$/.test(attachment.id)) {
          throw new Error("大文件未获得有效的保存回执");
        }
        progress?.(100);
        return { ok: true, attachment };
      } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
        if (failures >= 12) throw new Error("传输中断，请在本会话重新选择原文件续传");
        const delay = Math.min(15, 2 ** failures++);
        speed = 0;
        progress?.(Math.floor(100 * offset / file.size), "recover", delay + " 秒后自动续传");
        await waitForNetwork(delay * 1000, signal);
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
