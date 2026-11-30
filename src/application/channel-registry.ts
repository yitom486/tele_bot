import type { ChannelId } from "../domain/models";
import type { ChannelPresenterPort, ChannelRegistryPort } from "../ports/outbound";

/**
 * In-memory registry mapping channel identifiers ("telegram", "wecom", "web", etc.)
 * to their active ChannelPresenterPort adapter.
 */
export class ChannelRegistry implements ChannelRegistryPort {
  private readonly channels = new Map<ChannelId, ChannelPresenterPort>();
  private defaultChannelId: ChannelId | null = null;

  constructor(initialPresenters: ChannelPresenterPort[] = [], defaultChannelId?: ChannelId) {
    for (const p of initialPresenters) {
      this.register(p);
    }
    if (defaultChannelId) {
      this.defaultChannelId = defaultChannelId;
    }
  }

  register(presenter: ChannelPresenterPort): void {
    this.channels.set(presenter.channelId, presenter);
    if (!this.defaultChannelId || (this.defaultChannelId === "web" && presenter.channelId !== "web")) {
      this.defaultChannelId = presenter.channelId;
    }
  }

  get(channelId: ChannelId): ChannelPresenterPort | undefined {
    return this.channels.get(channelId);
  }

  list(): ChannelPresenterPort[] {
    return [...this.channels.values()];
  }

  getDefault(): ChannelPresenterPort | undefined {
    if (this.defaultChannelId && this.channels.has(this.defaultChannelId)) {
      return this.channels.get(this.defaultChannelId);
    }
    return this.channels.values().next().value;
  }
}
