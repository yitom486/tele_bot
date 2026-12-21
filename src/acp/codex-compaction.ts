import type { AcpNativeNotification, AppError } from "@yitom/acp-client";

// thread/compact/start only acknowledges dispatch. Subscribe before dispatch so
// a fast item notification cannot race the RPC response.
export class CodexCompaction {
  private readonly completion = Promise.withResolvers<AppError | null>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private turnId?: string;
  private completed = false;

  constructor(private readonly sessionId: string, timeoutMs: number) {
    this.timer = setTimeout(() => {
      this.fail("尚未收到 Codex 压缩完成的确认，请稍后检查上下文用量，避免重复提交。");
    }, timeoutMs);
  }

  get result() { return this.completion.promise; }

  private fail(message: string) {
    this.completion.resolve({ code: "INVALID_STATE", message });
  }

  close() {
    clearTimeout(this.timer);
    this.completion.resolve({ code: "ACP_NOT_CONNECTED", message: "连接已断开，无法确认上下文压缩结果。" });
  }

  notify({ sessionId, method, params }: AcpNativeNotification) {
    if (sessionId !== this.sessionId) return;
    const turn = params.turn as { id?: string; status?: string } | undefined;
    const item = params.item as { type?: string; status?: string; error?: unknown } | undefined;
    const id = typeof params.turnId === "string" ? params.turnId : turn?.id;
    if (this.turnId && id && this.turnId !== id) return;
    if (method === "turn/started") {
      this.turnId = id;
    } else if (method === "thread/compacted") {
      this.completion.resolve(null);
    } else if (item?.type === "contextCompaction" && (method === "item/started" || method === "item/completed")) {
      this.turnId ??= id;
      if (item.error || item.status === "failed") {
        this.fail("Codex 压缩上下文失败，原会话已保留。");
      } else if (method === "item/completed") {
        this.completed = true;
        if (!this.turnId) this.completion.resolve(null);
      }
    } else if (method === "turn/completed" && this.turnId && id === this.turnId) {
      if (turn?.status === "completed" && this.completed) this.completion.resolve(null);
      else this.fail("Codex 未完成上下文压缩，原会话已保留。");
    }
  }
}
