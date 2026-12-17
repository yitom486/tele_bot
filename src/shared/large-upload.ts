import type { TurnAttachmentDto } from "./contracts";

export const UPLOAD_PART_BYTES = 1024 * 1024;
export const LARGE_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
export const SIMPLE_UPLOAD_LIMIT = 25 * 1024 * 1024;

export type UploadAction = { digest: string; size: number } & (
  | { op: "begin" | "finish"; name: string }
  | { op: "part"; offset: number; hash: string; bytes: Uint8Array }
  | { op: "cancel" }
);
export type UploadReceipt = { offset: number; attachment?: TurnAttachmentDto };
