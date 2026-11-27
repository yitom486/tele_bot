import type { AppConfig } from "../config/schema";
import type { ChannelAlert } from "../domain/models";
import type { ExternalNotificationInput, NotificationUseCases } from "../ports/inbound";
import type { ChannelPresenterPort, SessionRepositoryPort } from "../ports/outbound";

export interface NotificationServiceDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  channel: ChannelPresenterPort;
}

export class NotificationService implements NotificationUseCases {
  constructor(private readonly deps: NotificationServiceDeps) {}

  async emitSessionAlert(alert: ChannelAlert): Promise<void> {
    const { config, repo, channel } = this.deps;
    if (alert.kind === "disconnected" && !config.notifications.notifyOnDisconnect) return;
    if (alert.kind === "error" && !config.notifications.notifyOnError) return;
    if (alert.kind === "quota_warning" && !config.notifications.notifyOnQuotaWarning) return;

    const session = repo.getSessionById(alert.sessionId);
    if (!session || session.archived) return;

    repo.appendEventLog({
      sessionId: session.id,
      kind: `alert:${alert.kind}`,
      summary: alert.message.slice(0, 400),
    });

    await channel.sendSessionAlert(session, alert);
  }

  async sendExternalNotification(
    input: ExternalNotificationInput,
  ): Promise<{ ok: true } | { ok: false; status: 400 | 503; error: string }> {
    if (!input.message) {
      return { ok: false, status: 400, error: "message is required" };
    }
    if (input.sessionId) {
      await this.emitSessionAlert({
        sessionId: input.sessionId,
        kind: "external",
        title: input.title,
        message: input.message,
      });
      return { ok: true };
    }
    if (typeof input.chatId === "number") {
      await this.deps.channel.sendDirectMessage({
        chatId: input.chatId,
        threadId: input.threadId,
        title: input.title,
        message: input.message,
      });
      return { ok: true };
    }
    return { ok: false, status: 400, error: "sessionId or chatId is required" };
  }
}
