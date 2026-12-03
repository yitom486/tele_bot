import { basename } from "node:path";
import { InlineKeyboard, type Api, type RawApi } from "grammy";
import type { AppConfig, ApprovalMode } from "../config/schema";
import type { SessionRuntimeSnapshot } from "../domain/models";
import type { AgentRuntimePort } from "../ports/outbound";
import type { BotRepository } from "../storage/repository";
import {
  editRichMessageSafe,
  editWidgetDataSafe,
  pinMessageSafe,
  renameSessionTopic,
  sendRichMessageSafe,
  sendWidgetSafe,
} from "./bot-api-10";
import { buildStatusRichMessage } from "./rich-renderer";
import { encodeWidgetState, getControlPanelWidgetHtml } from "./widget-panel";

export function formatTopicTitle(view: SessionRuntimeSnapshot): string {
  const ws = basename(view.record.workspaceRoot) || view.record.workspaceRoot;
  const displayName = view.record.customTitle || view.record.agentTitle;
  if (displayName) {
    return `${displayName} · ${view.runtimeName} (${ws})`.slice(0, 128);
  }
  const modelPart = view.meta.modelLabel !== "—" ? ` · ${view.meta.modelLabel}` : "";
  return `[${view.runtimeName}${modelPart} · ${ws}]`.slice(0, 128);
}

export function buildStatusInlineKeyboard(view: SessionRuntimeSnapshot): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text(
    view.record.approvalMode === "auto_all"
      ? "⚡ 审批: 全自动"
      : view.record.approvalMode === "auto_readonly"
        ? "🔍 审批: 只读"
        : "🛡️ 审批: 询问",
    `sess:ap_next:${view.record.id}`,
  );
  if (view.capabilities.supportsModelSwitch) {
    kb.text("🧠 模型/思考", `sess:models:${view.record.id}`);
  }
  kb.text("⚙️ 配置", `sess:config:${view.record.id}`).row();

  kb.text("✏️ 重命名", `sess:rename:${view.record.id}`);
  if (view.capabilities.supportsQuota) {
    kb.text("📊 配额", `sess:quota:${view.record.id}`);
  }
  if (view.isTurnRunning) {
    kb.text("⏹ 停止", `sess:stop:${view.record.id}`);
  } else {
    kb.text("🔄 重连", `sess:reconn:${view.record.id}`);
  }
  kb.text("📋 刷新", `sess:refresh:${view.record.id}`);
  return kb;
}

export function buildApprovalModeKeyboard(sessionId: string, current: ApprovalMode): InlineKeyboard {
  const mark = (m: ApprovalMode, label: string) => (current === m ? `✅ ${label}` : label);
  return new InlineKeyboard()
    .text(mark("auto_all", "⚡ 全自动 (auto_all)"), `sess:ap_set:${sessionId}:auto_all`)
    .row()
    .text(mark("auto_readonly", "🔍 只读自动 (auto_readonly)"), `sess:ap_set:${sessionId}:auto_readonly`)
    .row()
    .text(mark("ask", "🛡️ 全部人工审批 (ask)"), `sess:ap_set:${sessionId}:ask`);
}

export class PanelManager {
  constructor(
    private readonly api: Api<RawApi>,
    private readonly config: AppConfig,
    private readonly repo: BotRepository,
    private readonly sessionManager: AgentRuntimePort,
  ) {}

  async syncTopicTitle(sessionId: string): Promise<void> {
    const view = this.sessionManager.getRuntimeView(sessionId);
    if (!view || view.record.threadId <= 0) return;
    const title = formatTopicTitle(view);
    if (title !== view.record.title) {
      this.repo.updateSessionRecord(sessionId, { title });
    }
    await renameSessionTopic(this.api, view.record.chatId, view.record.threadId, title);
  }

  /**
   * Sends & pins the primary control panel in the session topic:
   * - Attempts Bot API 10.4 `sendWidget` when `preferWidgetPanel` is true and chat is private.
   * - Also ensures a fallback Rich Message + Inline Keyboard status card exists when Widget is disabled or fails.
   */
  async sendAndPinControlPanel(sessionId: string): Promise<{ usedWidget: boolean }> {
    const view = this.sessionManager.getRuntimeView(sessionId);
    if (!view) return { usedWidget: false };

    const chatId = view.record.chatId;
    const threadId = view.record.threadId;

    if (this.config.telegram.preferWidgetPanel) {
      const chatData = encodeWidgetState(view);
      const widgetRes = await sendWidgetSafe(this.api, {
        chatId,
        threadId,
        html: getControlPanelWidgetHtml(),
        chatData,
        caption: `${view.runtimeName} · 控制面板 (${basename(view.record.workspaceRoot)})`,
        height: 235,
        allowQueries: true,
      });

      if (widgetRes.ok) {
        const messageId = widgetRes.message.message_id;
        this.repo.updateSessionRecord(sessionId, { widgetMessageId: messageId });
        await pinMessageSafe(this.api, chatId, messageId);
        return { usedWidget: true };
      }
      console.warn(`[tele_bot] sendWidget fallback (${sessionId}): ${widgetRes.error}`);
    }

    // Fallback: Rich Message + Inline Keyboard Status Card
    const card = buildStatusRichMessage(view);
    const sent = await sendRichMessageSafe(this.api, {
      chatId,
      threadId,
      richMessage: card.richMessage,
      fallbackHtml: card.fallbackHtml,
      fallbackPlain: card.fallbackPlain,
      preferRich: this.config.telegram.preferRichMessages,
      replyMarkup: buildStatusInlineKeyboard(view),
      disableNotification: true,
    });
    this.repo.updateSessionRecord(sessionId, { statusMessageId: sent.message.message_id });
    await pinMessageSafe(this.api, chatId, sent.message.message_id);
    return { usedWidget: false };
  }

  /** Push live state updates to Widget (`editMessageWidgetData`) and/or fallback Status Card. */
  async refreshControlPanel(sessionId: string): Promise<void> {
    const view = this.sessionManager.getRuntimeView(sessionId);
    if (!view) return;

    await this.syncTopicTitle(sessionId);

    if (view.record.widgetMessageId) {
      await editWidgetDataSafe(this.api, {
        chatId: view.record.chatId,
        messageId: view.record.widgetMessageId,
        chatData: encodeWidgetState(view),
      });
    }

    if (view.record.statusMessageId) {
      const card = buildStatusRichMessage(view);
      await editRichMessageSafe(this.api, {
        chatId: view.record.chatId,
        messageId: view.record.statusMessageId,
        richMessage: card.richMessage,
        fallbackHtml: card.fallbackHtml,
        fallbackPlain: card.fallbackPlain,
        preferRich: this.config.telegram.preferRichMessages,
        replyMarkup: buildStatusInlineKeyboard(view),
      });
    }
  }
}
