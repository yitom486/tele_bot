import { basename } from "node:path";
import { InlineKeyboard, type Api, type RawApi } from "grammy";
import { checkRuntimeAvailability, listAllRuntimeEntries, resolveRuntimeInfo } from "../acp/runtime-catalog";
import type { SessionManager, SessionRuntimeView } from "../acp/session-manager";
import { validateWorkspacePath } from "../config/loader";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  BootstrapResponseDto,
  ConnectionStatusDto,
  QuotaInfoDto,
  RuntimeEntryDto,
  SessionSummaryDto,
} from "../shared/contracts";
import type { BotRepository, SessionRecord } from "../storage/repository";
import { closeSessionTopic, createSessionTopic, sendRichMessageSafe } from "../telegram/bot-api-10";
import type { PanelManager } from "../telegram/status-card";
import type { AppEventBus } from "./event-bus";

export interface SessionServiceDeps {
  botApi?: Api<RawApi>;
  config: AppConfig;
  repo: BotRepository;
  sessionManager: SessionManager;
  panelManager: PanelManager;
  eventBus: AppEventBus;
  getBotUsername?: () => string | undefined;
}

export interface CreateIsolatedSessionParams {
  chatId: number;
  userId?: number;
  currentThreadId: number;
  isPrivateChat: boolean;
  runtimeId: string;
  workspacePath: string;
  notifyTelegram?: boolean;
}

export type CreateIsolatedSessionResult =
  | {
      ok: true;
      record: SessionRecord;
      targetThreadId: number;
      topicCreated: boolean;
      topicError?: string;
      openError?: { code: string; message: string };
    }
  | { ok: false; error: string };

/**
 * Channel-agnostic session lifecycle & configuration use-cases shared across Telegram handlers and Hono REST routes.
 */
export class SessionService {
  constructor(private readonly deps: SessionServiceDeps) {}

  listRuntimeCatalog(): RuntimeEntryDto[] {
    return listAllRuntimeEntries(this.deps.config).map((e) => {
      const av = checkRuntimeAvailability(e.info.id, this.deps.config);
      return {
        id: e.info.id,
        name: e.info.name,
        description: e.info.description,
        enabled: e.enabled,
        isDefault: e.isDefault,
        commandFound: av?.commandFound ?? false,
        authReady: av?.authReady ?? false,
      };
    });
  }

  listEnrichedSessions(userId: number, limit = 50): SessionSummaryDto[] {
    const activeId = this.deps.repo.getUserPrefs(userId)?.activeSessionId ?? null;
    const sessions = this.deps.repo.listSessions({ limit });
    return sessions.map((s) => {
      const view = this.deps.sessionManager.getRuntimeView(s.id);
      return {
        id: s.id,
        chatId: s.chatId,
        threadId: s.threadId,
        runtimeId: s.runtimeId,
        runtimeName: view?.runtimeName ?? s.runtimeId,
        workspaceRoot: s.workspaceRoot,
        acpSessionId: s.acpSessionId,
        title: s.title,
        customTitle: s.customTitle,
        agentTitle: s.agentTitle,
        displayTitle: s.customTitle || s.agentTitle || s.title,
        isActiveDefault: s.id === activeId,
        approvalMode: s.approvalMode,
        codeMode: s.codeMode,
        showThinking: s.showThinking,
        showTools: s.showTools,
        connectionStatus: (view?.connectionStatus ?? "idle") as ConnectionStatusDto,
        isTurnRunning: view?.isTurnRunning ?? false,
        modelLabel: view?.meta.modelLabel ?? "—",
        thinkingLabel: view?.meta.thinkingLabel ?? "—",
        modeLabel: view?.meta.modeLabel ?? "—",
        contextUsage: view?.contextUsage ?? null,
        quota: (view?.quota as QuotaInfoDto | null) ?? null,
        updatedAt: s.updatedAt,
      };
    });
  }

  getBootstrapData(user: { id: number; first_name?: string; username?: string }): BootstrapResponseDto {
    return {
      user,
      workspaces: {
        defaultWorkspace: this.deps.config.workspaces.defaultWorkspace,
        presets: this.deps.config.workspaces.presets,
        allowCustomPaths: this.deps.config.workspaces.allowCustomPaths,
      },
      runtimes: this.listRuntimeCatalog(),
      sessions: this.listEnrichedSessions(user.id),
    };
  }

  setActiveSession(userId: number | undefined, sessionId: string): void {
    if (!userId) return;
    this.deps.repo.upsertUserPrefs({ userId, activeSessionId: sessionId });
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
  }

  async createIsolatedSession(
    params: CreateIsolatedSessionParams,
  ): Promise<CreateIsolatedSessionResult> {
    const { config, repo, sessionManager, panelManager, botApi } = this.deps;
    const shouldNotify = params.notifyTelegram ?? Boolean(botApi);

    const wsCheck = validateWorkspacePath(params.workspacePath, config);
    if (!wsCheck.ok) {
      if (shouldNotify && botApi) {
        await sendRichMessageSafe(botApi, {
          chatId: params.chatId,
          threadId: params.currentThreadId,
          richMessage: { markdown: `❌ **工作区无效**：${wsCheck.reason}` },
          fallbackPlain: `❌ 工作区无效：${wsCheck.reason}`,
          preferRich: config.telegram.preferRichMessages,
        });
      }
      return { ok: false, error: wsCheck.reason };
    }

    const runtimeInfo = resolveRuntimeInfo(
      params.runtimeId,
      config.runtimes.overrides[params.runtimeId],
    );
    if (!runtimeInfo) {
      if (shouldNotify && botApi) {
        await sendRichMessageSafe(botApi, {
          chatId: params.chatId,
          threadId: params.currentThreadId,
          richMessage: { markdown: `❌ 未知运行时：\`${params.runtimeId}\`` },
          fallbackPlain: `❌ 未知运行时：${params.runtimeId}`,
          preferRich: config.telegram.preferRichMessages,
        });
      }
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const wsBase = basename(wsCheck.path) || wsCheck.path;
    const initialTitle = `[${runtimeInfo.name} · ${wsBase}]`;

    let targetThreadId = params.currentThreadId;
    let topicCreated = false;
    let topicError: string | undefined;

    if (shouldNotify && botApi && config.telegram.enableTopicSidebar && params.isPrivateChat) {
      const topicRes = await createSessionTopic(botApi, params.chatId, initialTitle);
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
    repo.upsertUserPrefs({ userId: params.userId ?? params.chatId, activeSessionId: record.id });

    const openRes = await sessionManager.openOrRestoreSession(record.id);
    if (!openRes.ok && shouldNotify && botApi) {
      await sendRichMessageSafe(botApi, {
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

    if (shouldNotify && botApi) {
      await panelManager.sendAndPinControlPanel(record.id).catch(() => undefined);
      await panelManager.syncTopicTitle(record.id).catch(() => undefined);

      if (topicCreated && targetThreadId !== params.currentThreadId) {
        const botUsername = this.deps.getBotUsername?.();
        const jumpKb = new InlineKeyboard();
        if (botUsername) {
          jumpKb.url("🚀 点击直接进入该话题", `https://t.me/${botUsername}/${targetThreadId}`);
        }
        await sendRichMessageSafe(botApi, {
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
        await sendRichMessageSafe(botApi, {
          chatId: params.chatId,
          threadId: targetThreadId,
          richMessage: {
            markdown: `ℹ️ 未能新建私聊话题（\`${topicError}\`），已在当前对话绑定隔离会话。`,
          },
          fallbackPlain: `ℹ️ 未能新建私聊话题 (${topicError})，已在当前对话绑定隔离会话。`,
          preferRich: config.telegram.preferRichMessages,
        });
      }
    }

    this.deps.eventBus.emit({ type: "session.updated", sessionId: record.id });
    return {
      ok: true,
      record,
      targetThreadId,
      topicCreated,
      topicError,
      openError: openRes.ok ? undefined : { code: openRes.error.code, message: openRes.error.message },
    };
  }

  async getSessionState(
    sessionId: string,
    opts?: { connect?: boolean },
  ): Promise<SessionRuntimeView | null> {
    if (opts?.connect) {
      await this.deps.sessionManager.openOrRestoreSession(sessionId);
    }
    return this.deps.sessionManager.getRuntimeView(sessionId);
  }

  async renameSession(
    sessionId: string,
    customTitle: string | null,
  ): Promise<SessionRuntimeView | null> {
    const view = this.deps.sessionManager.setManualTitle(sessionId, customTitle);
    await this.deps.panelManager.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return view;
  }

  async updateConfig(
    sessionId: string,
    patch: {
      configId?: string;
      value?: string | boolean;
      approvalMode?: ApprovalMode;
      showThinking?: boolean;
      showTools?: boolean;
      codeMode?: CodeModeSetting;
    },
  ): Promise<{ ok: true; view: SessionRuntimeView | null } | { ok: false; error: string }> {
    if (patch.configId !== undefined && patch.value !== undefined) {
      const res = await this.deps.sessionManager.setConfigOption(
        sessionId,
        patch.configId,
        patch.value,
      );
      if (!res.ok) {
        return { ok: false, error: res.error.message };
      }
    }

    if (patch.approvalMode) {
      this.deps.sessionManager.setApprovalMode(sessionId, patch.approvalMode);
    }

    if (
      patch.showThinking !== undefined ||
      patch.showTools !== undefined ||
      patch.codeMode !== undefined
    ) {
      this.deps.sessionManager.setDisplayPreferences(sessionId, {
        showThinking: patch.showThinking,
        showTools: patch.showTools,
        codeMode: patch.codeMode,
      });
    }

    await this.deps.panelManager.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view: this.deps.sessionManager.getRuntimeView(sessionId) };
  }

  async refreshQuota(sessionId: string) {
    await this.deps.sessionManager.openOrRestoreSession(sessionId);
    const quota = await this.deps.sessionManager.refreshQuota(sessionId);
    await this.deps.panelManager.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.quota_updated", sessionId });
    return {
      quota,
      view: this.deps.sessionManager.getRuntimeView(sessionId),
    };
  }

  async reconnectSession(sessionId: string) {
    const res = await this.deps.sessionManager.reconnectSession(sessionId);
    await this.deps.panelManager.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return {
      ok: res.ok,
      view: this.deps.sessionManager.getRuntimeView(sessionId),
    };
  }

  async archiveSession(sessionId: string): Promise<SessionRecord | null> {
    const session = this.deps.repo.getSessionById(sessionId);
    await this.deps.sessionManager.archiveSession(sessionId);
    if (this.deps.botApi && session && session.threadId > 0) {
      await closeSessionTopic(this.deps.botApi, session.chatId, session.threadId).catch(() => undefined);
    }
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return session;
  }
}
