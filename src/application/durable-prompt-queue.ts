import type {
  EnqueuePendingPromptInput,
  PendingPromptRecord,
  PrincipalId,
  PromptFailure,
  PromptImageInput,
} from "../domain/models";
import { isSessionOwnedByUser } from "../domain/rules";
import type { ExecuteTurnParams, SubmitPromptResult } from "../ports/inbound";
import type { EventBusPort, SessionRepositoryPort } from "../ports/outbound";
import type { QueuedPromptDto, TurnAttachmentDto } from "../shared/contracts";

function parseJsonArraySafe<T>(raw?: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function toQueuedPromptDto(record: PendingPromptRecord): QueuedPromptDto {
  const attachments = parseJsonArraySafe<TurnAttachmentDto>(record.attachmentsJson);
  const attachmentIds = parseJsonArraySafe<string>(record.attachmentIdsJson);
  const images = parseJsonArraySafe<PromptImageInput>(record.imagesJson);
  const status = record.state === "retry_wait" ? "retry_wait"
    : record.state === "failed" ? (record.lastError === "auth" ? "auth" : "failed") : undefined;
  return {
    id: record.id,
    status,
    sessionId: record.sessionId,
    requestId: record.requestId,
    mode: record.mode,
    priority: record.priority,
    promptText: record.promptText,
    displayPrompt: record.displayPrompt,
    attachmentCount: Math.max(attachments.length, attachmentIds.length, images.length),
    createdAt: record.createdAt,
  };
}

function pendingRecordToExecuteParams(record: PendingPromptRecord): ExecuteTurnParams {
  const attachments = parseJsonArraySafe<TurnAttachmentDto>(record.attachmentsJson);
  const attachmentIds = parseJsonArraySafe<string>(record.attachmentIdsJson);
  const images = parseJsonArraySafe<PromptImageInput>(record.imagesJson);
  return {
    channel: record.channel,
    externalChatId: record.externalChatId || undefined,
    inboundExternalThreadId: record.inboundExternalThreadId || undefined,
    chatId: record.chatId ?? undefined,
    inboundThreadId: record.inboundThreadId ?? undefined,
    sessionId: record.sessionId,
    promptText: record.promptText,
    displayPrompt: record.displayPrompt,
    attachments: attachments.length > 0 ? attachments : undefined,
    attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
    images: images.length > 0 ? images : undefined,
    replyToMessageId: record.replyToMessageId ?? undefined,
    requestId: record.requestId ?? undefined,
  };
}

type QueuedResult = Extract<SubmitPromptResult, { status: "queued" }>;

export interface PromptClaim {
  turnId: string;
  sessionId: string;
  attempt: number;
  queuedAt: number;
}

export class DurablePromptQueue {
  private recovered = false;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly repo: SessionRepositoryPort,
    private readonly eventBus: EventBusPort,
    private readonly wake: (sessionId: string) => void,
  ) {}

  private emitQueueUpdated(sessionId: string): QueuedPromptDto[] {
    const items = this.listQueuedPrompts(sessionId);
    this.eventBus.emit({ type: "queue.updated", sessionId, items });
    return items;
  }

  listQueuedPrompts(sessionId: string): QueuedPromptDto[] {
    return this.repo.listPendingPrompts(sessionId).map(toQueuedPromptDto);
  }

  listAllQueuedPromptsForUser(userId: PrincipalId | number): QueuedPromptDto[] {
    const all = this.repo.listAllPendingPrompts();
    const out: QueuedPromptDto[] = [];
    for (const rec of all) {
      const session = this.repo.getSessionById(rec.sessionId);
      if (!session || session.archived) continue;
      if (!isSessionOwnedByUser(session, userId)) continue;
      out.push(toQueuedPromptDto(rec));
    }
    return out;
  }

  cancelQueuedPrompt(sessionId: string, queueId: string): boolean {
    const deleted = this.repo.deletePendingPrompt(sessionId, queueId);
    if (deleted) {
      if (this.timers.has(sessionId)) {
        this.cancelTimer(sessionId);
        this.wake(sessionId);
      }
      this.emitQueueUpdated(sessionId);
    }
    return deleted;
  }

  clearQueuedPrompts(sessionId: string): number {
    this.cancelTimer(sessionId);
    const count = this.repo.clearPendingPrompts(sessionId);
    if (count > 0) {
      this.emitQueueUpdated(sessionId);
    }
    return count;
  }

  promote(sessionId: string, queueId: string): QueuedPromptDto | null {
    const record = this.repo.promotePendingPrompt(sessionId, queueId);
    if (!record) return null;
    this.emitQueueUpdated(sessionId);
    return toQueuedPromptDto(record);
  }

  findByRequestId(sessionId: string, requestId: string): QueuedResult | undefined {
    const record = this.repo.getPendingPromptByRequestId(sessionId, requestId);
    if (!record) return;
    return this.result(record, true, this.listQueuedPrompts(sessionId));
  }

  enqueue(input: EnqueuePendingPromptInput): QueuedResult {
    const { record, deduplicated } = this.repo.enqueuePendingPrompt(input);
    return this.result(record, deduplicated, this.emitQueueUpdated(input.sessionId));
  }

  private result(record: PendingPromptRecord, deduplicated: boolean, items: QueuedPromptDto[]): QueuedResult {
    const index = items.findIndex((item) => item.id === record.id);
    return {
      status: "queued",
      item: items[index] ?? toQueuedPromptDto(record),
      position: Math.max(1, index + 1),
      deduplicated,
    };
  }

  recoverSessions(): string[] {
    if (!this.recovered) {
      this.repo.recoverPendingClaims();
      this.recovered = true;
    }
    const sessions = new Set(this.repo.listAllPendingPrompts().map((item) => item.sessionId));
    const active: string[] = [];
    for (const sessionId of sessions) {
      const session = this.repo.getSessionById(sessionId);
      if (session && !session.archived) active.push(sessionId);
      else this.repo.clearPendingPrompts(sessionId);
    }
    return active;
  }

  private cancelTimer(sessionId: string): void {
    clearTimeout(this.timers.get(sessionId));
    this.timers.delete(sessionId);
  }

  pause(sessionId: string): void {
    this.cancelTimer(sessionId);
    if (this.repo.pausePendingRetries(sessionId)) this.emitQueueUpdated(sessionId);
  }

  stopTimers(): void {
    for (const sessionId of this.timers.keys()) this.cancelTimer(sessionId);
  }

  fail(claim: PromptClaim, error: PromptFailure): void {
    const delay = error === "open" ? [2000, 5000, 15000][claim.attempt - 1] : undefined;
    this.repo.failPendingClaim(claim.turnId, error, delay ? Date.now() + delay : null);
    this.emitQueueUpdated(claim.sessionId);
  }

  startNext(sessionId: string, execute: (params: ExecuteTurnParams, claim: PromptClaim) => Promise<void>): void {
    this.cancelTimer(sessionId);
    const next = this.repo.peekPendingPrompt(sessionId);
    if (!next || next.state === "failed" || next.state === "claimed") return;
    const delay = (next.nextAttemptAt ?? 0) - Date.now();
    if (delay > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(sessionId);
        this.wake(sessionId);
      }, delay);
      timer.unref?.();
      this.timers.set(sessionId, timer);
      return;
    }

    const session = this.repo.getSessionById(sessionId);
    if (!session || session.archived) return;
    const turnId = crypto.randomUUID();
    if (!this.repo.claimPendingPrompt(sessionId, next.id, turnId)) return;
    // execute emits the first delta synchronously before the item disappears.
    void execute(pendingRecordToExecuteParams(next), {
      sessionId, turnId, attempt: next.attemptCount + 1, queuedAt: next.createdAt,
    }).catch((err) => console.error("[tele_bot] Queued turn error:", err));
    this.emitQueueUpdated(sessionId);
  }
}
