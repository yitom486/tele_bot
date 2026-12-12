import { deflateSync } from "node:zlib";
import type { Api, RawApi } from "grammy";
import type {
  InlineKeyboardMarkup,
  InputRichMessage,
  Message,
  ReplyKeyboardMarkup,
  ReplyParameters,
} from "@grammyjs/types";
import { InputFile } from "grammy";

export const TELEGRAM_RICH_MAX_CHARS = 32_768;
export const TELEGRAM_RICH_MAX_BLOCKS = 500;
export const TELEGRAM_TEXT_MAX_CHARS = 4_096;
export const TELEGRAM_WIDGET_MAX_UNCOMPRESSED = 32_768;
export const TELEGRAM_WIDGET_MAX_COMPRESSED = 4_096;
export const TELEGRAM_WIDGET_SAFE_COMPRESSED_TARGET = 3_800;
export const TELEGRAM_WIDGET_MAX_DATA_BYTES = 1_024;
export const TELEGRAM_WIDGET_MAX_REQUEST_BYTES = 64;

export interface RichMessageSendResult {
  message: Message;
  usedFallback: boolean;
}

export interface RichDraftSendResult {
  ok: boolean;
  mode: "rich" | "text" | "rate_limited" | "unsupported";
  retryAfterMs?: number;
  error?: string;
}

export interface WidgetMeasurement {
  uncompressedBytes: number;
  compressedBytes: number;
  withinHardLimit: boolean;
  withinSafeTarget: boolean;
}

export function measureWidgetHtml(html: string): WidgetMeasurement {
  const buf = Buffer.from(html, "utf8");
  const compressed = deflateSync(buf, { level: 9 });
  return {
    uncompressedBytes: buf.byteLength,
    compressedBytes: compressed.byteLength,
    withinHardLimit:
      !html.includes("\0") &&
      buf.byteLength >= 1 &&
      buf.byteLength <= TELEGRAM_WIDGET_MAX_UNCOMPRESSED &&
      compressed.byteLength <= TELEGRAM_WIDGET_MAX_COMPRESSED,
    withinSafeTarget: compressed.byteLength <= TELEGRAM_WIDGET_SAFE_COMPRESSED_TARGET,
  };
}

export async function applyBotSettings(
  api: Api<RawApi>,
  options: { enableTopicSidebar: boolean },
): Promise<{ ok: boolean; error?: string }> {
  try {
    await api.setMySettings({
      has_topics_enabled: options.enableTopicSidebar,
      allows_users_to_create_topics: options.enableTopicSidebar,
      has_topic_sidebar: options.enableTopicSidebar,
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function createSessionTopic(
  api: Api<RawApi>,
  chatId: number,
  name: string,
): Promise<{ ok: true; threadId: number } | { ok: false; error: string }> {
  try {
    const cleanName = name.slice(0, 128) || "Agent Session";
    const topic = await api.createForumTopic(chatId, cleanName);
    return { ok: true, threadId: topic.message_thread_id };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function renameSessionTopic(
  api: Api<RawApi>,
  chatId: number,
  threadId: number,
  name: string,
): Promise<boolean> {
  if (!threadId || threadId <= 0) return false;
  try {
    await api.editForumTopic(chatId, threadId, {
      name: name.slice(0, 128),
    });
    return true;
  } catch {
    return false;
  }
}

export async function closeSessionTopic(
  api: Api<RawApi>,
  chatId: number,
  threadId: number,
): Promise<boolean> {
  if (!threadId || threadId <= 0) return false;
  try {
    await api.closeForumTopic(chatId, threadId);
    return true;
  } catch {
    return false;
  }
}

export async function pinMessageSafe(
  api: Api<RawApi>,
  chatId: number,
  messageId: number,
): Promise<boolean> {
  try {
    await api.pinChatMessage(chatId, messageId, { disable_notification: true });
    return true;
  } catch {
    return false;
  }
}

/** Convert rich message or markdown into conservative plain text for final fallback. */
export function richMessageToPlainText(
  rich: InputRichMessage<InputFile | never>,
  fallbackText?: string,
): string {
  if (fallbackText?.trim()) return fallbackText;
  if (rich.markdown) return rich.markdown;
  if (rich.html) return rich.html.replace(/<[^>]+>/g, "");
  return "";
}

export async function applyChatMenuButtonSafe(
  api: Api<RawApi>,
  params: { chatId?: number; text: string; url: string },
): Promise<boolean> {
  try {
    await api.setChatMenuButton({
      ...(params.chatId !== undefined ? { chat_id: params.chatId } : {}),
      menu_button: {
        type: "web_app",
        text: params.text.slice(0, 64),
        web_app: { url: params.url },
      },
    });
    return true;
  } catch {
    return false;
  }
}

export function buildQuickReplyKeyboard(): ReplyKeyboardMarkup {
  return {
    keyboard: [
      [{ text: "🧠 模型" }, { text: "📊 状态" }],
      [{ text: "🚀 新建" }, { text: "⏹ 停止" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

export function splitPlainText(text: string, maxLen = TELEGRAM_TEXT_MAX_CHARS - 100): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let idx = remaining.lastIndexOf("\n", maxLen);
    if (idx < maxLen * 0.4) idx = maxLen;
    chunks.push(remaining.slice(0, idx));
    remaining = remaining.slice(idx).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export async function sendRichMessageSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    threadId?: number;
    richMessage: InputRichMessage<InputFile>;
    fallbackHtml?: string;
    fallbackPlain?: string;
    preferRich?: boolean;
    replyMarkup?: InlineKeyboardMarkup | ReplyKeyboardMarkup;
    disableNotification?: boolean;
    replyParameters?: ReplyParameters;
  },
): Promise<RichMessageSendResult> {
  const threadOpt = params.threadId && params.threadId > 0 ? { message_thread_id: params.threadId } : {};

  if (params.preferRich !== false) {
    try {
      const msg = await api.sendRichMessage(params.chatId, params.richMessage, {
        ...threadOpt,
        reply_markup: params.replyMarkup,
        disable_notification: params.disableNotification,
        reply_parameters: params.replyParameters,
      });
      return { message: msg, usedFallback: false };
    } catch (err) {
      console.warn(
        "[tele_bot] sendRichMessage fallback:",
        err instanceof Error ? err.message : String(err),
      );
      // Fall through to HTML / plain fallback
    }
  }

  if (params.fallbackHtml) {
    try {
      const msg = await api.sendMessage(
        params.chatId,
        params.fallbackHtml.slice(0, TELEGRAM_TEXT_MAX_CHARS),
        {
          ...threadOpt,
          parse_mode: "HTML",
          reply_markup: params.replyMarkup,
          disable_notification: params.disableNotification,
          reply_parameters: params.replyParameters,
        },
      );
      return { message: msg, usedFallback: true };
    } catch {
      // Fall through to plain text
    }
  }

  const plain = richMessageToPlainText(params.richMessage, params.fallbackPlain);
  const parts = splitPlainText(plain || " ");
  let lastMsg!: Message;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    lastMsg = await api.sendMessage(params.chatId, parts[i], {
      ...threadOpt,
      reply_markup: isLast ? params.replyMarkup : undefined,
      disable_notification: params.disableNotification,
      reply_parameters: i === 0 ? params.replyParameters : undefined,
    });
  }
  return { message: lastMsg, usedFallback: true };
}

export async function editRichMessageSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    messageId: number;
    richMessage: InputRichMessage<never>;
    fallbackHtml?: string;
    fallbackPlain?: string;
    preferRich?: boolean;
    replyMarkup?: InlineKeyboardMarkup;
  },
): Promise<boolean> {
  if (params.preferRich !== false) {
    try {
      await api.editMessageText(params.chatId, params.messageId, params.richMessage, {
        reply_markup: params.replyMarkup,
      });
      return true;
    } catch (err) {
      if (err instanceof Error && /message is not modified/i.test(err.message)) {
        return true;
      }
    }
  }

  if (params.fallbackHtml) {
    try {
      await api.editMessageText(
        params.chatId,
        params.messageId,
        params.fallbackHtml.slice(0, TELEGRAM_TEXT_MAX_CHARS),
        {
          parse_mode: "HTML",
          reply_markup: params.replyMarkup,
        },
      );
      return true;
    } catch (err) {
      if (err instanceof Error && /message is not modified/i.test(err.message)) {
        return true;
      }
    }
  }

  try {
    const plain = richMessageToPlainText(params.richMessage, params.fallbackPlain);
    await api.editMessageText(
      params.chatId,
      params.messageId,
      plain.slice(0, TELEGRAM_TEXT_MAX_CHARS) || " ",
      {
        reply_markup: params.replyMarkup,
      },
    );
    return true;
  } catch (err) {
    if (err instanceof Error && /message is not modified/i.test(err.message)) {
      return true;
    }
    return false;
  }
}

function extractRateLimitMs(err: unknown): number | null {
  if (!err || typeof err !== "object") {
    const msg = typeof err === "string" ? err : "";
    const m = msg.match(/retry[_\s-]*after[:\s]+(\d+)/i);
    if (m) return Math.min(30_000, Math.max(500, Number(m[1]) * 1000));
    if (/too many requests|\b429\b/i.test(msg)) return 1500;
    return null;
  }
  const obj = err as {
    error_code?: number;
    message?: string;
    parameters?: { retry_after?: number };
  };
  if (typeof obj.parameters?.retry_after === "number" && obj.parameters.retry_after > 0) {
    return Math.min(30_000, Math.max(500, obj.parameters.retry_after * 1000));
  }
  const msg = typeof obj.message === "string" ? obj.message : "";
  const m = msg.match(/retry[_\s-]*after[:\s]+(\d+)/i);
  if (m) {
    return Math.min(30_000, Math.max(500, Number(m[1]) * 1000));
  }
  if (obj.error_code === 429 || /too many requests|\b429\b/i.test(msg)) {
    return 1500;
  }
  return null;
}

export async function sendRichDraftSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    threadId?: number;
    draftId: number;
    richMessage: InputRichMessage<never>;
    fallbackText?: string;
    canStop?: boolean;
    keepOnStop?: boolean;
    preferRich?: boolean;
  },
): Promise<RichDraftSendResult> {
  const threadOpt = params.threadId && params.threadId > 0 ? { message_thread_id: params.threadId } : {};

  if (params.preferRich !== false) {
    try {
      await api.sendRichMessageDraft(params.chatId, params.draftId, params.richMessage, {
        ...threadOpt,
        can_stop: params.canStop ?? true,
        keep_on_stop: params.keepOnStop ?? true,
      });
      return { ok: true, mode: "rich" };
    } catch (err) {
      const retryMs = extractRateLimitMs(err);
      if (retryMs !== null) {
        return {
          ok: false,
          mode: "rate_limited",
          retryAfterMs: retryMs,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      console.warn(
        "[tele_bot] sendRichMessageDraft fallback:",
        err instanceof Error ? err.message : String(err),
      );
      // Fallback to text draft
    }
  }

  try {
    const text = (params.fallbackText ?? richMessageToPlainText(params.richMessage)).slice(
      0,
      TELEGRAM_TEXT_MAX_CHARS,
    );
    await api.sendMessageDraft(params.chatId, params.draftId, text, {
      ...threadOpt,
      can_stop: params.canStop ?? true,
      keep_on_stop: params.keepOnStop ?? true,
    });
    return { ok: true, mode: "text" };
  } catch (err) {
    const retryMs = extractRateLimitMs(err);
    if (retryMs !== null) {
      return {
        ok: false,
        mode: "rate_limited",
        retryAfterMs: retryMs,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      ok: false,
      mode: "unsupported",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function sendDocumentBufferSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    threadId?: number;
    filename: string;
    content: Buffer;
    caption?: string;
    disableNotification?: boolean;
  },
): Promise<boolean> {
  try {
    await api.sendDocument(params.chatId, new InputFile(params.content, params.filename), {
      ...(params.threadId && params.threadId > 0 ? { message_thread_id: params.threadId } : {}),
      ...(params.disableNotification ? { disable_notification: true } : {}),
      caption: params.caption?.slice(0, 1024),
    });
    return true;
  } catch {
    return false;
  }
}

export async function sendPhotoBufferSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    threadId?: number;
    filename: string;
    content: Buffer;
    caption?: string;
    disableNotification?: boolean;
  },
): Promise<boolean> {
  try {
    await api.sendPhoto(params.chatId, new InputFile(params.content, params.filename), {
      ...(params.threadId && params.threadId > 0 ? { message_thread_id: params.threadId } : {}),
      ...(params.disableNotification ? { disable_notification: true } : {}),
      caption: params.caption?.slice(0, 1024),
    });
    return true;
  } catch {
    return false;
  }
}

export async function sendWidgetSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    threadId?: number;
    html: string;
    chatData: string;
    caption?: string;
    height?: number;
    allowQueries?: boolean;
  },
): Promise<{ ok: true; message: Message.WidgetMessage } | { ok: false; error: string }> {
  const m = measureWidgetHtml(params.html);
  if (!m.withinHardLimit) {
    return {
      ok: false,
      error: `Widget HTML exceeds Telegram limits (raw=${m.uncompressedBytes}, zlib=${m.compressedBytes})`,
    };
  }
  const dataBytes = Buffer.byteLength(params.chatData, "utf8");
  if (dataBytes > TELEGRAM_WIDGET_MAX_DATA_BYTES) {
    return {
      ok: false,
      error: `Widget chat_data exceeds ${TELEGRAM_WIDGET_MAX_DATA_BYTES} bytes (${dataBytes})`,
    };
  }
  try {
    const message = await api.sendWidget(params.chatId, params.html, {
      ...(params.threadId && params.threadId > 0 ? { message_thread_id: params.threadId } : {}),
      chat_data: params.chatData,
      caption: params.caption?.slice(0, 1024),
      height: params.height,
      allow_queries: params.allowQueries ?? true,
    });
    return { ok: true, message };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function editWidgetDataSafe(
  api: Api<RawApi>,
  params: {
    chatId: number;
    messageId: number;
    chatData: string;
  },
): Promise<boolean> {
  if (Buffer.byteLength(params.chatData, "utf8") > TELEGRAM_WIDGET_MAX_DATA_BYTES) {
    return false;
  }
  try {
    await api.editMessageWidgetData(params.chatId, params.messageId, {
      chat_data: params.chatData,
    });
    return true;
  } catch {
    return false;
  }
}

export async function answerWidgetQuerySafe(
  api: Api<RawApi>,
  widgetQueryId: string,
  data?: unknown,
): Promise<boolean> {
  try {
    const serialized =
      data === undefined
        ? undefined
        : typeof data === "string"
          ? data
          : JSON.stringify(data);
    await api.answerWidgetQuery(widgetQueryId, {
      data: serialized?.slice(0, TELEGRAM_WIDGET_MAX_DATA_BYTES),
    });
    return true;
  } catch {
    return false;
  }
}
