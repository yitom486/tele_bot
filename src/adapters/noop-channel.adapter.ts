import type { ChannelAlert, ChannelCapabilities, SessionRecord } from "../domain/models";
import type {
  ChannelPresenterPort,
  CreateTurnDeliveryParams,
  TurnChannelDeliveryPort,
} from "../ports/outbound";

/**
 * Headless/web-only channel presenter used when a session is created outside an external IM bot.
 */
export class NoopChannelAdapter implements ChannelPresenterPort {
  readonly channelId = "web" as const;
  readonly capabilities: ChannelCapabilities = {
    supportsTopics: false,
    supportsControlPanel: false,
    supportsStreamingDrafts: false,
    supportsDocuments: false,
    supportsInteractivePermissions: false,
  };

  async sendNotice(): Promise<void> {}

  createTurnDelivery(_params: CreateTurnDeliveryParams): TurnChannelDeliveryPort {
    return {};
  }

  async sendSessionAlert(_session: SessionRecord, _alert: ChannelAlert): Promise<void> {}

  async sendDirectMessage(): Promise<void> {}
}
