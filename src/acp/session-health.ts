import type { AppConfig } from "../config/schema";
import { hostMemoryPressure } from "./session-memory";
import type { SessionRepositoryPort } from "../ports/outbound";

import type { ManagedSession, SessionLifecycleListener } from "./managed-session";
import type { SessionConnection } from "./session-connection";

export class SessionHealth {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener,
    private readonly managed: ReadonlyMap<string, ManagedSession>,
    private readonly connection: SessionConnection,
    private readonly isDisposed: () => boolean,
  ) {}

  private checkingHealth = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  startHealthLoop(): void {
    if (this.healthTimer || this.isDisposed()) return;
    this.healthTimer = setInterval(() => {
      void this.runHealthCheckTick().catch((err: unknown) => {
        console.warn("[acp] Health check failed", err instanceof Error ? err.name : "unknown");
      });
    }, this.config.session.healthCheckIntervalMs);
  }

  stopHealthLoop(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }
  async runHealthCheckTick(sample?: { now: number; pressure: boolean }): Promise<void> {
    if (this.isDisposed() || this.checkingHealth) return;
    this.checkingHealth = true;
    try {
      const now = sample?.now ?? Date.now();
      const { idleTimeoutMs, pressureIdleTimeoutMs } = this.config.session;
      const pressure =
        pressureIdleTimeoutMs > 0 &&
        pressureIdleTimeoutMs < idleTimeoutMs &&
        (sample?.pressure ?? hostMemoryPressure());
      const entries = [...this.managed.values()];
      if (pressure) entries.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
      let reclaimed = false;
      for (const entry of entries) {
        if (this.isDisposed()) return;
        const sessionId = entry.record.id;
        if (this.managed.get(sessionId) !== entry || entry.connectLock || !entry.client) continue;
        if (
          entry.activeTurnSink ||
          entry.compaction ||
          entry.pendingPermissions.size ||
          entry.pendingElicitations.size ||
          entry.quotaRefreshInFlight ||
          entry.authRequests
        )
          continue;
        if (!entry.client.isConnected) {
          if (entry.client.currentStatus === "connecting") continue;
          await this.connection.releaseConnection(entry, "closed");
          if (this.config.notifications.notifyOnDisconnect) {
            void this.listener.onAsyncAlert?.({
              sessionId,
              kind: "disconnected",
              message: "ACP 后台连接已断开，发送下一条消息或点击重连即可自动恢复上下文。",
            });
          }
          continue;
        }

        const idleMs = now - entry.lastActivityAt;
        const expired = idleMs >= idleTimeoutMs;
        const eligible =
          pressure &&
          !reclaimed &&
          idleMs >= pressureIdleTimeoutMs &&
          entry.record.acpSessionId &&
          (entry.capabilities?.supportsResume || entry.capabilities?.supportsLoad);
        if (!expired && !eligible) continue;
        if (this.repo.peekPendingPrompt(sessionId)) continue;
        // No await between the last busy check and detaching this connection.
        await this.connection.releaseConnection(entry, "idle timeout", { keepProcessWarm: false });
        reclaimed = true;
        if (!expired) {
          this.repo.appendEventLog({
            sessionId,
            kind: "memory_pressure_idle",
            summary: "Released idle ACP connection under memory pressure",
          });
        }
        void this.listener.onConfigOrMetaChanged?.(sessionId);
      }
    } finally {
      this.checkingHealth = false;
    }
  }
}
