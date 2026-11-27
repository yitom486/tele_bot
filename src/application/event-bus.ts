import type { StreamLiveDeltaPayload } from "../telegram/stream-session";

export type AppEvent =
  | { type: "session.updated"; sessionId?: string }
  | { type: "session.quota_updated"; sessionId: string }
  | { type: "turn.delta"; payload: StreamLiveDeltaPayload }
  | { type: "turn.finished"; turnId: string; sessionId: string };

export type AppEventListener = (event: AppEvent) => void;

/**
 * Typed in-process pub/sub bus decoupling application services from transport adapters
 * (WebSocket real-time hub, Telegram panels, metrics/logging).
 */
export class AppEventBus {
  private readonly listeners = new Set<AppEventListener>();

  on(listener: AppEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: AppEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("[tele_bot] AppEventBus listener error:", err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
