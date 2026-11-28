import { InlineKeyboard, InputFile, type Api, type RawApi } from "grammy";
import type { AppConfig } from "../config/schema";
import type { ChannelAlert, SessionRecord } from "../domain/models";
import type {
  ChannelPresenterPort,
  CreateTurnStreamParams,
  SessionRepositoryPort,
  TurnStreamHandlePort,
} from "../ports/outbound";
import {
  closeSessionTopic,
  createSessionTopic,
  sendRichMessageSafe,
} from "../telegram/bot-api-10";
import type { MermaidRenderer } from "../telegram/mermaid-renderer";
import { escapeBasicHtml } from "../telegram/rich-renderer";
import type { PanelManager } from "../telegram/status-card";
import { ActiveTurnRegistry, TelegramStreamTurn } from "../telegram/stream-session";

export interface TelegramChannelAdapterDeps {
  botApi: Api<RawApi>;
  config: AppConfig;
  repo: SessionRepositoryPort;
  panelManager: PanelManager;
  turnRegistry: ActiveTurnRegistry;
  mermaidRenderer?: MermaidRenderer | null;
  getBotUsername?: () => string | undefined;
}

/**
 * Driven adapter encapsulating Telegram Bot API messaging, Topic management, streaming drafts, and panels.
 */
export class TelegramChannelAdapter implements ChannelPresenterPort {
  constructor(private readonly deps: TelegramChannelAdapterDeps) {}

  createTopic(chatId: number, title: string) {
    return createSessionTopic(this.deps.botApi, chatId, title);
  }

  async reopenTopic(chatId: number, threadId: number): Promise<void> {
    if (threadId <= 0) return;
    await this.deps.botApi.reopenForumTopic(chatId, threadId).catch(() => undefined);
  }

  async closeTopic(chatId: number, threadId: number): Promise<void> {
    await closeSessionTopic(this.deps.botApi, chatId, threadId);
  }

  async sendNotice(params: {
    chatId: number;
    threadId: number;
    markdown: string;
    fallbackPlain: string;
    jumpUrl?: { label: string; url: string };
  }): Promise<void> {
    const kb = params.jumpUrl ? new InlineKeyboard().url(params.jumpUrl.label, params.jumpUrl.url) : undefined;
    await sendRichMessageSafe(this.deps.botApi, {
      chatId: params.chatId,
      threadId: params.threadId,
      richMessage: { markdown: params.markdown },
      fallbackPlain: params.fallbackPlain,
      preferRich: this.deps.config.telegram.preferRichMessages,
      replyMarkup: kb,
    });
  }

  async sendAndPinControlPanel(sessionId: string): Promise<void> {
    await this.deps.panelManager.sendAndPinControlPanel(sessionId);
  }

  async syncTopicTitle(sessionId: string): Promise<void> {
    await this.deps.panelManager.syncTopicTitle(sessionId);
  }

  async refreshControlPanel(sessionId: string): Promise<void> {
    await this.deps.panelManager.refreshControlPanel(sessionId);
  }

  getBotUsername(): string | undefined {
    return this.deps.getBotUsername?.();
  }

  createTurnStream(params: CreateTurnStreamParams): TurnStreamHandlePort {
    return new TelegramStreamTurn({
      api: this.deps.botApi,
      config: this.deps.config,
      view: params.view,
      chatId: params.chatId,
      threadId: params.threadId,
      replyToMessageId: params.replyToMessageId,
      registry: this.deps.turnRegistry,
      onCancelRequested: params.onCancelRequested,
      repo: this.deps.repo,
      userPrompt: params.userPrompt,
      attachments: params.attachments,
      saveOutputImage: params.saveOutputImage,
      mermaidRenderer: this.deps.mermaidRenderer,
      onLiveDelta: params.onLiveDelta,
      onTurnFinished: params.onTurnFinished,
    });
  }

  async cancelActiveTurn(sessionId: string): Promise<boolean> {
    const active = this.deps.turnRegistry.findBySession(sessionId);
    if (!active) return false;
    await active.cancel();
    return true;
  }

  async sendSessionAlert(session: SessionRecord, alert: ChannelAlert): Promise<void> {
    const icon =
      alert.kind === "disconnected"
        ? "🔌"
        : alert.kind === "quota_warning"
          ? "⚠️"
          : alert.kind === "auth_required"
            ? "🔐"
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
            : alert.kind === "external"
              ? "外部事件通知"
              : "运行时告警");

    let extra = "";
    if (alert.kind === "auth_required" && alert.authMethods?.length) {
      extra = `\n\n可用认证方式：\n${alert.authMethods.map((m) => `- \`${m.id}\` ${m.name ?? ""}`).join("\n")}\n发送 \`/auth\` 可查看引导。`;
    }

    const md = `### ${icon} ${heading}\n\n${alert.message}${extra}`;
    const html = `<b>${icon} ${escapeBasicHtml(heading)}</b>\n\n${escapeBasicHtml(alert.message)}`;

    await sendRichMessageSafe(this.deps.botApi, {
      chatId: session.chatId,
      threadId: session.threadId,
      richMessage: { markdown: md },
      fallbackHtml: html,
      fallbackPlain: `${icon} ${heading}\n${alert.message}`,
      preferRich: this.deps.config.telegram.preferRichMessages,
    }).catch(() => undefined);
  }

  async sendDirectMessage(params: {
    chatId: number;
    threadId?: number;
    title?: string;
    message: string;
  }): Promise<void> {
    await sendRichMessageSafe(this.deps.botApi, {
      chatId: params.chatId,
      threadId: params.threadId,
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
    chatId: number;
    threadId?: number;
    fileName: string;
    mimeType: string;
    data: Buffer;
    caption?: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.deps.botApi.sendDocument(
        params.chatId,
        new InputFile(params.data, params.fileName),
        {
          ...(params.threadId && params.threadId > 0
            ? { message_thread_id: params.threadId }
            : {}),
          ...(params.caption ? { caption: params.caption } : {}),
        },
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
