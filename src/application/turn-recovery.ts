import { sessionToChannelTarget } from "../domain/rules";
import type { RecoverableWorkerTurn } from "../ports/outbound";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";
import type { TurnServiceDeps } from "./turn-service";
import type { TurnRegistry } from "./turn-registry";
import type { PromptAttachments } from "./prompt-attachments";
import type { StartDetachedTurnParams } from "../ports/outbound";

export class TurnRecovery {
  constructor(
    private readonly deps: TurnServiceDeps,
    private readonly registry: TurnRegistry,
    private readonly attachments: PromptAttachments,
    private readonly recoverOnStartup: (ids: string[]) => {
      interruptedTurns: number;
      pendingSessions: string[];
    },
  ) {}

  private readonly workerUnsubscribers = new Map<string, () => void>();
  private readonly attachedTurnIds = new Set<string>();

  flush(): void {
    for (const unsub of this.workerUnsubscribers.values()) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors on shutdown
      }
    }
    this.workerUnsubscribers.clear();
    this.attachedTurnIds.clear();
  }

  async reattachActiveTurns() {
    const { runtime } = this.deps;
    // A failed read must never be treated as evidence that all tasks have stopped.
    const turns = runtime.listRecoverableTurns ? await runtime.listRecoverableTurns() : [];
    return this.recoverFromSnapshot(turns);
  }

  recoverFromSnapshot(recoverable: readonly RecoverableWorkerTurn[]): {
    reattachedTurns: number;
    interruptedTurns: number;
    pendingSessions: string[];
  } {
    const { runtime, repo } = this.deps;
    const activeTurnIds: string[] = [];
    let reattachedTurns = 0;

    if (runtime.subscribeTurn) {
      for (const turn of recoverable) {
        activeTurnIds.push(turn.turnId);
        if (this.attachedTurnIds.has(turn.turnId)) continue;
        const session = repo.getSessionById(turn.sessionId);
        if (!session || session.archived) {
          void runtime.ackTurn?.(turn.turnId).catch(() => undefined);
          continue;
        }
        reattachedTurns += 1;
        void this.reattachWorkerTurn(turn).catch((err) => {
          console.error("[tele_bot] Failed to re-attach worker turn:", err);
        });
      }
    }

    const { interruptedTurns, pendingSessions } = this.recoverOnStartup(activeTurnIds);
    return { reattachedTurns, interruptedTurns, pendingSessions };
  }

  private async reattachWorkerTurn(turn: RecoverableWorkerTurn): Promise<void> {
    const { runtime, repo, channels, eventBus } = this.deps;
    if (!runtime.subscribeTurn) return;
    if (this.attachedTurnIds.has(turn.turnId) || this.registry.isSessionTurnRunning(turn.sessionId)) return;

    const session = repo.getSessionById(turn.sessionId);
    if (!session || session.archived) {
      await runtime.ackTurn?.(turn.turnId).catch(() => undefined);
      return;
    }

    this.attachedTurnIds.add(turn.turnId);
    this.registry.acquire(turn.sessionId, turn.channelMeta?.requestId);

    let emittedFinished = false;
    let handedOff = false;

    try {
      const view = runtime.getRuntimeView(turn.sessionId);
      if (!view) {
        await runtime.ackTurn?.(turn.turnId).catch(() => undefined);
        return;
      }

      const target = sessionToChannelTarget(view.record);
      const channel = channels?.get(view.record.channel);
      const delivery = channel?.createTurnDelivery({
        view,
        target,
        replyToMessageId: turn.channelMeta?.replyToMessageId,
        userPrompt: turn.userPrompt,
        onCancelRequested: async () => {
          await this.registry.cancelTurn(turn.sessionId);
        },
      });

      const coordinator = new TurnStreamCoordinator({
        requestId: turn.channelMeta?.requestId ?? undefined,
        turnId: turn.turnId,
        startedAt: turn.startedAt,
        view,
        userPrompt: turn.userPrompt,
        attachments: turn.attachments,
        repo,
        maxSavedTurnsPerSession: this.deps.maxSavedTurnsPerSession ?? 100,
        persistWithinMs: this.deps.persistWithinMs,
        saveOutputImage: this.attachments.createSaveOutputImage(view.record.workspaceRoot),
        onLiveDelta: (payload) => eventBus.emit({ type: "turn.delta", payload }),
        onTurnFinished: (savedTurn) => {
          emittedFinished = true;
          eventBus.emit({
            type: "turn.finished",
            turnId: savedTurn?.id ?? turn.turnId,
            sessionId: turn.sessionId,
            turn: savedTurn,
          });
        },
        delivery,
      });

      this.registry.attach(turn.sessionId, coordinator);

      await this.awaitSubscribedWorkerTurn({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        coordinator,
        replayQuietly: true,
        onHandedOff: () => {
          handedOff = true;
        },
      });

      if (!handedOff) {
        this.registry.detach(turn.sessionId);
        await channel?.refreshControlPanel?.(turn.sessionId).catch(() => undefined);
        eventBus.emit({ type: "session.updated", sessionId: turn.sessionId });
      }
    } finally {
      this.attachedTurnIds.delete(turn.turnId);
      if (!handedOff) {
        if (!emittedFinished) {
          emittedFinished = true;
          eventBus.emit({ type: "turn.finished", turnId: turn.turnId, sessionId: turn.sessionId });
          eventBus.emit({ type: "session.updated", sessionId: turn.sessionId });
        }
        this.registry.release(turn.sessionId);
      }
    }
  }

  private async awaitSubscribedWorkerTurn(opts: {
    sessionId: string;
    turnId: string;
    coordinator: TurnStreamCoordinator;
    replayQuietly: boolean;
    onHandedOff?: () => void;
  }): Promise<void> {
    const { runtime } = this.deps;
    if (!runtime.subscribeTurn) return;

    let finished = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    if (opts.replayQuietly) {
      opts.coordinator.setBroadcastSuppressed(true);
    }

    const unsubscribe = await runtime.subscribeTurn(opts.turnId, 0, {
      onEvent: (_seq, ev) => {
        opts.coordinator.onEvent(ev);
      },
      onAutoApproved: (_seq, info) => {
        opts.coordinator.onAutoApproved(info);
      },
      onFinished: (_seq, promptRes) => {
        if (finished) return;
        finished = true;
        opts.coordinator.setBroadcastSuppressed(false);
        this.workerUnsubscribers.delete(opts.turnId);
        void (async () => {
          try {
            if (promptRes.ok) {
              await opts.coordinator.finish({ ok: true });
            } else {
              await opts.coordinator.finish({
                ok: false,
                error: promptRes.error.message,
                isCancelled: promptRes.error.code === "CANCELLED",
              });
            }
            await runtime.ackTurn?.(opts.turnId).catch(() => undefined);
          } finally {
            resolveDone();
          }
        })();
      },
    });

    if (!finished) {
      this.workerUnsubscribers.set(opts.turnId, () => {
        if (finished) return;
        finished = true;
        unsubscribe();
        opts.onHandedOff?.();
        resolveDone();
      });

      if (opts.replayQuietly) {
        opts.coordinator.setBroadcastSuppressed(false);
        opts.coordinator.emitSnapshotNow();
        opts.coordinator.start();
      }
    }

    await donePromise;
  }

  async dispatch(
    params: StartDetachedTurnParams,
    coordinator: TurnStreamCoordinator,
    onHandedOff: () => void,
  ): Promise<void> {
    const { runtime } = this.deps;
    if (!runtime.startDetachedTurn) throw new Error("Worker unavailable");
    this.attachedTurnIds.add(params.turnId);
    try {
      const dispatched = coordinator.startDispatch();
      const started = await runtime.startDetachedTurn(params);
      dispatched?.(started.ok ? "ok" : "error");
      if (!started.ok) {
        const interrupted = started.error.code === "WORKER_UNAVAILABLE";
        if (interrupted) this.registry.pause(params.sessionId);
        await coordinator.finish({
          ok: false,
          error: started.error.message,
          interrupted,
          isCancelled: started.error.code === "CANCELLED",
        });
        return;
      }
      await this.awaitSubscribedWorkerTurn({
        sessionId: params.sessionId,
        turnId: params.turnId,
        coordinator,
        replayQuietly: false,
        onHandedOff,
      });
    } finally {
      this.attachedTurnIds.delete(params.turnId);
    }
  }
}
