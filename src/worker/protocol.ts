import type { AcpPermissionSecurityWarning } from "@yitom/acp-client";
import type {
  DomainResult,
  NormalizedAgentEvent,
  PermissionDecisionOutcome,
  PromptAudioInput,
  PromptImageInput,
  SessionRuntimeSnapshot,
} from "../domain/models";
import type {
  RecoverableTurnChannelMeta,
  RecoverableWorkerTurn,
} from "../ports/outbound";
import type { TurnAttachmentDto } from "../shared/contracts";

export const WORKER_PROTOCOL_VERSION = 1;

export type WorkerTurnEventFrame =
  | {
      seq: number;
      kind: "agent_event";
      data: NormalizedAgentEvent;
    }
  | {
      seq: number;
      kind: "auto_approved";
      data: { id?: string; title?: string; kind?: string; optionId: string };
    };

export interface WorkerPendingPermissionDto {
  requestId: string;
  sessionId: string;
  toolCall?: { id?: string; title?: string; kind?: string };
  params: Record<string, unknown>;
  requestKind?: "permission" | "question" | "elicitation";
  nonAutoApprovable?: boolean;
  securityWarning?: AcpPermissionSecurityWarning;
}

export interface WorkerFileDeliveryRequestDto {
  requestId: string;
  sessionId: string;
  relPath: string;
  fileName: string;
  mimeType: string;
  size: number;
  caption?: string;
}

export type WorkerFileDeliveryResult =
  | { ok: true }
  | { ok: false; error: string };

export interface WorkerHelloResponse {
  protocolVersion: number;
  pid: number;
  startedAt: number;
  snapshots: SessionRuntimeSnapshot[];
  activeTurns: RecoverableWorkerTurn[];
  pendingPermissions: WorkerPendingPermissionDto[];
}

export interface WorkerStartTurnParams {
  traceparent?: string;
  sessionId: string;
  turnId: string;
  prompt: string;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  images?: PromptImageInput[];
  audios?: PromptAudioInput[];
  audioFallbackText?: string;
  startedAt: number;
  channelMeta?: RecoverableTurnChannelMeta;
}

export interface WorkerRpcRequest {
  type: "req";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface WorkerRpcResponse {
  type: "res";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type WorkerPushEvent =
  | {
      type: "evt";
      event: "turn_event";
      payload: {
        turnId: string;
        sessionId: string;
        frame: WorkerTurnEventFrame;
      };
    }
  | {
      type: "evt";
      event: "turn_finished";
      payload: {
        turnId: string;
        sessionId: string;
        seq: number;
        result: DomainResult<unknown>;
      };
    }
  | {
      type: "evt";
      event: "snapshot_updated";
      payload: {
        sessionId: string;
        snapshot: SessionRuntimeSnapshot;
      };
    }
  | {
      type: "evt";
      event: "config_or_meta_changed";
      payload: {
        sessionId: string;
        snapshot: SessionRuntimeSnapshot | null;
      };
    }
  | {
      type: "evt";
      event: "async_alert";
      payload: {
        sessionId: string;
        kind: "disconnected" | "error" | "quota_warning" | "auth_required" | "session_restore_fallback";
        message: string;
      };
    }
  | {
      type: "evt";
      event: "permission_prompt";
      payload: WorkerPendingPermissionDto;
    }
  | {
      type: "evt";
      event: "permission_cancelled";
      payload: {
        requestId: string;
        sessionId: string;
      };
    }
  | {
      type: "evt";
      event: "file_delivery_requested";
      payload: WorkerFileDeliveryRequestDto;
    };

export type WorkerWireMessage = WorkerRpcRequest | WorkerRpcResponse | WorkerPushEvent;

export interface WorkerRespondPermissionParams {
  requestId: string;
  outcome: PermissionDecisionOutcome;
}

export function encodeWireMessage(msg: WorkerWireMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

export interface WritableBunSocket {
  write(data: Uint8Array | Buffer | string, byteOffset?: number, byteLength?: number): number;
}

/**
 * Backpressure-aware write buffer for Bun low-level sockets (`Bun.listen` / `Bun.connect`).
 * Bun's `socket.write()` is non-blocking and returns the exact byte count accepted by the kernel
 * socket buffer (~212 KB on Linux AF_UNIX); any unwritten remainder MUST be queued and flushed on
 * `drain(socket)`, otherwise large frames (e.g. >150 KB base64 images) are silently truncated.
 */
export class SocketWriteQueue {
  private chunks: Uint8Array[] = [];
  private offset = 0;

  enqueue(socket: WritableBunSocket, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (bytes.byteLength === 0) return;

    if (this.chunks.length === 0) {
      const written = socket.write(bytes);
      if (written >= bytes.byteLength) return;
      this.chunks.push(written > 0 ? bytes.subarray(written) : bytes);
      this.offset = 0;
      return;
    }

    this.chunks.push(bytes);
  }

  drain(socket: WritableBunSocket): void {
    while (this.chunks.length > 0) {
      const head = this.chunks[0];
      const slice = this.offset > 0 ? head.subarray(this.offset) : head;
      const written = socket.write(slice);
      if (written <= 0) {
        return;
      }
      if (written < slice.byteLength) {
        this.offset += written;
        return;
      }
      this.chunks.shift();
      this.offset = 0;
    }
  }

  clear(): void {
    this.chunks = [];
    this.offset = 0;
  }

  get pendingBytes(): number {
    let total = -this.offset;
    for (const c of this.chunks) total += c.byteLength;
    return Math.max(0, total);
  }
}

/**
 * Incremental UTF-8 newline-delimited JSON decoder safe across arbitrary TCP/Unix chunk boundaries.
 */
export class NdjsonDecoder {
  private readonly textDecoder = new TextDecoder();
  private remainder = "";

  push(chunk: Buffer | Uint8Array | string): WorkerWireMessage[] {
    const text =
      typeof chunk === "string" ? chunk : this.textDecoder.decode(chunk, { stream: true });
    this.remainder += text;
    const messages: WorkerWireMessage[] = [];
    let nlIdx = this.remainder.indexOf("\n");
    while (nlIdx !== -1) {
      const line = this.remainder.slice(0, nlIdx).trim();
      this.remainder = this.remainder.slice(nlIdx + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as WorkerWireMessage;
          if (parsed && typeof parsed === "object" && "type" in parsed) {
            messages.push(parsed);
          }
        } catch {
          // Ignore malformed frame rather than crashing socket loop
        }
      }
      nlIdx = this.remainder.indexOf("\n");
    }
    return messages;
  }

  reset(): void {
    this.remainder = "";
  }
}
