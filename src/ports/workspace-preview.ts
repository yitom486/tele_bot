import type { StreamFormat } from "../shared/preview-formats";

/** A checked file descriptor. Its version is private to the gateway. */
export interface WorkspacePreview {
  mime: StreamFormat["mime"];
  size: number;
  version: string;
  read(offset: number, length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}
