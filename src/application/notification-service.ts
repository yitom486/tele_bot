import type { AppConfig } from "../config/schema";
import type { ChannelAlert } from "../domain/models";
import { toLegacyNumericId } from "../domain/rules";
import type { ExternalNotificationInput, NotificationUseCases } from "../ports/inbound";
import type { ChannelRegistryPort, SessionRepositoryPort } from "../ports/outbound";

export interface NotificationServiceDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  channels: ChannelRegistryPort;
}

export class NotificationService implements NotificationUseCases {
  constructor(private readonly deps: NotificationServiceDeps) {}

  async emitSessionAlert(alert: ChannelAlert): Promise<void> {
    const { config, repo, channels } = this.deps;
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

    const channel = channels.get(session.channel);
    await channel?.sendSessionAlert(session, alert);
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

    const externalChatId =
      input.externalChatId?.trim() || (typeof input.chatId === "number" ? String(input.chatId) : "");
    if (externalChatId) {
      const explicitChannel = input.channel?.trim();
      const targetChannelId = explicitChannel || "telegram";
      const channel = explicitChannel
        ? this.deps.channels.get(explicitChannel)
        : this.deps.channels.get("telegram") ?? this.deps.channels.getDefault();
      if (!channel) {
        return { ok: false, status: 503, error: `Channel not available: ${targetChannelId}` };
      }
      const externalThreadId =
        input.externalThreadId ??
        (typeof input.threadId === "number" && input.threadId > 0 ? String(input.threadId) : undefined);
      await channel.sendDirectMessage({
        target: {
          channel: channel.channelId,
          chatId: externalChatId,
          threadId: externalThreadId,
          legacyChatId: input.chatId ?? toLegacyNumericId(externalChatId),
          legacyThreadId: input.threadId ?? toLegacyNumericId(externalThreadId),
        },
        title: input.title,
        message: input.message,
      });
      return { ok: true };
    }

    return { ok: false, status: 400, error: "sessionId, externalChatId, or chatId is required" };
  }
}
