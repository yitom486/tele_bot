import type { AppConfig } from "../config/schema";
import type { SessionRecord, SessionRuntimeSnapshot } from "../domain/models";
import {
  buildQuickWorkspaceEntries,
  formatInitialSessionTitle,
  resolveSessionDisplayTitle,
} from "../domain/rules";
import type {
  CreateIsolatedSessionParams,
  CreateIsolatedSessionResult,
  SessionUseCases,
  UpdateSessionConfigPatch,
} from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelPresenterPort,
  EventBusPort,
  SessionRepositoryPort,
  TerminalPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type {
  BootstrapResponseDto,
  ConnectionStatusDto,
  QuotaInfoDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
} from "../shared/contracts";

function toSessionRuntimeViewDto(view: SessionRuntimeSnapshot): SessionRuntimeViewDto {
  return {
    record: {
      id: view.record.id,
      chatId: view.record.chatId,
      threadId: view.record.threadId,
      runtimeId: view.record.runtimeId,
      workspaceRoot: view.record.workspaceRoot,
      acpSessionId: view.record.acpSessionId,
      title: view.record.title,
      customTitle: view.record.customTitle,
      agentTitle: view.record.agentTitle,
      titleLocked: view.record.titleLocked,
      approvalMode: view.record.approvalMode,
      codeMode: view.record.codeMode,
      showThinking: view.record.showThinking,
      showTools: view.record.showTools,
    },
    runtimeName: view.runtimeName,
    connectionStatus: view.connectionStatus,
    isTurnRunning: view.isTurnRunning,
    capabilities: {
      agentName: view.capabilities.agentName,
      agentVersion: view.capabilities.agentVersion,
      supportsResume: view.capabilities.supportsResume,
      supportsLoad: view.capabilities.supportsLoad,
      supportsImages: view.capabilities.supportsImages,
      supportsCodeMode: view.capabilities.supportsCodeMode,
      supportsModelSwitch: view.capabilities.supportsModelSwitch,
      supportsThinkingSwitch: view.capabilities.supportsThinkingSwitch,
      supportsModeSwitch: view.capabilities.supportsModeSwitch,
      supportsQuota: view.capabilities.supportsQuota,
    },
    configOptions: view.configOptions,
    meta: view.meta,
    quota: view.quota,
    contextUsage: view.contextUsage,
    lastError: view.lastError,
  };
}

export type { CreateIsolatedSessionParams, CreateIsolatedSessionResult };

export interface SessionServiceDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  workspace: WorkspaceFsPort;
  channel?: ChannelPresenterPort;
  terminal?: TerminalPort;
  eventBus: EventBusPort;
}

/**
 * Channel-agnostic session lifecycle & configuration use-cases backed strictly by Hexagonal ports.
 */
export class SessionService implements SessionUseCases {
  constructor(private readonly deps: SessionServiceDeps) {}

  listRuntimeCatalog(): RuntimeEntryDto[] {
    return this.deps.runtime.listRuntimeCatalog();
  }

  listEnrichedSessions(userId: number, limit = 50): SessionSummaryDto[] {
    const activeId = this.deps.repo.getUserPrefs(userId)?.activeSessionId ?? null;
    const sessions = this.deps.repo.listSessions({ ownerUserId: userId, limit });
    return sessions.map((s) => {
      const view = this.deps.runtime.getRuntimeView(s.id);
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
        displayTitle: resolveSessionDisplayTitle(s),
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
        quota: view?.quota ?? null,
        updatedAt: s.updatedAt,
      };
    });
  }

  getBootstrapData(
    user: {
      id: number;
      first_name?: string;
      username?: string;
    },
    options?: { sessionId?: string },
  ): BootstrapResponseDto {
    const sessions = this.listEnrichedSessions(user.id);
    const requested = options?.sessionId
      ? sessions.find((s) => s.id === options.sessionId)?.id
      : undefined;
    const initialSessionId =
      requested ?? sessions.find((s) => s.isActiveDefault)?.id ?? sessions[0]?.id ?? null;

    let initialSessionState: SessionRuntimeViewDto | null = null;
    let initialTurns: BootstrapResponseDto["initialTurns"];
    if (initialSessionId) {
      initialTurns = this.deps.repo.listTurnsBySession(initialSessionId, 30, 0);
      const view = this.deps.runtime.getRuntimeView(initialSessionId);
      initialSessionState = view ? toSessionRuntimeViewDto(view) : null;
    }

    const browseRoots = this.deps.workspace.getBrowseRoots();
    const pinnedWorkspaces = (this.deps.repo.getUserPrefs(user.id)?.pinnedWorkspaces ?? []).filter(
      (p) => this.deps.workspace.directoryExists(p),
    );
    const recentStats = this.deps.repo
      .listRecentWorkspaces(user.id, 12)
      .filter((r) => this.deps.workspace.directoryExists(r.workspaceRoot));
    const recentWorkspaces = buildQuickWorkspaceEntries(pinnedWorkspaces, recentStats);

    return {
      user,
      workspaces: {
        defaultWorkspace: this.deps.config.workspaces.defaultWorkspace,
        presets: this.deps.config.workspaces.presets,
        allowCustomPaths: this.deps.config.workspaces.allowCustomPaths,
        homePath: browseRoots.homePath,
        ...(browseRoots.defaultBrowsePath
          ? { defaultBrowsePath: browseRoots.defaultBrowsePath }
          : {}),
        pinnedWorkspaces,
        recentWorkspaces,
      },
      runtimes: this.listRuntimeCatalog(),
      sessions,
      initialSessionId,
      initialSessionState,
      initialTurns,
    };
  }

  getActiveSessionRecord(sessionId: string): SessionRecord | null {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) return null;
    return session;
  }

  getSessionOwnerId(sessionId: string): number | null {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session) return null;
    return session.ownerUserId ?? session.chatId;
  }

  getLatestChatId(userId?: number): number | null {
    return (
      this.deps.repo.listSessions({
        ...(userId !== undefined ? { ownerUserId: userId } : {}),
        limit: 1,
      })[0]?.chatId ?? null
    );
  }

  setActiveSession(userId: number | undefined, sessionId: string): void {
    if (!userId) return;
    this.deps.repo.upsertUserPrefs({ userId, activeSessionId: sessionId });
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
  }

  async createIsolatedSession(
    params: CreateIsolatedSessionParams,
  ): Promise<CreateIsolatedSessionResult> {
    const { config, repo, runtime, workspace, channel, eventBus } = this.deps;
    const shouldNotify = params.notifyTelegram ?? Boolean(channel);

    const wsCheck = workspace.validateWorkspacePath(params.workspacePath);
    if (!wsCheck.ok) {
      if (shouldNotify && channel) {
        await channel.sendNotice({
          chatId: params.chatId,
          threadId: params.currentThreadId,
          markdown: `❌ **工作区无效**：${wsCheck.reason}`,
          fallbackPlain: `❌ 工作区无效：${wsCheck.reason}`,
        });
      }
      return { ok: false, error: wsCheck.reason };
    }

    const runtimeInfo = runtime.resolveRuntime(params.runtimeId);
    if (!runtimeInfo) {
      if (shouldNotify && channel) {
        await channel.sendNotice({
          chatId: params.chatId,
          threadId: params.currentThreadId,
          markdown: `❌ 未知运行时：\`${params.runtimeId}\``,
          fallbackPlain: `❌ 未知运行时：${params.runtimeId}`,
        });
      }
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const initialTitle = formatInitialSessionTitle(runtimeInfo.name, wsCheck.path);

    const existingInCurrentThread =
      params.currentThreadId > 0 ? repo.getSessionByThread(params.chatId, params.currentThreadId) : null;
    // When invoked from inside an existing unbound Telegram Topic (threadId > 0 with no active session),
    // bind directly to this Topic instead of spawning yet another Topic in the sidebar.
    const shouldBindCurrentUnboundTopic =
      params.currentThreadId > 0 && !existingInCurrentThread;

    let targetThreadId = params.currentThreadId;
    let topicCreated = false;
    let topicError: string | undefined;

    if (shouldBindCurrentUnboundTopic && shouldNotify && channel) {
      await channel.reopenTopic?.(params.chatId, targetThreadId).catch(() => undefined);
    } else if (
      shouldNotify &&
      channel &&
      config.telegram.enableTopicSidebar &&
      params.isPrivateChat
    ) {
      const topicRes = await channel.createTopic(params.chatId, initialTitle);
      if (topicRes.ok) {
        targetThreadId = topicRes.threadId;
        topicCreated = true;
      } else {
        topicError = topicRes.error;
      }
    }

    if (!topicCreated && !shouldBindCurrentUnboundTopic) {
      const existing = repo.getSessionByThread(params.chatId, targetThreadId);
      if (existing) {
        await runtime.archiveSession(existing.id);
      }
    }

    const record = repo.createSessionRecord({
      chatId: params.chatId,
      ownerUserId: params.userId ?? params.chatId,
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

    const openRes = await runtime.openOrRestoreSession(record.id);
    if (!openRes.ok && shouldNotify && channel) {
      await channel.sendNotice({
        chatId: params.chatId,
        threadId: targetThreadId,
        markdown: [
          `⚠️ **会话已创建但初始化连接失败**`,
          `- **运行时**: ${runtimeInfo.name} (\`${params.runtimeId}\`)`,
          `- **工作区**: \`${wsCheck.path}\``,
          `- **原因**: \`${openRes.error.code}\` ${openRes.error.message}`,
          openRes.error.code === "UNAUTHORIZED"
            ? "\n请发送 `/auth` 查看登录指引后，使用 `/panel` 点击「🔄 重连」。"
            : "\n你可以修复环境后直接在此话题发送消息或点击「🔄 重连」。",
        ].join("\n"),
        fallbackPlain: `⚠️ 会话已创建但初始化失败 (${openRes.error.code}): ${openRes.error.message}`,
      });
    }

    if (shouldNotify && channel) {
      await channel.sendAndPinControlPanel(record.id).catch(() => undefined);
      await channel.syncTopicTitle(record.id).catch(() => undefined);

      if (shouldBindCurrentUnboundTopic) {
        await channel.sendNotice({
          chatId: params.chatId,
          threadId: targetThreadId,
          markdown: [
            `✅ 已将当前话题直接绑定到隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetThreadId}\``,
            `- 工作区: \`${wsCheck.path}\``,
            `- 现在可直接在当前话题继续对话。`,
          ].join("\n"),
          fallbackPlain: `✅ 已将当前话题绑定到隔离会话：${initialTitle} (Topic #${targetThreadId})`,
        });
      } else if (topicCreated && targetThreadId !== params.currentThreadId) {
        const botUsername = channel.getBotUsername();
        await channel.sendNotice({
          chatId: params.chatId,
          threadId: params.currentThreadId,
          markdown: [
            `✅ 已创建并激活隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetThreadId}\``,
            `- 现在无论你在 **该话题内** 还是直接在当前总览界面发消息，都会路由到这个会话。`,
            `- 提示：点击右上角 \`⋮ → 按话题查看\`（View as Topics）可显示左侧多会话侧边栏。`,
          ].join("\n"),
          fallbackPlain: `✅ 已创建并激活隔离会话：${initialTitle} (Topic #${targetThreadId})`,
          jumpUrl: botUsername
            ? { label: "🚀 点击直接进入该话题", url: `https://t.me/${botUsername}/${targetThreadId}` }
            : undefined,
        });
      } else if (topicError) {
        await channel.sendNotice({
          chatId: params.chatId,
          threadId: targetThreadId,
          markdown: `ℹ️ 未能新建私聊话题（\`${topicError}\`），已在当前对话绑定隔离会话。`,
          fallbackPlain: `ℹ️ 未能新建私聊话题 (${topicError})，已在当前对话绑定隔离会话。`,
        });
      }
    }

    eventBus.emit({ type: "session.updated", sessionId: record.id });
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
  ): Promise<SessionRuntimeSnapshot | null> {
    if (opts?.connect) {
      await this.deps.runtime.openOrRestoreSession(sessionId);
    }
    return this.deps.runtime.getRuntimeView(sessionId);
  }

  async renameSession(
    sessionId: string,
    customTitle: string | null,
  ): Promise<SessionRuntimeSnapshot | null> {
    const view = this.deps.runtime.setManualTitle(sessionId, customTitle);
    await this.deps.channel?.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return view;
  }

  async updateConfig(
    sessionId: string,
    patch: UpdateSessionConfigPatch,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    if (patch.configId !== undefined && patch.value !== undefined) {
      const res = await this.deps.runtime.setConfigOption(sessionId, patch.configId, patch.value);
      if (!res.ok) {
        return { ok: false, error: res.error.message };
      }
    }

    if (patch.approvalMode) {
      this.deps.runtime.setApprovalMode(sessionId, patch.approvalMode);
    }

    if (
      patch.showThinking !== undefined ||
      patch.showTools !== undefined ||
      patch.codeMode !== undefined
    ) {
      this.deps.runtime.setDisplayPreferences(sessionId, {
        showThinking: patch.showThinking,
        showTools: patch.showTools,
        codeMode: patch.codeMode,
      });
    }

    await this.deps.channel?.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view: this.deps.runtime.getRuntimeView(sessionId) };
  }

  async refreshQuota(sessionId: string): Promise<{
    quota: QuotaInfoDto | null;
    view: SessionRuntimeSnapshot | null;
  }> {
    await this.deps.runtime.openOrRestoreSession(sessionId);
    const quota = await this.deps.runtime.refreshQuota(sessionId);
    await this.deps.channel?.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.quota_updated", sessionId });
    return {
      quota,
      view: this.deps.runtime.getRuntimeView(sessionId),
    };
  }

  async reconnectSession(sessionId: string) {
    const res = await this.deps.runtime.reconnectSession(sessionId);
    await this.deps.channel?.refreshControlPanel(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return {
      ok: res.ok,
      view: this.deps.runtime.getRuntimeView(sessionId),
    };
  }

  async archiveSession(sessionId: string): Promise<SessionRecord | null> {
    const session = this.deps.repo.getSessionById(sessionId);
    this.deps.terminal?.disposeSession(sessionId);
    await this.deps.runtime.archiveSession(sessionId);
    if (this.deps.channel && session && session.threadId > 0) {
      await this.deps.channel.closeTopic(session.chatId, session.threadId).catch(() => undefined);
    }
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return session;
  }
}
