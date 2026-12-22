import {
  SessionAccessDeniedError,
  type PrincipalId,
  type SessionRuntimeSnapshot,
  type TurnRecord,
} from "../domain/models";
import { clampTurnPagination, isSessionOwnedByUser } from "../domain/rules";
import type { ExecuteTurnParams, SubmitPromptResult, TurnUseCases } from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelRegistryPort,
  EventBusPort,
  RecoverableWorkerTurn,
  SessionRepositoryPort,
  SpeechToTextPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type { QueuedPromptDto } from "../shared/contracts";
import { DurablePromptQueue } from "./durable-prompt-queue";
import { TurnExecutor } from "./turn-executor";
import { TurnRegistry } from "./turn-registry";
import { TurnRecovery } from "./turn-recovery";
import { PromptAttachments } from "./prompt-attachments";
import { PromptSubmission } from "./prompt-submission";

export type { ExecuteTurnParams, SubmitPromptResult };

export interface TurnServiceDeps {
  telemetry?: import("../ports/telemetry").TelemetryPort;
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  channels?: ChannelRegistryPort;
  eventBus: EventBusPort;
  workspace?: WorkspaceFsPort;
  speechToText?: SpeechToTextPort;
  maxSavedTurnsPerSession?: number;
  persistWithinMs?: number;
}

/**
 * Channel-agnostic turn execution, streaming coordination, durable follow-up/steer queue,
 * cancellation, and persisted turn queries.
 */
export class TurnService implements TurnUseCases {
  private readonly queue: DurablePromptQueue;
  private readonly registry: TurnRegistry;
  private readonly attachments: PromptAttachments;
  private readonly recovery: TurnRecovery;
  private readonly submission: PromptSubmission;
  private readonly executor: TurnExecutor;

  constructor(private readonly deps: TurnServiceDeps) {
    const wake = (id: string) => this.startNextQueuedPrompt(id);
    this.registry = new TurnRegistry(deps.runtime, wake);
    this.queue = new DurablePromptQueue(deps.repo, deps.eventBus, wake);
    this.attachments = new PromptAttachments(deps);
    this.recovery = new TurnRecovery(deps, this.registry, this.attachments, (ids) =>
      this.recoverOnStartup(ids),
    );
    this.submission = new PromptSubmission(deps, this.registry, this.attachments, this.queue, (params) =>
      this.executeTurn(params),
    );
    this.executor = new TurnExecutor(
      deps,
      this.registry,
      this.attachments,
      this.queue,
      this.recovery,
      (params) => this.submitPrompt(params),
    );
  }

  isSessionTurnRunning(sessionId: string): boolean {
    return this.registry.isSessionTurnRunning(sessionId);
  }

  getActiveTurnCount(): number {
    return this.registry.getActiveTurnCount();
  }

  isDraining(): boolean {
    return this.registry.isDraining();
  }

  beginDrain(): void {
    this.queue.stopTimers();
    this.registry.beginDrain();
  }

  waitForDrain(timeoutMs = 120_000): Promise<boolean> {
    return this.registry.waitForDrain(timeoutMs);
  }

  listQueuedPrompts(sessionId: string): QueuedPromptDto[] {
    return this.queue.listQueuedPrompts(sessionId);
  }

  listAllQueuedPromptsForUser(userId: PrincipalId | number): QueuedPromptDto[] {
    return this.queue.listAllQueuedPromptsForUser(userId);
  }

  cancelQueuedPrompt(sessionId: string, queueId: string): boolean {
    return this.queue.cancelQueuedPrompt(sessionId, queueId);
  }

  clearQueuedPrompts(sessionId: string): number {
    return this.queue.clearQueuedPrompts(sessionId);
  }

  private startNextQueuedPrompt(sessionId: string): void {
    if (this.registry.isDraining() || this.registry.isSessionTurnRunning(sessionId)) return;
    this.queue.startNext(sessionId, (params, claim) => this.executor.executeTurn(params, claim));
  }

  resumeAfterAuth(sessionId: string): void {
    if (this.deps.repo.resumeAuthPrompt(sessionId)) this.startNextQueuedPrompt(sessionId);
  }

  async promoteQueuedPrompt(
    sessionId: string,
    queueId: string,
  ): Promise<{ ok: boolean; item?: QueuedPromptDto }> {
    const item = this.queue.promote(sessionId, queueId);
    if (!item) return { ok: false };
    if (this.registry.isSessionTurnRunning(sessionId)) {
      await this.registry.cancel(sessionId, { isSteer: true });
    } else {
      this.startNextQueuedPrompt(sessionId);
    }
    return { ok: true, item };
  }

  recoverOnStartup(excludeTurnIds?: string[]): {
    interruptedTurns: number;
    pendingSessions: string[];
  } {
    const interruptedTurns = this.deps.repo.markInterruptedTurns(undefined, excludeTurnIds);
    const pendingSessions = this.queue.recoverSessions();
    for (const sessionId of pendingSessions) this.startNextQueuedPrompt(sessionId);
    return { interruptedTurns, pendingSessions };
  }

  flushActiveTurns(): void {
    this.beginDrain();
    this.recovery.flush();
    this.registry.flush();
  }

  async reattachActiveTurns() {
    return this.recovery.reattachActiveTurns();
  }

  recoverFromSnapshot(recoverable: readonly RecoverableWorkerTurn[]): {
    reattachedTurns: number;
    interruptedTurns: number;
    pendingSessions: string[];
  } {
    return this.recovery.recoverFromSnapshot(recoverable);
  }

  async transcribeSessionAudio(params: {
    sessionId: string;
    attachmentId: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    return this.attachments.transcribeSessionAudio(params);
  }

  async submitPrompt(params: ExecuteTurnParams): Promise<SubmitPromptResult> {
    return this.submission.submitPrompt(params);
  }

  executeTurn(params: ExecuteTurnParams): Promise<void> {
    return this.executor.executeTurn(params);
  }

  cancelTurn(sessionId: string): Promise<void> {
    this.queue.pause(sessionId);
    return this.registry.cancelTurn(sessionId);
  }

  listTurns(sessionId: string, limit = 30, offset = 0): TurnRecord[] {
    const { limit: safeLimit, offset: safeOffset } = clampTurnPagination(limit, offset);
    return this.deps.repo.listTurnsBySession(sessionId, safeLimit, safeOffset);
  }

  getTurnDetail(
    turnId: string,
    userId?: PrincipalId | number,
  ): {
    turn: TurnRecord;
    session: SessionRuntimeSnapshot | null;
  } | null {
    const turn = this.deps.repo.getTurnById(turnId);
    if (!turn) return null;
    if (userId !== undefined) {
      const owning = this.deps.repo.getSessionById(turn.sessionId);
      if (!owning || !isSessionOwnedByUser(owning, userId)) {
        throw new SessionAccessDeniedError(turn.sessionId);
      }
    }
    const session = this.deps.runtime.getRuntimeView(turn.sessionId);
    return { turn, session };
  }
}
