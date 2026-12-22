import type { TurnAttachmentDto } from "../../shared/contracts";
import { projectInvocation } from "../../shared/project-config";
import { saveWorkspaceAttachment } from "../../webapp/workspace-fs";
import { sendRichMessageSafe } from "../bot-api-10";
import { buildRuntimePickerKeyboard } from "../commands/pickers";
import { buildStatusRichMessage } from "../rich-renderer";
import type { TelegramHandlerContext } from "./context";

async function downloadTelegramFileBuffer(botToken: string, filePath: string): Promise<Buffer> {
  const url = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) {
    throw new Error(`Telegram 文件下载失败 (HTTP ${resp.status})`);
  }
  return Buffer.from(await resp.arrayBuffer());
}

export function registerMessageHandlers(hctx: TelegramHandlerContext): void {
  const {
    deps: { bot, config, sessionManager, sessionService, turnService },
    tokens,
    pendingCustomWorkspace,
    pendingRename,
    getThreadId,
    requireCurrentSession,
    sendModelPicker,
  } = hctx;

  bot.on("message", async (ctx) => {
    const chatId = ctx.chat.id;
    const threadId = getThreadId(ctx);
    const text = ctx.message.text ?? ctx.message.caption ?? "";
    const pendingKey = `${chatId}:${threadId}`;

    // 0. Optional persistent bottom ReplyKeyboard quick bar actions
    if (config.telegram.replyKeyboardQuickBar && text.trim()) {
      const t = text.trim();
      if (t === "🧠 模型") {
        const session = await requireCurrentSession(ctx);
        if (!session) return;
        await sessionManager.openOrRestoreSession(session.id);
        await sendModelPicker(chatId, threadId, sessionManager.getRuntimeView(session.id)!);
        return;
      }
      if (t === "📊 状态") {
        const session = await requireCurrentSession(ctx);
        if (!session) return;
        await sessionManager.openOrRestoreSession(session.id);
        const view = sessionManager.getRuntimeView(session.id)!;
        const card = buildStatusRichMessage(view);
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: card.richMessage,
          fallbackHtml: card.fallbackHtml,
          fallbackPlain: card.fallbackPlain,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
      if (t === "🚀 新建") {
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: { markdown: "### 🚀 新建隔离会话\n请选择要使用的 Agent 运行时：" },
          fallbackPlain: "🚀 新建隔离会话：请选择要使用的 Agent 运行时",
          preferRich: config.telegram.preferRichMessages,
          replyMarkup: buildRuntimePickerKeyboard(sessionManager.listRuntimeCatalog(), tokens, false),
        });
        return;
      }
      if (t === "⏹ 停止") {
        const session = await requireCurrentSession(ctx);
        if (!session) return;
        await turnService.cancelTurn(session.id);
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: { markdown: "⏹ 已发送停止信号给当前 Agent 会话。" },
          fallbackPlain: "⏹ 已发送停止信号。",
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
    }

    // 1. Pending custom workspace path prompt
    const pendingWs = pendingCustomWorkspace.get(pendingKey);
    if (pendingWs && text.trim() && !text.startsWith("/")) {
      pendingCustomWorkspace.delete(pendingKey);
      if (Date.now() <= pendingWs.expiresAt) {
        await sessionService.createIsolatedSession({
          chatId,
          userId: ctx.from?.id,
          currentThreadId: threadId,
          isPrivateChat: ctx.chat.type === "private",
          runtimeId: pendingWs.runtimeId,
          workspacePath: text.trim(),
        });
        return;
      }
    }

    // 2. Pending interactive session rename prompt
    const pendingRen = pendingRename.get(pendingKey);
    if (pendingRen && text.trim() && !text.startsWith("/")) {
      pendingRename.delete(pendingKey);
      if (Date.now() <= pendingRen.expiresAt) {
        const updated = await sessionService.renameSession(pendingRen.sessionId, text.trim());
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: {
            markdown: `✅ 已将当前会话重命名为：**${updated?.record.customTitle ?? text.trim()}**`,
          },
          fallbackPlain: `✅ 已重命名为：${updated?.record.customTitle ?? text.trim()}`,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
    }

    if (text.startsWith("/") && !projectInvocation(text)) {
      return;
    }

    const session = await requireCurrentSession(ctx);
    if (!session) return;

    const images: Array<{ mimeType: string; data: string }> = [];
    const attachments: TurnAttachmentDto[] = [];
    const appendedRefs: string[] = [];
    const view = sessionManager.getRuntimeView(session.id);

    if (ctx.message.photo?.length) {
      try {
        const largest = ctx.message.photo[ctx.message.photo.length - 1];
        const file = await bot.api.getFile(largest.file_id);
        if (file.file_path) {
          const buf = await downloadTelegramFileBuffer(config.telegram.botToken, file.file_path);
          const saved = await saveWorkspaceAttachment(session.workspaceRoot, {
            fileName: `photo-${Date.now()}.jpg`,
            mimeType: "image/jpeg",
            data: buf,
          });
          attachments.push({
            id: saved.id,
            kind: saved.kind,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            relPath: saved.relPath,
          });
          if (view?.capabilities.supportsImages) {
            images.push({ mimeType: "image/jpeg", data: buf.toString("base64") });
          } else {
            appendedRefs.push(`[用户上传图片已保存至: ${saved.absPath}]`);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: { markdown: `❌ **图片保存失败**：${msg}` },
          fallbackPlain: `❌ 图片保存失败：${msg}`,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
    }

    if (ctx.message.document) {
      try {
        const doc = ctx.message.document;
        const file = await bot.api.getFile(doc.file_id);
        if (file.file_path) {
          const buf = await downloadTelegramFileBuffer(config.telegram.botToken, file.file_path);
          const saved = await saveWorkspaceAttachment(session.workspaceRoot, {
            fileName: doc.file_name ?? `file-${Date.now()}`,
            mimeType: doc.mime_type ?? "application/octet-stream",
            data: buf,
          });
          attachments.push({
            id: saved.id,
            kind: saved.kind,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            relPath: saved.relPath,
          });
          if (saved.kind === "image" && view?.capabilities.supportsImages) {
            images.push({ mimeType: saved.mimeType, data: buf.toString("base64") });
          } else {
            appendedRefs.push(`[用户上传文件已保存至: ${saved.absPath}]`);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: { markdown: `❌ **文件保存失败**：${msg}` },
          fallbackPlain: `❌ 文件保存失败：${msg}`,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
    }

    if (ctx.message.voice || ctx.message.audio) {
      try {
        const voiceOrAudio = ctx.message.voice ?? ctx.message.audio!;
        const file = await bot.api.getFile(voiceOrAudio.file_id);
        if (file.file_path) {
          const buf = await downloadTelegramFileBuffer(config.telegram.botToken, file.file_path);
          const audioMime =
            voiceOrAudio.mime_type || (ctx.message.voice ? "audio/ogg" : "audio/mpeg");
          const defaultFileName =
            "file_name" in voiceOrAudio && typeof voiceOrAudio.file_name === "string" && voiceOrAudio.file_name
              ? voiceOrAudio.file_name
              : ctx.message.voice
                ? `voice-${Date.now()}.ogg`
                : `audio-${Date.now()}.mp3`;
          const saved = await saveWorkspaceAttachment(session.workspaceRoot, {
            fileName: defaultFileName,
            mimeType: audioMime,
            data: buf,
          });
          attachments.push({
            id: saved.id,
            kind: saved.kind,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            relPath: saved.relPath,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: { markdown: `❌ **语音保存失败**：${msg}` },
          fallbackPlain: `❌ 语音保存失败：${msg}`,
          preferRich: config.telegram.preferRichMessages,
        });
        return;
      }
    }

    const cleanDisplayPrompt = text.trim();
    const audioAttachmentIds = attachments.filter((a) => a.kind === "audio").map((a) => a.id);
    const finalPrompt = [cleanDisplayPrompt, ...appendedRefs].filter(Boolean).join("\n\n");
    if (!finalPrompt && images.length === 0 && attachments.length === 0) return;

    hctx.dispatchTurn({
      chatId,
      inboundThreadId: threadId,
      sessionId: session.id,
      promptText: finalPrompt,
      displayPrompt:
        cleanDisplayPrompt ||
        (audioAttachmentIds.length > 0
          ? ""
          : images.length > 0 || attachments.some((a) => a.kind === "image")
            ? "请查看附图"
            : "请查看附件"),
      images,
      attachments: attachments.length > 0 ? attachments : undefined,
      attachmentIds: audioAttachmentIds.length > 0 ? audioAttachmentIds : undefined,
      replyToMessageId: ctx.message.message_id,
    });
  });
}
