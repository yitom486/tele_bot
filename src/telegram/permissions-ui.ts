import { InlineKeyboard, type Api, type RawApi } from "grammy";
import type { PermissionCoordinator } from "../application/permission-coordinator";
import type { AppConfig } from "../config/schema";
import type { PermissionPromptPayload, SessionRecord } from "../domain/models";
import type {
  ClientPresencePort,
  PermissionBridgePort,
  PermissionPromptPresenterHandle,
} from "../ports/outbound";
import type { PendingPermissionDto, PermissionResponsePayloadDto } from "../shared/contracts";
import { editRichMessageSafe, sendRichMessageSafe } from "./bot-api-10";
import { escapeBasicHtml } from "./rich-renderer";

/**
 * Telegram-specific presenter & callback bridge for channel-agnostic `PermissionCoordinator`.
 */
export class PermissionUiManager implements PermissionBridgePort {
  constructor(
    private readonly api: Api<RawApi>,
    private readonly config: AppConfig,
    private readonly coordinator: PermissionCoordinator,
    private readonly clientPresence?: ClientPresencePort,
  ) {}

  listPendingForSession(sessionId: string): PendingPermissionDto[] {
    return this.coordinator.listPendingForSession(sessionId);
  }

  listAllPending(): PendingPermissionDto[] {
    return this.coordinator.listAllPending();
  }

  resolvePermission(
    token: string,
    choice: PermissionResponsePayloadDto,
  ): { ok: true; statusText: string } | { ok: false; error: string } {
    return this.coordinator.resolvePermission(token, choice);
  }

  async presentPermissionPrompt(
    session: SessionRecord,
    prompt: PermissionPromptPayload,
  ): Promise<PermissionPromptPresenterHandle> {
    const kb = new InlineKeyboard();
    const isUrlElicitation =
      prompt.elicitation?.mode === "url" &&
      typeof prompt.elicitation.url === "string" &&
      /^https?:\/\//i.test(prompt.elicitation.url);
    const isFormElicitation =
      prompt.elicitation?.mode === "form" && (prompt.elicitation.fields?.length ?? 0) > 0;
    const isMultiQuestion = (prompt.questions?.length ?? 0) > 1;

    if (isUrlElicitation && prompt.elicitation?.url) {
      kb.url("🔗 打开外部链接", prompt.elicitation.url).row();
    }
    if (!isFormElicitation && !isMultiQuestion) {
      prompt.options.forEach((opt, idx) => {
        kb.text(opt.name.slice(0, 40), `perm:${prompt.token}:${idx}`);
        if (idx % 2 === 1 || idx === prompt.options.length - 1) kb.row();
      });
    }
    kb.text("❌ 拒绝/取消", `perm:${prompt.token}:cancel`);

    const isQuestion = prompt.requestKind === "question";
    const isElicitation = prompt.requestKind === "elicitation";
    const isHighRisk = prompt.opsRisk?.level === "high";
    const headingEmoji = isElicitation
      ? isFormElicitation
        ? "📝"
        : "🔗"
      : isQuestion
        ? "❓"
        : isHighRisk
          ? "🚨"
          : "🛡️";
    const headingTitle = isElicitation
      ? isFormElicitation
        ? "表单信息填写"
        : "外部链接确认"
      : isQuestion
        ? "Agent 交互确认"
        : isHighRisk
          ? "高危运维操作审批"
          : "工具权限审批";
    const warningText = prompt.securityWarning
      ? [prompt.securityWarning.title, prompt.securityWarning.message].filter(Boolean).join("：")
      : "";
    const risk = prompt.opsRisk;
    const elicitationMessage = prompt.elicitation?.message?.trim() ?? "";
    const miniAppHint = isFormElicitation
      ? "请在 Mini App 工作台中填写表单并提交。"
      : isMultiQuestion
        ? `共 ${prompt.questions?.length ?? 0} 个问题，请在 Mini App 工作台中一次性选择并提交。`
        : "";

    const optionDescs = prompt.options.filter((o) => Boolean(o.description));
    const mdLines = [
      `### ${headingEmoji} ${headingTitle}`,
      `- **${isQuestion ? "问题" : isElicitation ? "请求" : "工具"}**: \`${prompt.title.replace(/`/g, "'")}\``,
      `- **类型**: \`${prompt.kind}\``,
      ...(elicitationMessage ? [`> ${elicitationMessage}`] : []),
      ...(isUrlElicitation && prompt.elicitation?.url
        ? [`- **链接**: ${prompt.elicitation.url}`]
        : []),
      ...(miniAppHint ? [`> 📱 ${miniAppHint}`] : []),
      ...(risk
        ? [
            `- **风险分类**: ${risk.level === "high" ? "高危" : "中危"} · ${risk.actionLabel}`,
            ...(risk.targetHost ? [`- **目标主机**: \`${risk.targetHost.replace(/`/g, "'")}\``] : []),
            ...(risk.impactScope ? [`- **影响范围**: ${risk.impactScope}`] : []),
            ...(risk.rollbackHint ? [`> ↩️ **回滚参考**: ${risk.rollbackHint}`] : []),
          ]
        : []),
      ...(warningText ? [`> ⚠️ **安全提醒**: ${warningText}`] : []),
      ...(optionDescs.length > 0 && !isMultiQuestion
        ? [
            "",
            ...optionDescs.map((o) => `- **${o.name}**：${o.description}`),
          ]
        : []),
    ];
    if (prompt.preview) {
      mdLines.push("```json\n" + prompt.preview + "\n```");
    }

    const htmlLines = [
      `<b>${headingEmoji} ${headingTitle}</b>`,
      `• ${isQuestion ? "问题" : isElicitation ? "请求" : "工具"}: <code>${escapeBasicHtml(prompt.title)}</code>`,
      `• 类型: <code>${escapeBasicHtml(prompt.kind)}</code>`,
      ...(elicitationMessage ? [escapeBasicHtml(elicitationMessage)] : []),
      ...(isUrlElicitation && prompt.elicitation?.url
        ? [`• 链接: ${escapeBasicHtml(prompt.elicitation.url)}`]
        : []),
      ...(miniAppHint ? [`📱 ${escapeBasicHtml(miniAppHint)}`] : []),
      ...(risk
        ? [
            `• <b>风险分类</b>: ${risk.level === "high" ? "高危" : "中危"} · ${escapeBasicHtml(risk.actionLabel)}`,
            ...(risk.targetHost ? [`• <b>目标主机</b>: <code>${escapeBasicHtml(risk.targetHost)}</code>`] : []),
            ...(risk.impactScope ? [`• <b>影响范围</b>: ${escapeBasicHtml(risk.impactScope)}`] : []),
            ...(risk.rollbackHint ? [`↩️ <b>回滚参考</b>: ${escapeBasicHtml(risk.rollbackHint)}`] : []),
          ]
        : []),
      ...(warningText ? [`⚠️ <b>安全提醒</b>: ${escapeBasicHtml(warningText)}`] : []),
      ...(!isMultiQuestion
        ? optionDescs.map(
            (o) => `• <b>${escapeBasicHtml(o.name)}</b>：${escapeBasicHtml(o.description ?? "")}`,
          )
        : []),
      prompt.preview ? `<pre>${escapeBasicHtml(prompt.preview)}</pre>` : "",
    ].filter(Boolean);

    const disableNotification =
      this.clientPresence?.isPrincipalActiveInWebApp(session.ownerPrincipalId) ?? false;

    const sent = await sendRichMessageSafe(this.api, {
      chatId: session.chatId,
      threadId: session.threadId,
      richMessage: { markdown: mdLines.join("\n") },
      fallbackHtml: htmlLines.join("\n"),
      fallbackPlain: `${headingEmoji} ${headingTitle}: ${prompt.title} (${prompt.kind})${warningText ? `\n⚠️ ${warningText}` : ""}\n${prompt.preview ?? ""}`,
      preferRich: this.config.telegram.preferRichMessages,
      disableNotification,
      replyMarkup: kb,
    });

    return {
      onResolved: async (statusText: string) => {
        await editRichMessageSafe(this.api, {
          chatId: session.chatId,
          messageId: sent.message.message_id,
          richMessage: {
            markdown: `${headingEmoji} **${headingTitle}**：\`${prompt.title.replace(/`/g, "'")}\` → **${statusText}**`,
          },
          fallbackHtml: `${headingEmoji} <b>${headingTitle}</b>：<code>${escapeBasicHtml(prompt.title)}</code> → <b>${escapeBasicHtml(statusText)}</b>`,
          fallbackPlain: `${headingEmoji} ${headingTitle}：${prompt.title} → ${statusText}`,
          preferRich: this.config.telegram.preferRichMessages,
        });
      },
    };
  }

  handleCallback(data: string): { handled: boolean; answerText?: string } {
    if (!data.startsWith("perm:")) return { handled: false };
    const [, token, choice] = data.split(":");
    if (!token) {
      return { handled: true, answerText: "该审批请求已失效或已处理" };
    }
    const res = this.coordinator.resolvePermissionByIndex(
      token,
      choice === "cancel" ? "cancel" : Number(choice),
    );
    return {
      handled: true,
      answerText: res.ok ? res.statusText : res.error,
    };
  }
}
