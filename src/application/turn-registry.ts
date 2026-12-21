import type { AgentRuntimePort } from "../ports/outbound";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";

export class TurnRegistry {
  constructor(
    private readonly runtime: AgentRuntimePort,
    private readonly startNextQueuedPrompt: (sessionId: string) => void,
  ) {}

  private readonly runningSessions = new Map<
    string,
    { requestId?: string; paused: boolean; cancelled: boolean }
  >();
  private readonly activeCoordinators = new Map<string, TurnStreamCoordinator>();
  private draining = false;
  private readonly drainWaiters = new Set<() => void>();

  isSessionTurnRunning(sessionId: string): boolean {
    return this.runningSessions.has(sessionId);
  }

  getActiveTurnCount(): number {
    return this.runningSessions.size;
  }

  isDraining(): boolean {
    return this.draining;
  }

  beginDrain(): void {
    this.draining = true;

    if (this.runningSessions.size === 0) {
      for (const resolve of this.drainWaiters) resolve();
      this.drainWaiters.clear();
    }
  }

  waitForDrain(timeoutMs = 120_000): Promise<boolean> {
    if (this.runningSessions.size === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (drained: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters.delete(onEmpty);
        resolve(drained);
      };
      const onEmpty = () => done(true);
      this.drainWaiters.add(onEmpty);
      const timer = setTimeout(() => done(false), Math.max(10, timeoutMs));
      timer.unref?.();
    });
  }

  acquire(sessionId: string, requestId?: string) {
    if (this.runningSessions.has(sessionId)) throw new Error("Session already running");
    const slot = { requestId, paused: false, cancelled: false };
    this.runningSessions.set(sessionId, slot);
    return slot;
  }

  slot(sessionId: string) {
    return this.runningSessions.get(sessionId);
  }

  attach(sessionId: string, coordinator: TurnStreamCoordinator): void {
    this.activeCoordinators.set(sessionId, coordinator);
  }

  detach(sessionId: string): void {
    this.activeCoordinators.delete(sessionId);
  }

  flush(): void {
    for (const coordinator of this.activeCoordinators.values()) coordinator.disposeWithoutFinish();
    this.activeCoordinators.clear();
    this.runningSessions.clear();
    for (const resolve of this.drainWaiters) resolve();
    this.drainWaiters.clear();
  }

  release(sessionId: string): void {
    const slot = this.runningSessions.get(sessionId);
    this.runningSessions.delete(sessionId);
    if (slot && !slot.paused) this.startNextQueuedPrompt(sessionId);

    if (this.runningSessions.size === 0 && this.drainWaiters.size > 0) {
      for (const resolve of this.drainWaiters) resolve();
      this.drainWaiters.clear();
    }
  }

  pause(sessionId: string): void {
    const slot = this.runningSessions.get(sessionId);
    if (slot) slot.paused = true;
  }

  async cancel(sessionId: string, opts?: { isSteer?: boolean }): Promise<void> {
    const slot = this.runningSessions.get(sessionId);
    if (slot) {
      slot.paused = !opts?.isSteer;
      slot.cancelled = true;
    }
    this.activeCoordinators.get(sessionId)?.markCancelledByUser();
    await this.runtime.cancelTurn(sessionId);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    await this.cancel(sessionId, { isSteer: false });
  }
}
