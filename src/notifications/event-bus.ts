import { timingSafeEqualText } from "../config/secret-compare";
import type { AppConfig } from "../config/schema";
import type { ChannelAlert } from "../domain/models";
import type { ExternalNotificationInput, NotificationUseCases } from "../ports/inbound";

export type NotificationAlert = ChannelAlert;

/**
 * Standalone webhook listener + alert dispatcher delegating channel-agnostic delivery
 * through NotificationUseCases.
 */
export class NotificationBus {
  private webhookServer: ReturnType<typeof Bun.serve> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly notificationService: NotificationUseCases,
  ) {}

  async emitAlert(alert: NotificationAlert): Promise<void> {
    await this.notificationService.emitSessionAlert(alert);
  }

  startWebhook(): void {
    const wh = this.config.notifications.webhook;
    if (!wh.enabled || this.webhookServer) return;

    this.webhookServer = Bun.serve({
      hostname: wh.host,
      port: wh.port,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") {
          return Response.json({ ok: true, service: "tele_bot" });
        }
        if (req.method === "POST" && url.pathname === "/notify") {
          const secret = wh.secret?.trim() ?? "";
          const provided = req.headers.get("x-webhook-secret") ?? "";
          if (!secret || !timingSafeEqualText(provided, secret)) {
            return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
          }
          try {
            const body = (await req.json()) as ExternalNotificationInput;
            const res = await this.notificationService.sendExternalNotification(body);
            if (!res.ok) {
              return Response.json({ ok: false, error: res.error }, { status: res.status });
            }
            return Response.json({ ok: true });
          } catch (err) {
            return Response.json(
              { ok: false, error: err instanceof Error ? err.message : "invalid payload" },
              { status: 400 },
            );
          }
        }
        return Response.json({ ok: false, error: "not found" }, { status: 404 });
      },
    });
  }

  stopWebhook(): void {
    if (this.webhookServer) {
      this.webhookServer.stop(true);
      this.webhookServer = null;
    }
  }
}
