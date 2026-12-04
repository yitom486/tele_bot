import type { Bot, Context } from "grammy";
import type { SessionRuntimeSnapshot } from "../../domain/models";
import type { ExecuteTurnParams, SessionUseCases, TurnUseCases } from "../../ports/inbound";
import type { AgentRuntimePort, EventBusPort } from "../../ports/outbound";
import type { AppConfig } from "../../config/schema";
import type { BotRepository, SessionRecord } from "../../storage/repository";
import { sendRichMessageSafe } from "../bot-api-10";
import {
  buildConfigMenuPanel,
  buildRuntimePickerKeyboard,
  buildUnifiedModelAndConfigPanel,
  ShortTokenRegistry,
} from "../commands/pickers";
import type { PermissionUiManager } from "../permissions-ui";
import type { PanelManager } from "../status-card";
import type { ActiveTurnRegistry } from "../stream-session";

export interface PendingCustomWorkspacePrompt {
  runtimeId: string;
  expiresAt: number;
}

export interface PendingRenamePrompt {
  sessionId: string;
  expiresAt: number;
}

export interface RouterDeps {
  bot: Bot;
  config: AppConfig;
  repo: BotRepository;
  sessionManager: AgentRuntimePort;
  sessionService: SessionUseCases;
  turnService: TurnUseCases;
  panelManager: PanelManager;
  permissionUi: PermissionUiManager;
  turnRegistry: ActiveTurnRegistry;
  eventBus: EventBusPort;
}

export interface TelegramHandlerContext {
  deps: RouterDeps;
  tokens: ShortTokenRegistry;
  pendingCustomWorkspace: Map<string, PendingCustomWorkspacePrompt>;
  pendingRename: Map<string, PendingRenamePrompt>;
  getThreadId: (ctx: Context) => number;
  getChatId: (ctx: Context) => number | undefined;
  getUserId: (ctx: Context) => number | undefined;
  getBotUsername: () => string | undefined;
  setActiveSessionForUser: (userId: number | undefined, sessionId: string) => void;
  resolveCurrentSession: (ctx: Context) => Promise<{
    session: SessionRecord | null;
    viaActiveFallback: boolean;
  }>;
  requireCurrentSession: (ctx: Context) => Promise<SessionRecord | null>;
  sendModelPicker: (chatId: number, threadId: number, view: SessionRuntimeSnapshot) => Promise<void>;
  sendConfigCenter: (chatId: number, threadId: number, view: SessionRuntimeSnapshot) => Promise<void>;
  promptForRename: (chatId: number, threadId: number, session: SessionRecord) => Promise<void>;
  dispatchTurn: (params: ExecuteTurnParams) => void;
}

export function createTelegramHandlerContext(deps: RouterDeps): TelegramHandlerContext {
  const { bot, config, repo, sessionManager, sessionService } = deps;
  const tokens = new ShortTokenRegistry();
  const pendingCustomWorkspace = new Map<string, PendingCustomWorkspacePrompt>();
  const pendingRename = new Map<string, PendingRenamePrompt>();

  const getThreadId = (ctx: Context): number => {
    const msg = ctx.msg ?? ctx.callbackQuery?.message;
    return msg && "message_thread_id" in msg && typeof msg.message_thread_id === "number"
      ? msg.message_thread_id
      : 0;
  };

  const getChatId = (ctx: Context): number | undefined => {
    if (ctx.chat?.id !== undefined) return ctx.chat.id;
    if (ctx.update.widget_query?.chat?.id !== undefined) return ctx.update.widget_query.chat.id;
    if (ctx.update.stopped_message_generation?.chat?.id !== undefined) {
      return ctx.update.stopped_message_generation.chat.id;
    }
    return undefined;
  };

  const getUserId = (ctx: Context): number | undefined => {
    return (
      ctx.from?.id ??
      ctx.update.widget_query?.from?.id ??
      ctx.update.stopped_message_generation?.chat?.id
    );
  };

  const getBotUsername = (): string | undefined => {
    try {
      return bot.botInfo?.username || undefined;
    } catch {
      return undefined;
    }
  };

  const setActiveSessionForUser = (userId: number | undefined, sessionId: string): void => {
    sessionService.setActiveSession(userId, sessionId);
  };

  /**
   * Smart session resolution:
   * - Inside a Topic (`threadId > 0`): strictly isolated to `(chatId, threadId)`.
   * - In flat All-Messages view (`threadId === 0`): resolves exact threadId=0 session,
   *   or falls back to `user_prefs.activeSessionId`, or the latest non-archived session for this chat.
   */
  const resolveCurrentSession = async (
    ctx: Context,
  ): Promise<{ session: SessionRecord | null; viaActiveFallback: boolean }> => {
    const chatId = getChatId(ctx);
    if (chatId === undefined) return { session: null, viaActiveFallback: false };
    const threadId = getThreadId(ctx);
    const userId = getUserId(ctx);

    const exact = repo.getSessionByThread(chatId, threadId);
    if (exact) {
      setActiveSessionForUser(userId, exact.id);
      return { session: exact, viaActiveFallback: false };
    }

    if (threadId === 0) {
      if (userId) {
        const prefs = repo.getUserPrefs(userId);
        if (prefs?.activeSessionId) {
          const active = repo.getSessionById(prefs.activeSessionId);
          if (active && !active.archived && active.chatId === chatId) {
            return { session: active, viaActiveFallback: true };
          }
        }
      }
      const latest = repo.listSessions({ chatId, limit: 1 })[0] ?? null;
      if (latest) {
        setActiveSessionForUser(userId, latest.id);
        return { session: latest, viaActiveFallback: true };
      }
    }

    return { session: null, viaActiveFallback: false };
  };

  const requireCurrentSession = async (ctx: Context): Promise<SessionRecord | null> => {
    const { session } = await resolveCurrentSession(ctx);
    if (!session) {
      const chatId = getChatId(ctx);
      const threadId = getThreadId(ctx);
      if (chatId !== undefined) {
        const promptMd =
          threadId > 0
            ? "当前话题尚未绑定活跃会话（可能已归档或尚未初始化）。请选择运行时与工作区，确认后将**直接绑定到当前话题**："
            : "尚未创建任何 Agent 会话。请先选择一个运行时新建会话：";
        const promptPlain =
          threadId > 0
            ? "当前话题尚未绑定活跃会话，请选择运行时与工作区以直接绑定到当前话题（或发送 /new）。"
            : "尚未创建任何 Agent 会话。请发送 /new 创建新会话。";
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId,
          richMessage: {
            markdown: promptMd,
          },
          fallbackPlain: promptPlain,
          preferRich: config.telegram.preferRichMessages,
          replyMarkup: buildRuntimePickerKeyboard(sessionManager.listRuntimeCatalog(), tokens, false),
        });
      }
      return null;
    }
    return session;
  };

  const sendModelPicker = async (
    chatId: number,
    threadId: number,
    view: SessionRuntimeSnapshot,
  ): Promise<void> => {
    if (!view.meta.modelOption?.options?.length) {
      await sendRichMessageSafe(bot.api, {
        chatId,
        threadId,
        richMessage: {
          markdown: `ℹ️ **${view.runtimeName}** 当前未在 ACP \`configOptions\` 中暴露可选模型列表（当前显示：\`${view.meta.modelLabel}\`）。`,
        },
        fallbackPlain: `ℹ️ ${view.runtimeName} 当前未暴露可选模型列表。`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const panel = buildUnifiedModelAndConfigPanel(view, tokens);
    await sendRichMessageSafe(bot.api, {
      chatId,
      threadId,
      richMessage: { markdown: panel.markdown },
      fallbackPlain: panel.plainFallback,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: panel.keyboard,
    });
  };

  const sendConfigCenter = async (
    chatId: number,
    threadId: number,
    view: SessionRuntimeSnapshot,
  ): Promise<void> => {
    const panel = buildConfigMenuPanel(view, tokens);
    await sendRichMessageSafe(bot.api, {
      chatId,
      threadId,
      richMessage: { markdown: panel.markdown },
      fallbackPlain: panel.plainFallback,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: panel.keyboard,
    });
  };

  const promptForRename = async (
    chatId: number,
    threadId: number,
    session: SessionRecord,
  ): Promise<void> => {
    pendingRename.set(`${chatId}:${threadId}`, {
      sessionId: session.id,
      expiresAt: Date.now() + 5 * 60_000,
    });
    const currentName = session.customTitle || session.agentTitle || "未命名";
    await sendRichMessageSafe(bot.api, {
      chatId,
      threadId,
      richMessage: {
        markdown: [
          `✏️ **重命名会话**`,
          `- 当前名称：**${currentName}**`,
          `- 请直接回复新的会话名称（5 分钟内有效）；或发送 \`/rename reset\` 恢复自动命名。`,
        ].join("\n"),
      },
      fallbackPlain: `✏️ 请直接发送新的会话名称（当前：${currentName}）。`,
      preferRich: config.telegram.preferRichMessages,
    });
  };

  return {
    deps,
    tokens,
    pendingCustomWorkspace,
    pendingRename,
    getThreadId,
    getChatId,
    getUserId,
    getBotUsername,
    setActiveSessionForUser,
    resolveCurrentSession,
    requireCurrentSession,
    sendModelPicker,
    sendConfigCenter,
    promptForRename,
    dispatchTurn: (params: ExecuteTurnParams) => {
      // Never await long-running ACP turns inside grammY sequential getUpdates handlers,
      // otherwise /stop, stopped_message_generation, and permission callbacks would queue or deadlock.
      void deps.turnService.executeTurn(params).catch((err) => {
        console.error("[tele_bot] Background turn dispatch error:", err);
        const msg = err instanceof Error ? err.message : String(err);
        if (params.chatId !== undefined) {
          void sendRichMessageSafe(bot.api, {
            chatId: params.chatId,
            threadId: params.inboundThreadId,
            richMessage: { markdown: `❌ **执行异常**：\`${msg.replace(/`/g, "'")}\`` },
            fallbackPlain: `❌ 执行异常：${msg}`,
            preferRich: config.telegram.preferRichMessages,
          }).catch(() => undefined);
        }
      });
    },
  };
}
