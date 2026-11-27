import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { formatCommandPrompt } from "@yitom/acp-client";
import {
  checkRuntimeAvailability,
  listAllRuntimeEntries,
  resolveRuntimeInfo,
} from "../../acp/runtime-catalog";
import type { SessionManager, SessionRuntimeView } from "../../acp/session-manager";
import { formatRedactedConfigSummary, validateWorkspacePath } from "../../config/loader";
import type { AppConfig } from "../../config/schema";
import type { BotRepository, SessionRecord } from "../../storage/repository";
import {
  answerWidgetQuerySafe,
  buildQuickReplyKeyboard,
  closeSessionTopic,
  createSessionTopic,
  editRichMessageSafe,
  sendRichMessageSafe,
} from "../bot-api-10";
import type { MermaidRenderer } from "../mermaid-renderer";
import type { PermissionUiManager } from "../permissions-ui";
import {
  buildQuotaRichMessage,
  buildStatusRichMessage,
  escapeBasicHtml,
  formatApprovalModeBadge,
} from "../rich-renderer";
import { buildApprovalModeKeyboard, type PanelManager } from "../status-card";
import { ActiveTurnRegistry, TelegramStreamTurn, type StreamLiveDeltaPayload } from "../stream-session";
import { isValidWidgetAction, nextApprovalMode } from "../widget-panel";
import {
  buildConfigMenuPanel,
  buildOptionValuesKeyboard,
  buildRuntimePickerKeyboard,
  buildSessionsListKeyboard,
  buildSlashCommandsKeyboard,
  buildUnifiedModelAndConfigPanel,
  buildWorkspacePickerKeyboard,
  formatWorkspaceListMarkdown,
  ShortTokenRegistry,
} from "./pickers";

interface PendingCustomWorkspacePrompt {
  runtimeId: string;
  expiresAt: number;
}

interface PendingRenamePrompt {
  sessionId: string;
  expiresAt: number;
}

export interface RouterDeps {
  bot: Bot;
  config: AppConfig;
  repo: BotRepository;
  sessionManager: SessionManager;
  panelManager: PanelManager;
  permissionUi: PermissionUiManager;
  turnRegistry: ActiveTurnRegistry;
  mermaidRenderer?: MermaidRenderer | null;
  onLiveDelta?: (payload: StreamLiveDeltaPayload) => void;
  onTurnFinished?: (turnId: string, sessionId: string) => void;
  onSessionsChanged?: (sessionId?: string) => void;
}

export interface BotControllerActions {
  createIsolatedSessionFlow: (params: {
    chatId: number;
    userId?: number;
    currentThreadId: number;
    isPrivateChat: boolean;
    runtimeId: string;
    workspacePath: string;
  }) => Promise<SessionRecord | null>;
  executeAgentTurn: (
    chatId: number,
    inboundThreadId: number,
    sessionId: string,
    promptText: string,
    images?: Array<{ mimeType: string; data: string }>,
    replyToMessageId?: number,
  ) => Promise<void>;
}

function getThreadId(ctx: Context): number {
  const msg = ctx.msg ?? ctx.callbackQuery?.message;
  return msg && "message_thread_id" in msg && typeof msg.message_thread_id === "number"
    ? msg.message_thread_id
    : 0;
}

function getChatId(ctx: Context): number | undefined {
  if (ctx.chat?.id !== undefined) return ctx.chat.id;
  if (ctx.update.widget_query?.chat?.id !== undefined) return ctx.update.widget_query.chat.id;
  if (ctx.update.stopped_message_generation?.chat?.id !== undefined) {
    return ctx.update.stopped_message_generation.chat.id;
  }
  return undefined;
}

function getUserId(ctx: Context): number | undefined {
  return (
    ctx.from?.id ??
    ctx.update.widget_query?.from?.id ??
    ctx.update.stopped_message_generation?.chat?.id
  );
}

export function registerBotHandlers(deps: RouterDeps): BotControllerActions {
  const { bot, config, repo, sessionManager, panelManager, permissionUi, turnRegistry } = deps;
  const tokens = new ShortTokenRegistry();
  const pendingCustomWorkspace = new Map<string, PendingCustomWorkspacePrompt>();
  const pendingRename = new Map<string, PendingRenamePrompt>();
  const allowedSet = new Set(config.telegram.allowedUserIds);

  // Strict allowlist guard on ALL incoming updates
  bot.use(async (ctx, next) => {
    const userId = getUserId(ctx);
    if (!userId || !allowedSet.has(userId)) {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: "⛔ 未授权访问", show_alert: true }).catch(() => undefined);
      } else if (ctx.update.widget_query) {
        await answerWidgetQuerySafe(bot.api, ctx.update.widget_query.id, "⛔ 未授权").catch(() => undefined);
      }
      return;
    }
    await next();
  });

  function setActiveSessionForUser(userId: number | undefined, sessionId: string): void {
    if (!userId) return;
    repo.upsertUserPrefs({ userId, activeSessionId: sessionId });
  }

  /**
   * Smart session resolution:
   * - Inside a Topic (`threadId > 0`): strictly isolated to `(chatId, threadId)`.
   * - In flat All-Messages view (`threadId === 0`): resolves exact threadId=0 session,
   *   or falls back to `user_prefs.activeSessionId`, or the latest non-archived session for this chat.
   */
  async function resolveCurrentSession(ctx: Context): Promise<{
    session: SessionRecord | null;
    viaActiveFallback: boolean;
  }> {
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
  }

  async function requireCurrentSession(ctx: Context): Promise<SessionRecord | null> {
    const { session } = await resolveCurrentSession(ctx);
    if (!session) {
      const chatId = getChatId(ctx);
      if (chatId !== undefined) {
        await sendRichMessageSafe(bot.api, {
          chatId,
          threadId: getThreadId(ctx),
          richMessage: {
            markdown: "尚未创建任何 Agent 会话。请先选择一个运行时新建会话：",
          },
          fallbackPlain: "尚未创建任何 Agent 会话。请发送 /new 创建新会话。",
          preferRich: config.telegram.preferRichMessages,
          replyMarkup: buildRuntimePickerKeyboard(config, tokens, false),
        });
      }
      return null;
    }
    return session;
  }

  function getBotUsername(): string | undefined {
    try {
      return bot.botInfo?.username || undefined;
    } catch {
      return undefined;
    }
  }

  async function createIsolatedSessionFlow(params: {
    chatId: number;
    userId?: number;
    currentThreadId: number;
    isPrivateChat: boolean;
    runtimeId: string;
    workspacePath: string;
  }): Promise<SessionRecord | null> {
    const wsCheck = validateWorkspacePath(params.workspacePath, config);
    if (!wsCheck.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId: params.chatId,
        threadId: params.currentThreadId,
        richMessage: { markdown: `❌ **工作区无效**：${wsCheck.reason}` },
        fallbackPlain: `❌ 工作区无效：${wsCheck.reason}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return null;
    }

    const runtimeInfo = resolveRuntimeInfo(
      params.runtimeId,
      config.runtimes.overrides[params.runtimeId],
    );
    if (!runtimeInfo) {
      await sendRichMessageSafe(bot.api, {
        chatId: params.chatId,
        threadId: params.currentThreadId,
        richMessage: { markdown: `❌ 未知运行时：\`${params.runtimeId}\`` },
        fallbackPlain: `❌ 未知运行时：${params.runtimeId}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return null;
    }

    const wsBase = basename(wsCheck.path) || wsCheck.path;
    const initialTitle = `[${runtimeInfo.name} · ${wsBase}]`;

    let targetThreadId = params.currentThreadId;
    let topicCreated = false;
    let topicError: string | undefined;

    if (config.telegram.enableTopicSidebar && params.isPrivateChat) {
      const topicRes = await createSessionTopic(bot.api, params.chatId, initialTitle);
      if (topicRes.ok) {
        targetThreadId = topicRes.threadId;
        topicCreated = true;
      } else {
        topicError = topicRes.error;
      }
    }

    if (!topicCreated) {
      const existing = repo.getSessionByThread(params.chatId, targetThreadId);
      if (existing) {
        await sessionManager.archiveSession(existing.id);
      }
    }

    const record = repo.createSessionRecord({
      chatId: params.chatId,
      threadId: targetThreadId,
      runtimeId: params.runtimeId,
      workspaceRoot: wsCheck.path,
      title: initialTitle,
      approvalMode: config.session.defaultApprovalMode,
      codeMode: config.runtimes.overrides[params.runtimeId]?.codeMode ?? "off",
      showThinking: config.session.showThinkingDefault,
      showTools: config.session.showToolsDefault,
    });
    setActiveSessionForUser(params.userId ?? params.chatId, record.id);

    const openRes = await sessionManager.openOrRestoreSession(record.id);
    if (!openRes.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId: params.chatId,
        threadId: targetThreadId,
        richMessage: {
          markdown: [
            `⚠️ **会话已创建但初始化连接失败**`,
            `- **运行时**: ${runtimeInfo.name} (\`${params.runtimeId}\`)`,
            `- **工作区**: \`${wsCheck.path}\``,
            `- **原因**: \`${openRes.error.code}\` ${openRes.error.message}`,
            openRes.error.code === "UNAUTHORIZED"
              ? "\n请发送 `/auth` 查看登录指引后，使用 `/panel` 点击「🔄 重连」。"
              : "\n你可以修复环境后直接在此话题发送消息或点击「🔄 重连」。",
          ].join("\n"),
        },
        fallbackPlain: `⚠️ 会话已创建但初始化失败 (${openRes.error.code}): ${openRes.error.message}`,
        preferRich: config.telegram.preferRichMessages,
      });
    }

    await panelManager.sendAndPinControlPanel(record.id);
    await panelManager.syncTopicTitle(record.id);
    deps.onSessionsChanged?.(record.id);

    if (topicCreated && targetThreadId !== params.currentThreadId) {
      const botUsername = getBotUsername();
      const jumpKb = new InlineKeyboard();
      if (botUsername) {
        jumpKb.url("🚀 点击直接进入该话题", `https://t.me/${botUsername}/${targetThreadId}`);
      }
      await sendRichMessageSafe(bot.api, {
        chatId: params.chatId,
        threadId: params.currentThreadId,
        richMessage: {
          markdown: [
            `✅ 已创建并激活隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetThreadId}\``,
            `- 现在无论你在 **该话题内** 还是直接在当前总览界面发消息，都会路由到这个会话。`,
            `- 提示：点击右上角 \`⋮ → 按话题查看\`（View as Topics）可显示左侧多会话侧边栏。`,
          ].join("\n"),
        },
        fallbackPlain: `✅ 已创建并激活隔离会话：${initialTitle} (Topic #${targetThreadId})`,
        preferRich: config.telegram.preferRichMessages,
        replyMarkup: jumpKb.inline_keyboard.length > 0 ? jumpKb : undefined,
      });
    } else if (topicError) {
      await sendRichMessageSafe(bot.api, {
        chatId: params.chatId,
        threadId: targetThreadId,
        richMessage: {
          markdown: `ℹ️ 未能新建私聊话题（\`${topicError}\`），已在当前对话绑定隔离会话。`,
        },
        fallbackPlain: `ℹ️ 未能新建私聊话题 (${topicError})，已在当前对话绑定隔离会话。`,
        preferRich: config.telegram.preferRichMessages,
      });
    }
    return record;
  }

  async function sendModelPicker(chatId: number, threadId: number, view: SessionRuntimeView): Promise<void> {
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
  }

  async function sendConfigCenter(chatId: number, threadId: number, view: SessionRuntimeView): Promise<void> {
    const panel = buildConfigMenuPanel(view, tokens);
    await sendRichMessageSafe(bot.api, {
      chatId,
      threadId,
      richMessage: { markdown: panel.markdown },
      fallbackPlain: panel.plainFallback,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: panel.keyboard,
    });
  }

  async function promptForRename(chatId: number, threadId: number, session: SessionRecord): Promise<void> {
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
  }

  // ── Commands ──

  bot.command(["start", "help"], async (ctx) => {
    const runtimes = listAllRuntimeEntries(config)
      .filter((e) => e.enabled)
      .map((e) => {
        const av = checkRuntimeAvailability(e.info.id, config);
        return `- **${e.info.name}** (\`${e.info.id}\`): ${av?.commandFound ? "已检测到命令" : "未在 PATH 检测到"} · ${av?.authReady ? "凭证就绪" : "待认证"}`;
      })
      .join("\n");

    const md = [
      `# 🤖 ACP 多运行时智能体控制台`,
      `每个私聊话题（Topic）绑定一个完全隔离的 \`(Runtime, Workspace, Session)\`，互不串线。`,
      ``,
      `### 已启用运行时`,
      runtimes,
      ``,
      `### 常用指令`,
      `- \`/new [runtime] [workspace]\` — 新建隔离会话话题`,
      `- \`/panel\` 或 \`/status\` — 弹出/刷新控制面板与实时状态`,
      `- \`/model\` — 一屏切换模型、思考等级（Low/Med/High/Extra）与模式`,
      `- \`/config\` — 动态配置中心（显示开关、Code Mode、审批等）`,
      `- \`/rename [新名字]\` — 重命名当前会话并同步到侧边栏`,
      `- \`/approval\` — 一键切换审批模式（默认：⚡ 全自动）`,
      `- \`/quota\` — 查询当前运行时配额与速率限制`,
      `- \`/cmds\` / \`/run <name> [args]\` — 查看并调用 Agent 原生斜杠命令`,
      `- \`/sessions\` — 查看/切换全部活跃会话与直达话题`,
      `- \`/stop\` — 立即中断当前正在生成的回复`,
      `- \`/auth\` — 查看当前运行时认证状态与登录方法`,
      `- \`/archive\` — 关闭并归档当前话题会话`,
    ].join("\n");

    const startKb = buildRuntimePickerKeyboard(config, tokens, false);
    const webUrl = config.webapp.enabled ? config.webapp.publicUrl.trim() : "";
    if (webUrl.startsWith("https://")) {
      startKb.row().webApp("🖥️ 打开全屏工作台 (Mini App)", webUrl);
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: md },
      fallbackPlain: md.replace(/[#`*]/g, ""),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: startKb,
    });

    if (config.telegram.replyKeyboardQuickBar && ctx.chat.type === "private") {
      await bot.api
        .sendMessage(ctx.chat.id, "⌨️ 已启用底部快捷控制条", {
          ...(getThreadId(ctx) > 0 ? { message_thread_id: getThreadId(ctx) } : {}),
          reply_markup: buildQuickReplyKeyboard(),
          disable_notification: true,
        })
        .catch(() => undefined);
    }
  });

  bot.command("new", async (ctx) => {
    const rawArgs = ctx.match?.trim() ?? "";
    const parts = rawArgs ? rawArgs.split(/\s+/) : [];
    const argRuntime = parts[0];
    const argWorkspace = parts.slice(1).join(" ");

    if (argRuntime && argWorkspace) {
      await createIsolatedSessionFlow({
        chatId: ctx.chat.id,
        userId: ctx.from?.id,
        currentThreadId: getThreadId(ctx),
        isPrivateChat: ctx.chat.type === "private",
        runtimeId: argRuntime,
        workspacePath: argWorkspace,
      });
      return;
    }

    if (argRuntime) {
      const rt = resolveRuntimeInfo(argRuntime, config.runtimes.overrides[argRuntime]);
      if (rt) {
        await sendRichMessageSafe(bot.api, {
          chatId: ctx.chat.id,
          threadId: getThreadId(ctx),
          richMessage: { markdown: formatWorkspaceListMarkdown(config, rt.name) },
          fallbackPlain: `为 ${rt.name} 选择工作区目录`,
          preferRich: config.telegram.preferRichMessages,
          replyMarkup: buildWorkspacePickerKeyboard(config, rt.id, tokens),
        });
        return;
      }
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: "### 🚀 新建隔离会话\n请选择要使用的 Agent 运行时：" },
      fallbackPlain: "🚀 新建隔离会话：请选择要使用的 Agent 运行时",
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildRuntimePickerKeyboard(config, tokens, false),
    });
  });

  bot.command(["panel", "status"], async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;

    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;

    if (ctx.match?.trim() === "raw") {
      const redacted = JSON.stringify(formatRedactedConfigSummary(config), null, 2);
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `\`\`\`json\n${redacted}\n\`\`\`` },
        fallbackPlain: redacted,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    await panelManager.sendAndPinControlPanel(session.id);
    const card = buildStatusRichMessage(view);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: card.richMessage,
      fallbackHtml: card.fallbackHtml,
      fallbackPlain: card.fallbackPlain,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("model", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendModelPicker(ctx.chat.id, getThreadId(ctx), view);
  });

  bot.command("config", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendConfigCenter(ctx.chat.id, getThreadId(ctx), view);
  });

  bot.command("rename", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const newName = ctx.match?.trim() ?? "";
    const threadId = getThreadId(ctx);

    if (!newName) {
      await promptForRename(ctx.chat.id, threadId, session);
      return;
    }

    if (newName.toLowerCase() === "reset") {
      sessionManager.setManualTitle(session.id, null);
      await panelManager.refreshControlPanel(session.id);
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId,
        richMessage: { markdown: "🔄 已解除自定义名称锁定，恢复由 Agent / 首轮对话自动命名。" },
        fallbackPlain: "🔄 已恢复自动命名。",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const updated = sessionManager.setManualTitle(session.id, newName);
    await panelManager.refreshControlPanel(session.id);
    const finalName = updated?.record.customTitle ?? newName;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId,
      richMessage: {
        markdown: `✅ 已重命名当前会话为：**${finalName}**（侧边栏话题标题已同步更新）`,
      },
      fallbackPlain: `✅ 已重命名为：${finalName}`,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command(["approval", "mode"], async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const view = sessionManager.getRuntimeView(session.id)!;
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(view.record.approvalMode)}**\n- **全自动**：所有工具请求自动放行\n- **只读自动**：读/搜索类工具自动放行，写入/执行弹窗确认\n- **全部询问**：每次敏感工具调用都弹出审批按钮`,
      },
      fallbackPlain: `当前审批策略: ${view.record.approvalMode}`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildApprovalModeKeyboard(session.id, view.record.approvalMode),
    });
  });

  bot.command("quota", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const quota = await sessionManager.refreshQuota(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    await panelManager.refreshControlPanel(session.id);

    const card = buildQuotaRichMessage(view.runtimeName, quota, view.capabilities.supportsQuota);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: card.richMessage,
      fallbackHtml: card.fallbackHtml,
      fallbackPlain: card.fallbackPlain,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("stop", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const active = turnRegistry.findBySession(session.id);
    if (active) {
      await active.cancel();
    } else {
      await sessionManager.cancelTurn(session.id);
    }
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: "⏹ 已发送停止信号给当前 Agent 会话。" },
      fallbackPlain: "⏹ 已发送停止信号。",
      preferRich: config.telegram.preferRichMessages,
    });
  });

  bot.command("sessions", async (ctx) => {
    const list = repo.listSessions({ chatId: ctx.chat.id, limit: 25 });
    if (list.length === 0) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: "暂无活跃会话，请发送 `/new` 创建一个。" },
        fallbackPlain: "暂无活跃会话，请发送 /new 创建一个。",
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    const userId = getUserId(ctx);
    const activeId = userId ? repo.getUserPrefs(userId)?.activeSessionId ?? null : null;

    const lines = list.map((s, i) => {
      const v = sessionManager.getRuntimeView(s.id);
      const st = v?.connectionStatus === "connected" ? "🟢" : "⚪";
      const curMark = s.id === activeId ? " `当前默认`" : "";
      const name = s.customTitle || s.agentTitle || s.title;
      return `${i + 1}. ${st} **${name}**${curMark}\n   - 运行时: \`${s.runtimeId}\` · 模型: \`${v?.meta.modelLabel ?? "—"}\` · 思考: \`${v?.meta.thinkingLabel ?? "—"}\`\n   - 工作区: \`${s.workspaceRoot}\` · Topic #${s.threadId}`;
    });

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: `### 📚 活跃会话列表 (${list.length})\n\n${lines.join("\n\n")}` },
      fallbackPlain: lines.join("\n"),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildSessionsListKeyboard(list, activeId, getBotUsername(), tokens),
    });
  });

  bot.command("workspace", async (ctx) => {
    const { session } = await resolveCurrentSession(ctx);
    const runtimeId = session?.runtimeId ?? config.runtimes.defaultRuntime;
    const rt = resolveRuntimeInfo(runtimeId, config.runtimes.overrides[runtimeId]);
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: [
          `### 📁 工作区管理`,
          session ? `- **当前工作区**: \`${session.workspaceRoot}\`` : "- 当前尚未绑定工作区",
          `\n${formatWorkspaceListMarkdown(config, rt?.name ?? runtimeId)}`,
        ].join("\n"),
      },
      fallbackPlain: `当前工作区: ${session?.workspaceRoot ?? "未绑定"}`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildWorkspacePickerKeyboard(config, runtimeId, tokens),
    });
  });

  bot.command("cmds", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.openOrRestoreSession(session.id);
    const view = sessionManager.getRuntimeView(session.id)!;
    if (view.availableCommands.length === 0) {
      await sendRichMessageSafe(bot.api, {
        chatId: ctx.chat.id,
        threadId: getThreadId(ctx),
        richMessage: { markdown: `ℹ️ **${view.runtimeName}** 暂未通告原生斜杠命令。` },
        fallbackPlain: `ℹ️ ${view.runtimeName} 暂未通告原生斜杠命令。`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: {
        markdown: `### ⌨️ ${view.runtimeName} 原生命令\n点击按钮直接触发，或使用 \`/run <command> [args]\` 传参调用：`,
      },
      fallbackPlain: `${view.runtimeName} 原生命令：使用 /run <command> [args] 调用`,
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: buildSlashCommandsKeyboard(session.id, view.availableCommands, tokens),
    });
  });

  bot.command("run", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const raw = ctx.match?.trim() ?? "";
    if (!raw) {
      await ctx.reply("用法：`/run <命令名> [参数]`");
      return;
    }
    const [cmdName, ...rest] = raw.split(/\s+/);
    const promptText = formatCommandPrompt(cmdName.replace(/^\//, ""), rest.join(" ") || undefined);
    await executeAgentTurn(
      ctx.chat.id,
      getThreadId(ctx),
      session.id,
      promptText,
      undefined,
      ctx.msg?.message_id,
    );
  });

  bot.command("auth", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    const avail = checkRuntimeAvailability(session.runtimeId, config);
    const view = sessionManager.getRuntimeView(session.id)!;
    const kb = new InlineKeyboard();
    for (const m of view.capabilities.authMethods) {
      if (m.type !== "terminal") {
        const tok = tokens.put({ kind: "auth_do", sessionId: session.id, methodId: m.id });
        kb.text(`🔑 ${m.name ?? m.id}`, `tok:${tok}`).row();
      }
    }

    const md = [
      `### 🔐 运行时认证诊断 (${view.runtimeName})`,
      `- **命令**: \`${avail?.command ?? session.runtimeId}\` (${avail?.commandFound ? "已找到" : "未找到"})`,
      `- **本地凭证就绪**: ${avail?.authReady ? "✅ 是" : "⚠️ 否"}`,
      avail?.authHint ? `- **指引**: ${avail.authHint}` : "",
      view.capabilities.authMethods.length
        ? `- **ACP 认证方式**: ${view.capabilities.authMethods.map((m) => `\`${m.id}\` (${m.type ?? "interactive"})`).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: md },
      fallbackPlain: md.replace(/[#`*]/g, ""),
      preferRich: config.telegram.preferRichMessages,
      replyMarkup: kb.inline_keyboard.length > 0 ? kb : undefined,
    });
  });

  bot.command("archive", async (ctx) => {
    const session = await requireCurrentSession(ctx);
    if (!session) return;
    await sessionManager.archiveSession(session.id);
    if (session.threadId > 0) {
      await closeSessionTopic(bot.api, session.chatId, session.threadId);
    }
    await sendRichMessageSafe(bot.api, {
      chatId: ctx.chat.id,
      threadId: getThreadId(ctx),
      richMessage: { markdown: `🗄️ 会话 **${session.title}** 已断开进程并归档。` },
      fallbackPlain: `🗄️ 会话 ${session.title} 已归档。`,
      preferRich: config.telegram.preferRichMessages,
    });
  });

  // ── Native Bot API 10.2 Stop Generation Update ──
  bot.on("stopped_message_generation", async (ctx) => {
    const stopped = ctx.update.stopped_message_generation;
    const entry = turnRegistry.findByDraft(stopped.chat.id, stopped.draft_id);
    if (entry) {
      await entry.cancel();
    }
  });

  // ── Native Bot API 10.4 Interactive HTML Widget Query ──
  bot.on("widget_query", async (ctx) => {
    const wq = ctx.update.widget_query;
    const chatId = wq.chat?.id;
    const msgId = wq.message_id;
    const action = wq.data?.trim() ?? "";

    if (!chatId || !msgId) {
      await answerWidgetQuerySafe(bot.api, wq.id, "缺少消息上下文");
      return;
    }

    const sessions = repo.listSessions({ chatId, limit: 100 });
    const session = sessions.find((s) => s.widgetMessageId === msgId);
    if (!session) {
      await answerWidgetQuerySafe(bot.api, wq.id, "会话已归档或不存在");
      return;
    }
    setActiveSessionForUser(wq.from?.id, session.id);

    if (!isValidWidgetAction(action)) {
      await answerWidgetQuerySafe(bot.api, wq.id, `未知操作: ${action}`);
      return;
    }

    switch (action) {
      case "ap:next": {
        const nextMode = nextApprovalMode(session.approvalMode);
        sessionManager.setApprovalMode(session.id, nextMode);
        await panelManager.refreshControlPanel(session.id);
        await answerWidgetQuerySafe(bot.api, wq.id, `已切至 ${formatApprovalModeBadge(nextMode)}`);
        break;
      }
      case "q:ref": {
        await answerWidgetQuerySafe(bot.api, wq.id, "正在刷新配额...");
        await sessionManager.refreshQuota(session.id);
        await panelManager.refreshControlPanel(session.id);
        break;
      }
      case "m:open": {
        await answerWidgetQuerySafe(bot.api, wq.id, "请在下方消息选择模型");
        await sessionManager.openOrRestoreSession(session.id);
        const view = sessionManager.getRuntimeView(session.id)!;
        await sendModelPicker(session.chatId, session.threadId, view);
        break;
      }
      case "c:open": {
        await answerWidgetQuerySafe(bot.api, wq.id, "请在下方消息修改配置");
        await sessionManager.openOrRestoreSession(session.id);
        const view = sessionManager.getRuntimeView(session.id)!;
        await sendConfigCenter(session.chatId, session.threadId, view);
        break;
      }
      case "t:stop": {
        const active = turnRegistry.findBySession(session.id);
        if (active) await active.cancel();
        else await sessionManager.cancelTurn(session.id);
        await panelManager.refreshControlPanel(session.id);
        await answerWidgetQuerySafe(bot.api, wq.id, "已发送停止信号");
        break;
      }
      case "s:reconn": {
        await answerWidgetQuerySafe(bot.api, wq.id, "正在重连 ACP...");
        await sessionManager.reconnectSession(session.id);
        await panelManager.refreshControlPanel(session.id);
        break;
      }
    }
  });

  // ── Inline Keyboard Callback Queries ──
  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const msgId = ctx.callbackQuery.message?.message_id;

    if (data.startsWith("perm:")) {
      const res = permissionUi.handleCallback(data);
      await ctx.answerCallbackQuery({ text: res.answerText ?? "已处理" }).catch(() => undefined);
      return;
    }

    if (data === "new:all_runtimes") {
      await ctx.answerCallbackQuery().catch(() => undefined);
      await ctx
        .editMessageReplyMarkup({
          reply_markup: buildRuntimePickerKeyboard(config, tokens, true),
        })
        .catch(() => undefined);
      return;
    }

    if (data.startsWith("tok:")) {
      const tok = data.slice(4);
      const payload = tokens.get(tok);
      if (!payload) {
        await ctx
          .answerCallbackQuery({ text: "按钮已过期，请重新发送命令", show_alert: true })
          .catch(() => undefined);
        return;
      }

      const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
      const threadId = getThreadId(ctx);
      if (!chatId) return;

      switch (payload.kind) {
        case "new_rt": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          const rt = resolveRuntimeInfo(
            payload.runtimeId,
            config.runtimes.overrides[payload.runtimeId],
          );
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: formatWorkspaceListMarkdown(config, rt?.name ?? payload.runtimeId),
            },
            fallbackPlain: `已选运行时 ${rt?.name ?? payload.runtimeId}，请选择工作区目录`,
            preferRich: config.telegram.preferRichMessages,
            replyMarkup: buildWorkspacePickerKeyboard(config, payload.runtimeId, tokens),
          });
          break;
        }
        case "new_ws": {
          await ctx.answerCallbackQuery({ text: "正在创建会话..." }).catch(() => undefined);
          await createIsolatedSessionFlow({
            chatId,
            userId: ctx.from?.id,
            currentThreadId: threadId,
            isPrivateChat: ctx.chat?.type === "private",
            runtimeId: payload.runtimeId,
            workspacePath: payload.workspacePath,
          });
          break;
        }
        case "new_custom_ws": {
          pendingCustomWorkspace.set(`${chatId}:${threadId}`, {
            runtimeId: payload.runtimeId,
            expiresAt: Date.now() + 5 * 60_000,
          });
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: `✍️ 请直接发送一个本机目录绝对路径（例如 \`/home/tty123/projects/...\`），5 分钟内有效。`,
            },
            fallbackPlain: "请直接发送一个本机目录绝对路径。",
            preferRich: config.telegram.preferRichMessages,
          });
          break;
        }
        case "cfg_open": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          const view = sessionManager.getRuntimeView(payload.sessionId);
          const opt = view?.configOptions.find((o) => o.configId === payload.configId);
          if (!view || !opt) return;
          if (msgId) {
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: {
                markdown: `### 🎛️ ${opt.name}\n当前值：**${opt.currentValue ?? "—"}**`,
              },
              fallbackPlain: `${opt.name}: ${opt.currentValue ?? "—"}`,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: buildOptionValuesKeyboard(payload.sessionId, opt, tokens),
            });
          }
          break;
        }
        case "cfg_set": {
          const res = await sessionManager.setConfigOption(
            payload.sessionId,
            payload.configId,
            payload.value,
          );
          if (!res.ok) {
            await ctx
              .answerCallbackQuery({ text: `❌ ${res.error.message}`, show_alert: true })
              .catch(() => undefined);
            return;
          }
          setActiveSessionForUser(ctx.from?.id, payload.sessionId);
          await ctx.answerCallbackQuery({ text: "✅ 配置已更新" }).catch(() => undefined);
          await panelManager.refreshControlPanel(payload.sessionId);

          if (msgId) {
            const panel =
              payload.panelKind === "unified"
                ? buildUnifiedModelAndConfigPanel(res.value, tokens)
                : buildConfigMenuPanel(res.value, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "auth_do": {
          await ctx.answerCallbackQuery({ text: "正在触发认证..." }).catch(() => undefined);
          const authRes = await sessionManager.authenticate(payload.sessionId, payload.methodId);
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: authRes.ok
                ? "✅ 认证完成！请发送 `/panel` 或点击重连。"
                : `❌ 认证失败：${authRes.error.message}`,
            },
            fallbackPlain: authRes.ok ? "✅ 认证完成！" : `❌ 认证失败：${authRes.error.message}`,
            preferRich: config.telegram.preferRichMessages,
          });
          break;
        }
        case "cmd_run": {
          await ctx.answerCallbackQuery({ text: `执行 /${payload.commandName}` }).catch(() => undefined);
          const promptText = formatCommandPrompt(payload.commandName);
          await executeAgentTurn(chatId, threadId, payload.sessionId, promptText);
          break;
        }
        case "sess_switch": {
          const target = repo.getSessionById(payload.sessionId);
          if (!target || target.archived) {
            await ctx.answerCallbackQuery({ text: "会话不存在或已归档" }).catch(() => undefined);
            return;
          }
          setActiveSessionForUser(ctx.from?.id, target.id);
          await ctx.answerCallbackQuery({ text: `✅ 已切换当前默认会话` }).catch(() => undefined);
          const list = repo.listSessions({ chatId, limit: 25 });
          if (msgId) {
            await ctx
              .editMessageReplyMarkup({
                reply_markup: buildSessionsListKeyboard(list, target.id, getBotUsername(), tokens),
              })
              .catch(() => undefined);
          }
          break;
        }
      }
      return;
    }

    if (data.startsWith("sess:")) {
      const parts = data.split(":");
      const action = parts[1];
      const sessionId = parts[2];
      const arg = parts[3];
      const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
      const threadId = getThreadId(ctx);
      if (!sessionId || !chatId) return;

      setActiveSessionForUser(ctx.from?.id, sessionId);

      switch (action) {
        case "ap_next": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const next = nextApprovalMode(cur.approvalMode);
          sessionManager.setApprovalMode(sessionId, next);
          await panelManager.refreshControlPanel(sessionId);
          await ctx
            .answerCallbackQuery({ text: `已切至 ${formatApprovalModeBadge(next)}` })
            .catch(() => undefined);
          break;
        }
        case "ap_menu": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          await ctx.answerCallbackQuery().catch(() => undefined);
          if (msgId) {
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: {
                markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(cur.approvalMode)}**`,
              },
              fallbackPlain: `当前审批策略: ${cur.approvalMode}`,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: buildApprovalModeKeyboard(sessionId, cur.approvalMode),
            });
          }
          break;
        }
        case "ap_set": {
          if (arg === "auto_all" || arg === "auto_readonly" || arg === "ask") {
            sessionManager.setApprovalMode(sessionId, arg);
            await panelManager.refreshControlPanel(sessionId);
            await ctx
              .answerCallbackQuery({ text: `✅ ${formatApprovalModeBadge(arg)}` })
              .catch(() => undefined);
            if (msgId) {
              await editRichMessageSafe(bot.api, {
                chatId,
                messageId: msgId,
                richMessage: {
                  markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(arg)}**`,
                },
                fallbackPlain: `当前审批策略: ${arg}`,
                preferRich: config.telegram.preferRichMessages,
                replyMarkup: buildApprovalModeKeyboard(sessionId, arg),
              });
            }
          }
          break;
        }
        case "models": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sessionManager.openOrRestoreSession(sessionId);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view) await sendModelPicker(chatId, threadId, view);
          break;
        }
        case "config": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sessionManager.openOrRestoreSession(sessionId);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view) await sendConfigCenter(chatId, threadId, view);
          break;
        }
        case "rename": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          await ctx.answerCallbackQuery({ text: "请在聊天框输入新名称" }).catch(() => undefined);
          await promptForRename(chatId, threadId, cur);
          break;
        }
        case "toggle_think": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const view = sessionManager.setDisplayPreferences(sessionId, {
            showThinking: !cur.showThinking,
          });
          await ctx
            .answerCallbackQuery({
              text: `思考详情：${!cur.showThinking ? "开" : "关（仅状态）"}`,
            })
            .catch(() => undefined);
          await panelManager.refreshControlPanel(sessionId);
          if (view && msgId) {
            const panel = buildConfigMenuPanel(view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "toggle_tools": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const view = sessionManager.setDisplayPreferences(sessionId, {
            showTools: !cur.showTools,
          });
          await ctx
            .answerCallbackQuery({
              text: `工具详情：${!cur.showTools ? "开" : "关（仅状态）"}`,
            })
            .catch(() => undefined);
          await panelManager.refreshControlPanel(sessionId);
          if (view && msgId) {
            const panel = buildConfigMenuPanel(view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "toggle_cm": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const nextCm = cur.codeMode === "on" ? "off" : "on";
          sessionManager.setDisplayPreferences(sessionId, { codeMode: nextCm });
          await ctx
            .answerCallbackQuery({ text: `Code Mode=${nextCm}（重连后生效）` })
            .catch(() => undefined);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view && msgId) {
            const panel = buildConfigMenuPanel(view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "quota": {
          await ctx.answerCallbackQuery({ text: "正在刷新配额..." }).catch(() => undefined);
          await sessionManager.openOrRestoreSession(sessionId);
          const q = await sessionManager.refreshQuota(sessionId);
          await panelManager.refreshControlPanel(sessionId);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view) {
            const card = buildQuotaRichMessage(view.runtimeName, q, view.capabilities.supportsQuota);
            await sendRichMessageSafe(bot.api, {
              chatId,
              threadId,
              richMessage: card.richMessage,
              fallbackHtml: card.fallbackHtml,
              fallbackPlain: card.fallbackPlain,
              preferRich: config.telegram.preferRichMessages,
            });
          }
          break;
        }
        case "stop": {
          const active = turnRegistry.findBySession(sessionId);
          if (active) await active.cancel();
          else await sessionManager.cancelTurn(sessionId);
          await ctx.answerCallbackQuery({ text: "已发送停止信号" }).catch(() => undefined);
          break;
        }
        case "reconn": {
          await ctx.answerCallbackQuery({ text: "正在重连..." }).catch(() => undefined);
          await sessionManager.reconnectSession(sessionId);
          await panelManager.refreshControlPanel(sessionId);
          break;
        }
        case "refresh": {
          await sessionManager.openOrRestoreSession(sessionId);
          await panelManager.refreshControlPanel(sessionId);
          await ctx.answerCallbackQuery({ text: "面板已刷新" }).catch(() => undefined);
          break;
        }
      }
    }
  });

  // ── Inbound Messages -> Isolated ACP Prompt Turns ──
  async function executeAgentTurn(
    chatId: number,
    inboundThreadId: number,
    sessionId: string,
    promptText: string,
    images?: Array<{ mimeType: string; data: string }>,
    replyToMessageId?: number,
  ): Promise<void> {
    const openRes = await sessionManager.openOrRestoreSession(sessionId);
    if (!openRes.ok) {
      await sendRichMessageSafe(bot.api, {
        chatId,
        threadId: inboundThreadId,
        richMessage: {
          markdown: `❌ **无法连接会话**：\`${openRes.error.code}\` ${escapeBasicHtml(openRes.error.message)}`,
        },
        fallbackPlain: `❌ 无法连接会话 (${openRes.error.code}): ${openRes.error.message}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    sessionManager.ensureInitialAutoTitle(sessionId, promptText);
    const view = sessionManager.getRuntimeView(sessionId) ?? openRes.value;
    const deliveryThreadId = view.record.threadId;

    await panelManager.refreshControlPanel(sessionId);

    const streamer = new TelegramStreamTurn({
      api: bot.api,
      config,
      view,
      chatId,
      threadId: deliveryThreadId,
      replyToMessageId: inboundThreadId === deliveryThreadId ? replyToMessageId : undefined,
      registry: turnRegistry,
      onCancelRequested: async () => {
        await sessionManager.cancelTurn(sessionId);
      },
      repo,
      userPrompt: promptText,
      mermaidRenderer: deps.mermaidRenderer,
      onLiveDelta: deps.onLiveDelta,
      onTurnFinished: (turn) => deps.onTurnFinished?.(turn.id, sessionId),
    });

    streamer.start();
    void panelManager.refreshControlPanel(sessionId);
    deps.onSessionsChanged?.(sessionId);

    const promptRes = await sessionManager.sendPrompt(
      sessionId,
      promptText,
      images?.length ? { images } : undefined,
      {
        onEvent: (ev) => streamer.onEvent(ev),
        onAutoApproved: (info) => streamer.onAutoApproved(info),
      },
    );

    if (promptRes.ok) {
      await streamer.finish({ ok: true });
    } else {
      await streamer.finish({
        ok: false,
        error: promptRes.error.message,
        isCancelled: promptRes.error.code === "CANCELLED",
      });
    }

    await panelManager.refreshControlPanel(sessionId);
    deps.onSessionsChanged?.(sessionId);
  }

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
          replyMarkup: buildRuntimePickerKeyboard(config, tokens, false),
        });
        return;
      }
      if (t === "⏹ 停止") {
        const session = await requireCurrentSession(ctx);
        if (!session) return;
        const active = turnRegistry.findBySession(session.id);
        if (active) await active.cancel();
        else await sessionManager.cancelTurn(session.id);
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
        await createIsolatedSessionFlow({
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
        const updated = sessionManager.setManualTitle(pendingRen.sessionId, text.trim());
        await panelManager.refreshControlPanel(pendingRen.sessionId);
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

    if (text.startsWith("/")) {
      return;
    }

    const session = await requireCurrentSession(ctx);
    if (!session) return;

    const images: Array<{ mimeType: string; data: string }> = [];
    const appendedRefs: string[] = [];
    const view = sessionManager.getRuntimeView(session.id);

    if (ctx.message.photo?.length) {
      const largest = ctx.message.photo[ctx.message.photo.length - 1];
      const file = await bot.api.getFile(largest.file_id);
      if (file.file_path) {
        const url = `https://api.telegram.org/file/bot${config.telegram.botToken}/${file.file_path}`;
        const resp = await fetch(url);
        const buf = Buffer.from(await resp.arrayBuffer());
        if (view?.capabilities.supportsImages) {
          images.push({ mimeType: "image/jpeg", data: buf.toString("base64") });
        } else {
          const uploadDir = join(session.workspaceRoot, ".tele_bot_uploads");
          await mkdir(uploadDir, { recursive: true });
          const target = join(uploadDir, `photo-${Date.now()}.jpg`);
          await writeFile(target, buf);
          appendedRefs.push(`[用户上传图片已保存至: ${target}]`);
        }
      }
    }

    if (ctx.message.document) {
      const doc = ctx.message.document;
      const file = await bot.api.getFile(doc.file_id);
      if (file.file_path) {
        const url = `https://api.telegram.org/file/bot${config.telegram.botToken}/${file.file_path}`;
        const resp = await fetch(url);
        const buf = Buffer.from(await resp.arrayBuffer());
        const uploadDir = join(session.workspaceRoot, ".tele_bot_uploads");
        await mkdir(uploadDir, { recursive: true });
        const safeName = (doc.file_name ?? `file-${Date.now()}`).replace(/[/\\]/g, "_");
        const target = join(uploadDir, safeName);
        await writeFile(target, buf);
        appendedRefs.push(`[用户上传文件已保存至: ${target}]`);
      }
    }

    const finalPrompt = [text.trim(), ...appendedRefs].filter(Boolean).join("\n\n");
    if (!finalPrompt && images.length === 0) return;

    await executeAgentTurn(
      chatId,
      threadId,
      session.id,
      finalPrompt || "请查看附图",
      images,
      ctx.message.message_id,
    );
  });

  return {
    createIsolatedSessionFlow,
    executeAgentTurn,
  };
}
