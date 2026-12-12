import { InlineKeyboard, InputFile, type Api, type RawApi } from "grammy";
import type { AppConfig } from "../config/schema";
import type {
  ChannelAlert,
  ChannelCapabilities,
  ChannelTarget,
  PermissionPromptPayload,
  SessionRecord,
} from "../domain/models";
import { toLegacyNumericId } from "../domain/rules";
import type { MermaidRenderer } from "../media/mermaid-renderer";
import type {
  ChannelPresenterPort,
  ClientPresencePort,
  CreateTurnDeliveryParams,
  PermissionPromptPresenterHandle,
  TurnChannelDeliveryPort,
} from "../ports/outbound";
import {
  closeSessionTopic,
  createSessionTopic,
  sendRichMessageSafe,
} from "../telegram/bot-api-10";
import type { PermissionUiManager } from "../telegram/permissions-ui";
import { escapeBasicHtml } from "../telegram/rich-renderer";
import type { PanelManager } from "../telegram/status-card";
import { ActiveTurnRegistry, TelegramTurnDelivery } from "../telegram/stream-session";

export interface TelegramChannelAdapterDeps {
  botApi: Api<RawApi>;
  config: AppConfig;
  panelManager: PanelManager;
  permissionUi?: PermissionUiManager;
  turnRegistry: ActiveTurnRegistry;
  mermaidRenderer?: MermaidRenderer | null;
  clientPresence?: ClientPresencePort;
  getBotUsername?: () => string | undefined;
}

/**
 * Driven adapter encapsulating Telegram Bot API messaging, Topic management,
 * streaming drafts, permission cards, and Widget control panels.
 */
export class TelegramChannelAdapter implements ChannelPresenterPort {
  readonly channelId = "telegram" as const;

  constructor(private readonly deps: TelegramChannelAdapterDeps) {}

  get capabilities(): ChannelCapabilities {
    return {
      supportsTopics: this.deps.config.telegram.enableTopicSidebar,
      supportsControlPanel: true,
      supportsStreamingDrafts: true,
      supportsDocuments: true,
      supportsInteractivePermissions: Boolean(this.deps.permissionUi),
    };
  }

  private resolveTargetIds(target: ChannelTarget): { chatId: number; threadId: number } {
    return {
      chatId: target.legacyChatId ?? toLegacyNumericId(target.chatId),
      threadId: target.legacyThreadId ?? toLegacyNumericId(target.threadId),
    };
  }

  async createThread(
    target: ChannelTarget,
    title: string,
  ): Promise<
    { ok: true; threadId: string; legacyThreadId?: number } | { ok: false; error: string }
  > {
    const { chatId } = this.resolveTargetIds(target);
    const res = await createSessionTopic(this.deps.botApi, chatId, title);
    if (!res.ok) return res;
    return { ok: true, threadId: String(res.threadId), legacyThreadId: res.threadId };
  }

  async reopenThread(target: ChannelTarget): Promise<void> {
    const { chatId, threadId } = this.resolveTargetIds(target);
    if (threadId <= 0) return;
    await this.deps.botApi.reopenForumTopic(chatId, threadId).catch(() => undefined);
  }

  async closeThread(target: ChannelTarget): Promise<void> {
    const { chatId, threadId } = this.resolveTargetIds(target);
    await closeSessionTopic(this.deps.botApi, chatId, threadId);
  }

  buildThreadJumpLink(target: ChannelTarget): { label: string; url: string } | undefined {
    const botUsername = this.deps.getBotUsername?.();
    const { threadId } = this.resolveTargetIds(target);
    if (!botUsername || threadId <= 0) return undefined;
    return { label: "🚀 点击直接进入该话题", url: `https://t.me/${botUsername}/${threadId}` };
  }

  getThreadCreatedHint(): string {
    return "点击右上角 `⋮ → 按话题查看`（View as Topics）可显示左侧多会话侧边栏。";
  }

  async sendNotice(params: {
    target: ChannelTarget;
    markdown: string;
    fallbackPlain: string;
    jumpUrl?: { label: string; url: string };
  }): Promise<void> {
    const { chatId, threadId } = this.resolveTargetIds(params.target);
    const kb = params.jumpUrl ? new InlineKeyboard().url(params.jumpUrl.label, params.jumpUrl.url) : undefined;
    await sendRichMessageSafe(this.deps.botApi, {
      chatId,
      threadId,
      richMessage: { markdown: params.markdown },
      fallbackPlain: params.fallbackPlain,
      preferRich: this.deps.config.telegram.preferRichMessages,
      replyMarkup: kb,
    });
  }

  async sendAndPinControlPanel(sessionId: string): Promise<void> {
    await this.deps.panelManager.sendAndPinControlPanel(sessionId);
  }

  async syncThreadTitle(sessionId: string): Promise<void> {
    await this.deps.panelManager.syncTopicTitle(sessionId);
  }

  async refreshControlPanel(sessionId: string): Promise<void> {
    await this.deps.panelManager.refreshControlPanel(sessionId);
  }

  createTurnDelivery(params: CreateTurnDeliveryParams): TurnChannelDeliveryPort {
    const { chatId, threadId } = this.resolveTargetIds(params.target);
    const replyToMessageId =
      typeof params.replyToMessageId === "number"
        ? params.replyToMessageId
        : typeof params.replyToMessageId === "string" && /^\d+$/.test(params.replyToMessageId)
          ? Number(params.replyToMessageId)
          : undefined;
    return new TelegramTurnDelivery({
      api: this.deps.botApi,
      config: this.deps.config,
      view: params.view,
      chatId,
      threadId,
      replyToMessageId,
      registry: this.deps.turnRegistry,
      onCancelRequested: params.onCancelRequested,
      mermaidRenderer: this.deps.mermaidRenderer,
      clientPresence: this.deps.clientPresence,
    });
  }

  async presentPermissionPrompt(
    session: SessionRecord,
    prompt: PermissionPromptPayload,
  ): Promise<PermissionPromptPresenterHandle | void> {
    if (!this.deps.permissionUi) return undefined;
    return this.deps.permissionUi.presentPermissionPrompt(session, prompt);
  }

  async sendSessionAlert(session: SessionRecord, alert: ChannelAlert): Promise<void> {
    const icon =
      alert.kind === "disconnected"
        ? "🔌"
        : alert.kind === "quota_warning"
          ? "⚠️"
          : alert.kind === "auth_required"
            ? "🔐"
            : alert.kind === "session_restore_fallback"
              ? "🔄"
              : alert.kind === "external"
                ? "📣"
                : "🔴";

    const heading =
      alert.title ??
      (alert.kind === "disconnected"
        ? "连接已断开"
        : alert.kind === "quota_warning"
          ? "配额预警"
          : alert.kind === "auth_required"
            ? "需要登录认证"
            : alert.kind === "session_restore_fallback"
              ? "上下文未能恢复，已开启新会话"
              : alert.kind === "external"
                ? "外部事件通知"
                : "运行时告警");

    let extra = "";
    if (alert.kind === "auth_required" && alert.authMethods?.length) {
      extra = `\n\n可用认证方式：\n${alert.authMethods.map((m) => `- \`${m.id}\` ${m.name ?? ""}`).join("\n")}\n发送 \`/auth\` 可查看引导。`;
    }

    const md = `### ${icon} ${heading}\n\n${alert.message}${extra}`;
    const html = `<b>${icon} ${escapeBasicHtml(heading)}</b>\n\n${escapeBasicHtml(alert.message)}`;

    const disableNotification =
      this.deps.clientPresence?.isPrincipalActiveInWebApp(session.ownerPrincipalId) ?? false;

    await sendRichMessageSafe(this.deps.botApi, {
      chatId: session.chatId,
      threadId: session.threadId,
      richMessage: { markdown: md },
      fallbackHtml: html,
      fallbackPlain: `${icon} ${heading}\n${alert.message}`,
      preferRich: this.deps.config.telegram.preferRichMessages,
      disableNotification,
    }).catch(() => undefined);
  }

  async sendDirectMessage(params: {
    target: ChannelTarget;
    title?: string;
    message: string;
  }): Promise<void> {
    const { chatId, threadId } = this.resolveTargetIds(params.target);
    await sendRichMessageSafe(this.deps.botApi, {
      chatId,
      threadId: threadId > 0 ? threadId : undefined,
      richMessage: {
        markdown: params.title ? `### 📣 ${params.title}\n\n${params.message}` : params.message,
      },
      fallbackHtml: params.title
        ? `<b>📣 ${escapeBasicHtml(params.title)}</b>\n\n${escapeBasicHtml(params.message)}`
        : escapeBasicHtml(params.message),
      fallbackPlain: params.title ? `${params.title}\n${params.message}` : params.message,
      preferRich: this.deps.config.telegram.preferRichMessages,
    });
  }

  async sendDocument(params: {
    target: ChannelTarget;
    fileName: string;
    mimeType: string;
    data: Buffer;
    caption?: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    const { chatId, threadId } = this.resolveTargetIds(params.target);
    try {
      await this.deps.botApi.sendDocument(
        chatId,
        new InputFile(params.data, params.fileName),
        {
          ...(threadId > 0 ? { message_thread_id: threadId } : {}),
          ...(params.caption ? { caption: params.caption } : {}),
        },
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
