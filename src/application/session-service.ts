import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config/schema";
import type {
  ChannelId,
  ExternalChatId,
  ExternalThreadId,
  PrincipalId,
  SessionRecord,
  SessionRuntimeSnapshot,
} from "../domain/models";
import {
  buildQuickWorkspaceEntries,
  formatInitialSessionTitle,
  formatPrincipalId,
  normalizePrincipalId,
  parsePrincipalId,
  resolveSessionDisplayTitle,
  sessionToChannelTarget,
  toLegacyNumericId,
} from "../domain/rules";
import type {
  BootstrapUserInput,
  CreateIsolatedSessionParams,
  CreateIsolatedSessionResult,
  SessionUseCases,
  UpdateSessionConfigPatch,
} from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelRegistryPort,
  EventBusPort,
  SessionRepositoryPort,
  TerminalPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type {
  BootstrapResponseDto,
  ConnectionStatusDto,
  QueuedPromptDto,
  QuotaInfoDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
  ToolTraceItemDto,
  TurnRecordDto,
} from "../shared/contracts";
import { toQueuedPromptDto } from "./turn-service";

export const INITIAL_BOOTSTRAP_TURN_LIMIT = 8;
export const BOOTSTRAP_TOOL_DETAIL_MAX_CHARS = 1200;

export function compactTurnForBootstrap(
  turn: TurnRecordDto,
  maxToolDetailChars = BOOTSTRAP_TOOL_DETAIL_MAX_CHARS,
): TurnRecordDto {
  if (!turn.toolsJson || turn.toolsJson.length <= maxToolDetailChars) {
    return turn;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(turn.toolsJson);
  } catch {
    return turn;
  }
  if (!Array.isArray(parsed)) return turn;

  let changed = false;
  const compacted = (parsed as ToolTraceItemDto[]).map((item) => {
    if (item && typeof item.detail === "string" && item.detail.length > maxToolDetailChars) {
      changed = true;
      return {
        ...item,
        detail: `${item.detail.slice(0, maxToolDetailChars)}\n… (已折叠，完整内容请查看回合详情)`,
      };
    }
    return item;
  });

  return changed ? { ...turn, toolsJson: JSON.stringify(compacted) } : turn;
}

function toSessionRuntimeViewDto(view: SessionRuntimeSnapshot): SessionRuntimeViewDto {
  return {
    record: {
      id: view.record.id,
      channel: view.record.channel,
      externalChatId: view.record.externalChatId,
      externalThreadId: view.record.externalThreadId,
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
      supportsSlashCommands: Boolean(
        view.capabilities.supportsSlashCommands ?? view.availableCommands.length > 0,
      ),
      supportsQuota: view.capabilities.supportsQuota,
    },
    configOptions: view.configOptions,
    meta: view.meta,
    availableCommands: view.availableCommands,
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
  channels?: ChannelRegistryPort;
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

  listEnrichedSessions(userId: PrincipalId | number, limit = 50): SessionSummaryDto[] {
    const principalId = normalizePrincipalId(userId);
    const activeId = this.deps.repo.getUserPrefs(principalId)?.activeSessionId ?? null;
    const sessions = this.deps.repo.listSessions({ ownerPrincipalId: principalId, limit });
    return sessions.map((s) => {
      const view = this.deps.runtime.getRuntimeView(s.id);
      return {
        id: s.id,
        channel: s.channel,
        externalChatId: s.externalChatId,
        externalThreadId: s.externalThreadId,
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
    user: BootstrapUserInput,
    options?: { sessionId?: string },
  ): BootstrapResponseDto {
    const principalId = user.principalId
      ? normalizePrincipalId(user.principalId, user.channel ?? "telegram")
      : formatPrincipalId(user.channel ?? "telegram", user.id);
    const parsedPrincipal = parsePrincipalId(principalId);
    const sessions = this.listEnrichedSessions(principalId);
    const requested = options?.sessionId
      ? sessions.find((s) => s.id === options.sessionId)?.id
      : undefined;
    const initialSessionId =
      requested ?? sessions.find((s) => s.isActiveDefault)?.id ?? sessions[0]?.id ?? null;

    let initialSessionState: SessionRuntimeViewDto | null = null;
    let initialTurns: BootstrapResponseDto["initialTurns"];
    let initialHasMoreTurns = false;
    let initialQueuedPrompts: QueuedPromptDto[] | undefined;
    if (initialSessionId) {
      const fetchedTurns = this.deps.repo.listTurnsBySession(
        initialSessionId,
        INITIAL_BOOTSTRAP_TURN_LIMIT + 1,
        0,
      );
      initialHasMoreTurns = fetchedTurns.length > INITIAL_BOOTSTRAP_TURN_LIMIT;
      initialTurns = fetchedTurns
        .slice(0, INITIAL_BOOTSTRAP_TURN_LIMIT)
        .map((t) => compactTurnForBootstrap(t));
      initialQueuedPrompts = this.deps.repo.listPendingPrompts(initialSessionId).map(toQueuedPromptDto);
      const view = this.deps.runtime.getRuntimeView(initialSessionId);
      initialSessionState = view ? toSessionRuntimeViewDto(view) : null;
    }

    const browseRoots = this.deps.workspace.getBrowseRoots();
    const pinnedWorkspaces = (this.deps.repo.getUserPrefs(principalId)?.pinnedWorkspaces ?? []).filter(
      (p) => this.deps.workspace.directoryExists(p),
    );
    const recentStats = this.deps.repo
      .listRecentWorkspaces(principalId, 12)
      .filter((r) => this.deps.workspace.directoryExists(r.workspaceRoot));
    const recentWorkspaces = buildQuickWorkspaceEntries(pinnedWorkspaces, recentStats);

    return {
      user: {
        id: user.id,
        principalId,
        channel: user.channel ?? parsedPrincipal.channel,
        externalUserId:
          "externalUserId" in user && user.externalUserId
            ? user.externalUserId
            : parsedPrincipal.externalUserId,
        displayName:
          "displayName" in user && user.displayName
            ? user.displayName
            : user.first_name ?? user.username,
        first_name: user.first_name,
        username: user.username,
      },
      workspaces: {
        defaultWorkspace: this.deps.config.workspaces.defaultWorkspace,
        presets: this.deps.config.workspaces.presets,
        allowCustomPaths: this.deps.config.workspaces.allowCustomPaths,
        homePath: browseRoots.homePath,
        defaultBrowsePath: browseRoots.defaultBrowsePath,
        pinnedWorkspaces,
        recentWorkspaces,
      },
      runtimes: this.listRuntimeCatalog(),
      sessions,
      initialSessionId,
      initialSessionState,
      initialTurns,
      initialHasMoreTurns,
      ...(initialQueuedPrompts !== undefined ? { initialQueuedPrompts } : {}),
    };
  }

  getActiveSessionRecord(sessionId: string): SessionRecord | null {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) return null;
    return session;
  }

  getSessionOwnerPrincipal(sessionId: string): PrincipalId | null {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session) return null;
    return session.ownerPrincipalId || formatPrincipalId(session.channel, session.ownerUserId);
  }

  getSessionOwnerId(sessionId: string): number | null {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session) return null;
    return session.ownerUserId ?? session.chatId;
  }

  getLatestExternalChatId(
    userId: PrincipalId | number,
    channel?: ChannelId,
  ): { channel: ChannelId; externalChatId: ExternalChatId } | null {
    const principalId = normalizePrincipalId(userId, channel ?? "telegram");
    const sessions = this.deps.repo.listSessions({
      ...(channel ? { channel } : {}),
      ownerPrincipalId: principalId,
      limit: 1,
    });
    const first = sessions[0];
    if (!first) return null;
    return {
      channel: first.channel,
      externalChatId: first.externalChatId || String(first.chatId),
    };
  }

  getLatestChatId(userId?: PrincipalId | number): number | null {
    const principalId = userId !== undefined ? normalizePrincipalId(userId) : undefined;
    return (
      this.deps.repo.listSessions({
        ...(principalId !== undefined ? { ownerPrincipalId: principalId } : {}),
        limit: 1,
      })[0]?.chatId ?? null
    );
  }

  setActiveSession(userId: PrincipalId | number | undefined, sessionId: string): void {
    if (userId === undefined) return;
    const principalId = normalizePrincipalId(userId);
    this.deps.repo.upsertUserPrefs({ principalId, activeSessionId: sessionId });
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
  }

  async createIsolatedSession(
    params: CreateIsolatedSessionParams,
  ): Promise<CreateIsolatedSessionResult> {
    const { config, repo, runtime, workspace, channels, eventBus } = this.deps;

    const channelId: ChannelId = params.channel ?? "telegram";
    const externalChatId: ExternalChatId = params.externalChatId ?? String(params.chatId ?? 0);
    const currentExternalThreadId: ExternalThreadId =
      params.currentExternalThreadId !== undefined
        ? params.currentExternalThreadId
        : channelId === "telegram"
          ? String(params.currentThreadId ?? 0)
          : "";
    const ownerPrincipalId: PrincipalId = params.ownerPrincipalId
      ? normalizePrincipalId(params.ownerPrincipalId, channelId)
      : params.userId !== undefined
        ? formatPrincipalId(channelId, params.userId)
        : formatPrincipalId(channelId, externalChatId);

    const channel = channels?.get(channelId);
    const shouldNotify = params.notifyChannel ?? params.notifyTelegram ?? Boolean(channel);

    const currentTarget = {
      channel: channelId,
      chatId: externalChatId,
      threadId: currentExternalThreadId,
      legacyChatId: params.chatId ?? toLegacyNumericId(externalChatId),
      legacyThreadId: params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId),
    };

    const wsCheck = workspace.validateWorkspacePath(params.workspacePath);
    if (!wsCheck.ok) {
      if (shouldNotify && channel) {
        await channel.sendNotice({
          target: currentTarget,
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
          target: currentTarget,
          markdown: `❌ 未知运行时：\`${params.runtimeId}\``,
          fallbackPlain: `❌ 未知运行时：${params.runtimeId}`,
        });
      }
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const initialTitle = formatInitialSessionTitle(runtimeInfo.name, wsCheck.path);

    const hasExplicitThread =
      channelId === "telegram"
        ? toLegacyNumericId(currentExternalThreadId) > 0
        : Boolean(currentExternalThreadId);
    const existingInCurrentThread = hasExplicitThread
      ? repo.getSessionByChannelThread(channelId, externalChatId, currentExternalThreadId)
      : null;
    // When invoked from inside an existing unbound thread/topic (with no active session),
    // bind directly to this thread instead of spawning a new one.
    const shouldBindCurrentUnboundTopic = hasExplicitThread && !existingInCurrentThread;

    let targetExternalThreadId: ExternalThreadId = currentExternalThreadId;
    let targetThreadId = params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId);
    let topicCreated = false;
    let topicError: string | undefined;

    if (shouldBindCurrentUnboundTopic && shouldNotify && channel?.reopenThread) {
      await channel.reopenThread(currentTarget).catch(() => undefined);
    } else if (
      shouldNotify &&
      channel?.capabilities.supportsTopics &&
      channel.createThread &&
      params.isPrivateChat
    ) {
      const topicRes = await channel.createThread(currentTarget, initialTitle);
      if (topicRes.ok) {
        targetExternalThreadId = topicRes.threadId;
        targetThreadId = topicRes.legacyThreadId ?? toLegacyNumericId(topicRes.threadId);
        topicCreated = true;
      } else {
        topicError = topicRes.error;
      }
    }

    if (!topicCreated && !shouldBindCurrentUnboundTopic) {
      if (params.allowMultipleInChat && !channel?.capabilities.supportsTopics) {
        targetExternalThreadId = `s:${randomUUID().slice(0, 8)}`;
        targetThreadId = 0;
      } else {
        const existing = repo.getSessionByChannelThread(
          channelId,
          externalChatId,
          targetExternalThreadId,
        );
        if (existing) {
          await runtime.archiveSession(existing.id);
        }
      }
    }

    const record = repo.createSessionRecord({
      channel: channelId,
      externalChatId,
      externalThreadId: targetExternalThreadId,
      ownerPrincipalId,
      chatId: params.chatId ?? toLegacyNumericId(externalChatId),
      ownerUserId: params.userId ?? toLegacyNumericId(ownerPrincipalId),
      threadId: targetThreadId,
      runtimeId: params.runtimeId,
      workspaceRoot: wsCheck.path,
      title: initialTitle,
      approvalMode: config.session.defaultApprovalMode,
      codeMode:
        config.runtimes.overrides[params.runtimeId]?.codeMode ??
        config.session.defaultCodeMode,
      showThinking: config.session.showThinkingDefault,
      showTools: config.session.showToolsDefault,
    });
    repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: record.id });

    const target = sessionToChannelTarget(record);
    const openRes = await runtime.openOrRestoreSession(record.id);
    if (!openRes.ok && shouldNotify && channel) {
      await channel.sendNotice({
        target,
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
      await channel.sendAndPinControlPanel?.(record.id).catch(() => undefined);
      await channel.syncThreadTitle?.(record.id).catch(() => undefined);

      if (shouldBindCurrentUnboundTopic) {
        await channel.sendNotice({
          target,
          markdown: [
            `✅ 已将当前话题直接绑定到隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetExternalThreadId}\``,
            `- 工作区: \`${wsCheck.path}\``,
            `- 现在可直接在当前话题继续对话。`,
          ].join("\n"),
          fallbackPlain: `✅ 已将当前话题绑定到隔离会话：${initialTitle} (Topic #${targetExternalThreadId})`,
        });
      } else if (topicCreated && targetExternalThreadId !== currentExternalThreadId) {
        const hint = channel.getThreadCreatedHint?.();
        const jumpUrl = channel.buildThreadJumpLink?.(target);
        await channel.sendNotice({
          target: currentTarget,
          markdown: [
            `✅ 已创建并激活隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetExternalThreadId}\``,
            `- 现在无论你在 **该话题内** 还是直接在当前总览界面发消息，都会路由到这个会话。`,
            ...(hint ? [`- 提示：${hint}`] : []),
          ].join("\n"),
          fallbackPlain: `✅ 已创建并激活隔离会话：${initialTitle} (Topic #${targetExternalThreadId})`,
          jumpUrl,
        });
      } else if (topicError) {
        await channel.sendNotice({
          target,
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
      targetExternalThreadId,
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
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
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

    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view };
  }

  async refreshQuota(sessionId: string): Promise<{
    quota: QuotaInfoDto | null;
    view: SessionRuntimeSnapshot | null;
  }> {
    await this.deps.runtime.openOrRestoreSession(sessionId);
    const quota = await this.deps.runtime.refreshQuota(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.quota_updated", sessionId });
    return {
      quota,
      view,
    };
  }

  async reconnectSession(sessionId: string) {
    const res = await this.deps.runtime.reconnectSession(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return {
      ok: res.ok,
      view,
    };
  }

  async archiveSession(sessionId: string): Promise<SessionRecord | null> {
    const session = this.deps.repo.getSessionById(sessionId);
    this.deps.repo.clearPendingPrompts(sessionId);
    this.deps.terminal?.disposeSession(sessionId);
    await this.deps.runtime.archiveSession(sessionId);
    const channel = session ? this.deps.channels?.get(session.channel) : undefined;
    if (channel?.closeThread && session && (session.externalThreadId || session.threadId > 0)) {
      await channel.closeThread(sessionToChannelTarget(session)).catch(() => undefined);
    }
    this.deps.eventBus.emit({ type: "queue.updated", sessionId, items: [] });
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return session;
  }
}
