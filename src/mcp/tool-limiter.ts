export type ToolPressure = "normal" | "cpu" | "memory";

interface Waiter {
  admit(): void;
  reject(reason: unknown): void;
}

/** Per proxy. A tighter limit only delays new work. Never retry an upstream call. */
export class ToolLimiter {
  private active = 0;
  private closed = false;
  private readonly queue: Waiter[] = [];
  private retry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly maximum: number,
    private readonly pressure: () => ToolPressure = () => "normal",
  ) {}

  async run<T>(signal: AbortSignal | undefined, execute: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("MCP proxy closed");
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      const waiter: Waiter = {
        admit() { cleanup(); resolve(); },
        reject(reason) { cleanup(); reject(reason); },
      };
      const cancel = () => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        waiter.reject(signal?.reason);
        this.pump();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
    try {
      // A cancellation can race the handoff between the reserved slot and this continuation.
      signal?.throwIfAborted();
      if (this.closed) throw new Error("MCP proxy closed");
      return await execute();
    } finally {
      this.active--;
      this.pump();
    }
  }

  private pump(): void {
    if (!this.queue.length) {
      clearTimeout(this.retry);
      this.retry = undefined;
      return;
    }
    const pressure = this.pressure();
    const divisor = pressure === "memory" ? 4 : pressure === "cpu" ? 2 : 1;
    const limit = Math.max(1, Math.floor(this.maximum / divisor));
    while (this.active < limit && this.queue.length) {
      this.active++;
      this.queue.shift()!.admit();
    }
    // Recheck even if all in-flight calls are long-lived.
    if (this.queue.length && limit < this.maximum && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.pump();
      }, 1000);
      this.retry.unref();
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    for (const waiter of this.queue.splice(0)) waiter.reject(new Error("MCP proxy closed"));
  }
}
