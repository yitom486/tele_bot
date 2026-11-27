import type { AppEvent, AppEventListener, EventBusPort } from "../ports/outbound";

export type { AppEvent, AppEventListener };

/**
 * Typed in-process pub/sub bus implementing `EventBusPort` to decouple use-cases from delivery adapters.
 */
export class AppEventBus implements EventBusPort {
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
