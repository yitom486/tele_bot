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
  ImportLocalSessionParams,
  ImportLocalSessionResult,
  SessionUseCases,
  TurnUseCases,
  UpdateSessionConfigPatch,
} from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelRegistryPort,
  EventBusPort,
  RuntimeAuthPort,
  SessionRepositoryPort,
  TerminalPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type {
  BootstrapResponseDto,
  ConnectionStatusDto,
  ListLocalSessionsResponseDto,
  LocalRuntimeSessionItemDto,
  LocalSessionScopeDto,
  QueuedPromptDto,
  QuotaInfoDto,
  ReviewTargetDto,
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
  ThreadGoalDto,
  ToolTraceItemDto,
  TurnRecordDto,
} from "../shared/contracts";
import { isAuthRequiredMessage } from "../shared/acp-format";
import { toQueuedPromptDto } from "./durable-prompt-queue";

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
    if (!item) return item;
    let next = item;
    if (typeof item.detail === "string" && item.detail.length > maxToolDetailChars) {
      changed = true;
      next = {
        ...next,
        detail: `${item.detail.slice(0, maxToolDetailChars)}\n… (已折叠，完整内容请查看回合详情)`,
      };
    }
    if (typeof item.diffPreview === "string" && item.diffPreview.length > maxToolDetailChars) {
      changed = true;
      next = {
        ...next,
        diffPreview: `${item.diffPreview.slice(0, maxToolDetailChars)}\n… (diff 已截断)`,
      };
    }
    return next;
  });

  return changed ? { ...turn, toolsJson: JSON.stringify(compacted) } : turn;
}

export function isMediaSttConfigured(config: Pick<AppConfig, "media">): boolean {
  const stt = config.media?.stt;
  if (!stt?.enabled) return false;
  if (stt.provider === "command") return Boolean(stt.command?.trim());
  if (stt.provider === "gemini") return Boolean(stt.apiKey?.trim());
  return Boolean(stt.baseUrl?.trim());
}

function toSessionRuntimeViewDto(
  view: SessionRuntimeSnapshot,
  sttConfigured = false,
): SessionRuntimeViewDto {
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
      ...(view.capabilities.supportsAudio !== undefined
        ? { supportsAudio: view.capabilities.supportsAudio }
        : {}),
      ...(view.capabilities.audioPromptSupport
        ? { audioPromptSupport: view.capabilities.audioPromptSupport }
        : {}),
      ...(sttConfigured || view.capabilities.sttConfigured ? { sttConfigured: true } : {}),
      supportsCodeMode: view.capabilities.supportsCodeMode,
      supportsModelSwitch: view.capabilities.supportsModelSwitch,
      supportsThinkingSwitch: view.capabilities.supportsThinkingSwitch,
      supportsModeSwitch: view.capabilities.supportsModeSwitch,
      supportsSlashCommands: Boolean(
        view.capabilities.supportsSlashCommands ?? view.availableCommands.length > 0,
      ),
      supportsQuota: view.capabilities.supportsQuota,
      ...(view.capabilities.steering ? { steering: view.capabilities.steering } : {}),
      ...(view.capabilities.supportsNativeSteer ? { supportsNativeSteer: true } : {}),
      ...(view.capabilities.supportsCompact ? { supportsCompact: true } : {}),
      ...(view.capabilities.supportsCompactionInstructions
        ? { supportsCompactionInstructions: true }
        : {}),
      ...(view.capabilities.supportsRewind ? { supportsRewind: true } : {}),
      ...(view.capabilities.supportsFork ? { supportsFork: true } : {}),
      ...(view.capabilities.supportsThreadGoal ? { supportsThreadGoal: true } : {}),
      ...(view.capabilities.supportsCodeReview ? { supportsCodeReview: true } : {}),
      ...(view.capabilities.authMethods?.length
        ? { authMethods: view.capabilities.authMethods.map((m) => ({ ...m })) }
        : {}),
    },
    configOptions: view.configOptions,
    meta: view.meta,
    availableCommands: view.availableCommands,
    quota: view.quota,
    contextUsage: view.contextUsage,
    threadGoal: view.threadGoal ?? null,
    lastError: view.lastError,
  };
}

export type { CreateIsolatedSessionParams, CreateIsolatedSessionResult };

export interface SessionServiceDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  turns?: Pick<TurnUseCases, "isSessionTurnRunning" | "resumeAfterAuth">;
  runtimeAuth?: RuntimeAuthPort;
  workspace: WorkspaceFsPort;
  channels?: ChannelRegistryPort;
  terminal?: TerminalPort;
  eventBus: EventBusPort;
}

/**
 * Channel-agnostic session lifecycle & configuration use-cases backed strictly by Hexagonal ports.
 */
export class SessionService implements SessionUseCases {
  private readonly authStatusSyncInFlight = new Map<string, Promise<RuntimeAuthStatusDto | null>>();

  constructor(private readonly deps: SessionServiceDeps) {}

  // Worker metadata may still describe the idle session from before prompt dispatch.
  private sessionView(sessionId: string): SessionRuntimeSnapshot | null {
    const view = this.deps.runtime.getRuntimeView(sessionId);
    if (!view || !this.deps.turns) return view;
    const isTurnRunning = this.deps.turns.isSessionTurnRunning(sessionId);
    return view.isTurnRunning === isTurnRunning ? view : { ...view, isTurnRunning };
  }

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
        isTurnRunning: this.deps.turns?.isSessionTurnRunning(s.id) ?? view?.isTurnRunning ?? false,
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
      const view = this.sessionView(initialSessionId);
      initialSessionState = view
        ? toSessionRuntimeViewDto(view, isMediaSttConfigured(this.deps.config))
        : null;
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

  async listLocalSessions(
    userId: PrincipalId | number,
    options: {
      scope?: LocalSessionScopeDto;
      workspacePath?: string;
      runtimeId?: string;
      forceRefresh?: boolean;
    } = {},
  ): Promise<ListLocalSessionsResponseDto> {
    const { config, repo, runtime, workspace } = this.deps;
    const principalId = normalizePrincipalId(userId);
    const scope: LocalSessionScopeDto = options.scope === "all" ? "all" : "workspace";

    const existingSessions = repo.listSessions({ ownerPrincipalId: principalId, limit: 200 });
    const importedMap = new Map<string, string>();
    for (const s of existingSessions) {
      if (s.acpSessionId) {
        importedMap.set(`${s.runtimeId}:${s.acpSessionId}`, s.id);
      }
    }

    let resolvedWorkspacePath: string | null = null;
    if (scope === "workspace") {
      const requested = options.workspacePath?.trim();
      const activeId = repo.getUserPrefs(principalId)?.activeSessionId;
      const activeSession = activeId ? existingSessions.find((s) => s.id === activeId) : undefined;
      const candidate =
        requested || activeSession?.workspaceRoot || config.workspaces.defaultWorkspace;
      const check = workspace.validateWorkspacePath(candidate);
      if (check.ok) {
        resolvedWorkspacePath = check.path;
      } else if (workspace.directoryExists(config.workspaces.defaultWorkspace)) {
        resolvedWorkspacePath = config.workspaces.defaultWorkspace;
      }
    }

    const candidateCwds: string[] = [];
    if (scope === "all") {
      const seen = new Set<string>();
      const pushDir = (dir?: string | null) => {
        if (!dir || seen.has(dir)) return;
        if (!workspace.directoryExists(dir)) return;
        seen.add(dir);
        candidateCwds.push(dir);
      };
      for (const s of existingSessions) pushDir(s.workspaceRoot);
      for (const p of repo.getUserPrefs(principalId)?.pinnedWorkspaces ?? []) pushDir(p);
      for (const dir of Object.values(config.workspaces.presets)) pushDir(dir);
      pushDir(config.workspaces.defaultWorkspace);
    }

    if (!runtime.listLocalSessions) {
      return {
        scope,
        workspacePath: resolvedWorkspacePath,
        items: [],
        runtimes: [],
      };
    }

    const raw = await runtime.listLocalSessions({
      runtimeId: options.runtimeId?.trim() || undefined,
      cwd: scope === "workspace" ? resolvedWorkspacePath ?? undefined : undefined,
      cwds: scope === "all" ? candidateCwds : undefined,
      limitPerRuntime: 30,
      forceRefresh: Boolean(options.forceRefresh),
    });

    const now = Date.now();
    const RECENTLY_ACTIVE_WINDOW_MS = 2 * 60_000;
    const enforceRoots = config.workspaces.allowedRoots.length > 0;

    const items: LocalRuntimeSessionItemDto[] = [];
    for (const item of raw.items) {
      if (enforceRoots && item.cwd) {
        const wsCheck = workspace.validateWorkspacePath(item.cwd);
        if (!wsCheck.ok) continue;
      }
      const parsedMs = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
      const updatedAtMs = Number.isFinite(parsedMs) ? parsedMs : null;
      const recentlyActive =
        updatedAtMs !== null && now - updatedAtMs <= RECENTLY_ACTIVE_WINDOW_MS && now - updatedAtMs >= -60_000;
      const fallbackTitle =
        item.title?.trim() ||
        formatInitialSessionTitle(item.runtimeName, item.cwd || config.workspaces.defaultWorkspace);

      items.push({
        runtimeId: item.runtimeId,
        runtimeName: item.runtimeName,
        acpSessionId: item.acpSessionId,
        cwd: item.cwd,
        title: fallbackTitle,
        updatedAt: item.updatedAt ?? null,
        updatedAtMs,
        recentlyActive,
        importedSessionId: importedMap.get(`${item.runtimeId}:${item.acpSessionId}`) ?? null,
      });
    }

    items.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));

    return {
      scope,
      workspacePath: resolvedWorkspacePath,
      items,
      runtimes: raw.runtimes,
    };
  }

  async importLocalSession(params: ImportLocalSessionParams): Promise<ImportLocalSessionResult> {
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

    const acpSessionId = params.acpSessionId.trim();
    if (!acpSessionId) {
      return { ok: false, error: "缺少本地会话 ID (acpSessionId)" };
    }

    // Idempotent check: reuse already-imported active session for this user
    const existingList = repo.listSessions({ ownerPrincipalId, limit: 200 });
    const existing = existingList.find(
      (s) => s.runtimeId === params.runtimeId && s.acpSessionId === acpSessionId,
    );
    if (existing) {
      repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: existing.id });
      eventBus.emit({ type: "session.updated", sessionId: existing.id });
      return {
        ok: true,
        record: existing,
        targetThreadId: existing.threadId,
        targetExternalThreadId: existing.externalThreadId,
        topicCreated: false,
        alreadyImported: true,
      };
    }

    const wsCheck = workspace.validateWorkspacePath(params.workspacePath);
    if (!wsCheck.ok) {
      return { ok: false, error: wsCheck.reason };
    }

    const runtimeInfo = runtime.resolveRuntime(params.runtimeId);
    if (!runtimeInfo) {
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const cleanTitle = params.title?.trim() || null;
    const initialTitle = cleanTitle || formatInitialSessionTitle(runtimeInfo.name, wsCheck.path);

    const channel = channels?.get(channelId);
    const shouldNotify = params.notifyChannel ?? Boolean(channel);
    const currentTarget = {
      channel: channelId,
      chatId: externalChatId,
      threadId: currentExternalThreadId,
      legacyChatId: params.chatId ?? toLegacyNumericId(externalChatId),
      legacyThreadId: params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId),
    };

    let targetExternalThreadId: ExternalThreadId = currentExternalThreadId;
    let targetThreadId = params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId);
    let topicCreated = false;
    let topicError: string | undefined;

    if (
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

    if (!topicCreated) {
      if (params.allowMultipleInChat && !channel?.capabilities.supportsTopics) {
        targetExternalThreadId = `s:${randomUUID().slice(0, 8)}`;
        targetThreadId = 0;
      } else {
        const existingInThread = repo.getSessionByChannelThread(
          channelId,
          externalChatId,
          targetExternalThreadId,
        );
        if (existingInThread) {
          targetExternalThreadId = `imp:${randomUUID().slice(0, 8)}`;
          targetThreadId = 0;
        }
      }
    }

    // Lightweight non-locking bind: persist acpSessionId in SQLite WITHOUT calling openOrRestoreSession,
    // so an active desktop/CLI session is never interrupted or lock-contested until the user sends a prompt.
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
    const bound =
      repo.updateSessionRecord(record.id, {
        acpSessionId,
        ...(cleanTitle ? { agentTitle: cleanTitle } : {}),
      }) ?? record;
    repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: bound.id });

    const target = sessionToChannelTarget(bound);
    if (shouldNotify && channel) {
      await channel.sendNotice({
        target,
        markdown: [
          `📥 **已轻导入本地会话**：**${initialTitle}**`,
          `- **运行时**: ${runtimeInfo.name} (\`${params.runtimeId}\`)`,
          `- **工作区**: \`${wsCheck.path}\``,
          `- **绑定策略**: 按需延迟恢复（未抢占桌面端写锁），直接发送消息即可自动 \`resumeSession\` 接续上下文。`,
        ].join("\n"),
        fallbackPlain: `📥 已轻导入本地会话：${initialTitle}（直接发消息即可接续上下文）`,
      });
    }

    eventBus.emit({ type: "session.updated", sessionId: bound.id });
    return {
      ok: true,
      record: bound,
      targetThreadId,
      targetExternalThreadId,
      topicCreated,
      topicError,
      alreadyImported: false,
    };
  }

  async getSessionState(
    sessionId: string,
    opts?: { connect?: boolean },
  ): Promise<SessionRuntimeSnapshot | null> {
    if (opts?.connect) {
      await this.deps.runtime.openOrRestoreSession(sessionId);
    }
    const view = this.sessionView(sessionId);
    if (!view) return null;
    if (!isMediaSttConfigured(this.deps.config) || view.capabilities.sttConfigured) {
      return view;
    }
    return {
      ...view,
      capabilities: {
        ...view.capabilities,
        sttConfigured: true,
      },
    };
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
    if (res.ok) this.deps.turns?.resumeAfterAuth?.(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return {
      ok: res.ok,
      view,
    };
  }

  async compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    if (!this.deps.runtime.compactSession) {
      return { ok: false, error: "当前运行时不支持上下文压缩" };
    }
    const res = await this.deps.runtime.compactSession(sessionId, options);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view };
  }

  async rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.rewindSession) {
      return { ok: false, error: "当前运行时不支持回退轮次" };
    }
    const res = await this.deps.runtime.rewindSession(sessionId, options);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view, detail: res.value };
  }

  async forkSession(
    sessionId: string,
    options?: {
      title?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
      notifyChannel?: boolean;
    },
  ): Promise<
    | {
        ok: true;
        record: SessionRecord;
        view: SessionRuntimeSnapshot | null;
        topicCreated: boolean;
        topicError?: string;
        openError?: { code: string; message: string };
      }
    | { ok: false; error: string }
  > {
    const { repo, runtime, channels, eventBus } = this.deps;
    const source = repo.getSessionById(sessionId);
    if (!source || source.archived) {
      return { ok: false, error: "源会话不存在或已归档" };
    }
    if (!runtime.forkSession) {
      return { ok: false, error: "当前运行时不支持会话分叉" };
    }

    const forkRes = await runtime.forkSession(sessionId, {
      cwd: source.workspaceRoot,
      upToMessageId: options?.upToMessageId,
      lastTurnId: options?.lastTurnId,
      beforeTurnId: options?.beforeTurnId,
    });
    if (!forkRes.ok) {
      return { ok: false, error: forkRes.error.message };
    }

    const baseTitle = resolveSessionDisplayTitle(source);
    const customTitle = options?.title?.trim() || null;
    const forkTitle = customTitle || `${baseTitle} (Fork)`;
    const channel = channels?.get(source.channel);
    const shouldNotify = options?.notifyChannel ?? true;

    let targetExternalThreadId = `fork:${randomUUID().slice(0, 8)}`;
    let targetThreadId = 0;
    let topicCreated = false;
    let topicError: string | undefined;

    if (channel?.capabilities.supportsTopics && channel.createThread) {
      const created = await channel.createThread(
        {
          channel: source.channel,
          chatId: source.externalChatId,
          legacyChatId: source.chatId,
        },
        forkTitle,
      );
      if (created.ok) {
        targetExternalThreadId = created.threadId;
        targetThreadId = created.legacyThreadId ?? toLegacyNumericId(created.threadId);
        topicCreated = true;
      } else {
        topicError = created.error;
      }
    }

    const record = repo.createSessionRecord({
      channel: source.channel,
      externalChatId: source.externalChatId,
      externalThreadId: targetExternalThreadId,
      ownerPrincipalId: source.ownerPrincipalId,
      chatId: source.chatId,
      ownerUserId: source.ownerUserId,
      threadId: targetThreadId,
      runtimeId: source.runtimeId,
      workspaceRoot: source.workspaceRoot,
      acpSessionId: forkRes.value.acpSessionId,
      title: forkTitle,
      approvalMode: source.approvalMode,
      codeMode: source.codeMode,
      showThinking: source.showThinking,
      showTools: source.showTools,
    });
    if (customTitle) {
      repo.setSessionCustomTitle(record.id, customTitle);
    }
    repo.upsertUserPrefs({ principalId: source.ownerPrincipalId, activeSessionId: record.id });

    // Open the forked ACP session inside its own strictly isolated AcpClient process
    const openRes = await runtime.openOrRestoreSession(record.id);
    const view = runtime.getRuntimeView(record.id);

    if (shouldNotify && channel) {
      const forkTarget = sessionToChannelTarget(record);
      await channel.sendAndPinControlPanel?.(record.id).catch(() => undefined);
      await channel.syncThreadTitle?.(record.id).catch(() => undefined);
      if (topicCreated) {
        const jumpUrl = channel.buildThreadJumpLink?.(forkTarget);
        await channel
          .sendNotice({
            target: sessionToChannelTarget(source),
            markdown: `🌿 已分叉出独立新会话：**${forkTitle}**（Topic \`#${targetExternalThreadId}\`）`,
            fallbackPlain: `🌿 已分叉出独立新会话：${forkTitle} (Topic #${targetExternalThreadId})`,
            jumpUrl,
          })
          .catch(() => undefined);
      }
    }

    eventBus.emit({ type: "session.updated", sessionId: record.id });
    return {
      ok: true,
      record: repo.getSessionById(record.id) ?? record,
      view,
      topicCreated,
      topicError,
      openError: openRes.ok
        ? undefined
        : { code: openRes.error.code, message: openRes.error.message },
    };
  }

  async getThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.getThreadGoal) {
      return { ok: false, error: "当前运行时不支持线程目标" };
    }
    const res = await this.deps.runtime.getThreadGoal(sessionId);
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, goal: res.value, view: this.deps.runtime.getRuntimeView(sessionId) };
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<
    { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.setThreadGoal) {
      return { ok: false, error: "当前运行时不支持设置线程目标" };
    }
    const res = await this.deps.runtime.setThreadGoal(sessionId, options);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, goal: res.value, view };
  }

  async clearThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; cleared: boolean; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.clearThreadGoal) {
      return { ok: false, error: "当前运行时不支持清除线程目标" };
    }
    const res = await this.deps.runtime.clearThreadGoal(sessionId);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, cleared: res.value.cleared, view };
  }

  async startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.startCodeReview) {
      return { ok: false, error: "当前运行时不支持原生代码评审" };
    }
    const res = await this.deps.runtime.startCodeReview(sessionId, target);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view, detail: res.value };
  }

  getAuthFlow(sessionId: string): RuntimeAuthFlowDto | null {
    return this.deps.runtimeAuth?.getActiveFlow(sessionId) ?? null;
  }

  async checkRemoteAuthStatus(sessionId: string): Promise<RuntimeAuthStatusDto | null> {
    const existing = this.authStatusSyncInFlight.get(sessionId);
    if (existing) return existing;

    const task = this.checkAndSyncRemoteAuthStatus(sessionId).finally(() => {
      if (this.authStatusSyncInFlight.get(sessionId) === task) {
        this.authStatusSyncInFlight.delete(sessionId);
      }
    });
    this.authStatusSyncInFlight.set(sessionId, task);
    return task;
  }

  private emitUpdatedSessions(primarySessionId: string, affected: string[]): void {
    const ids = new Set<string>([primarySessionId, ...affected]);
    for (const sid of ids) {
      this.deps.eventBus.emit({ type: "session.updated", sessionId: sid });
    }
  }

  private async checkAndSyncRemoteAuthStatus(
    sessionId: string,
  ): Promise<RuntimeAuthStatusDto | null> {
    if (!this.deps.runtimeAuth?.checkStatus) return null;
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) return null;

    const view = this.deps.runtime.getRuntimeView(sessionId);
    const acpAccount =
      view?.quota?.account?.email?.trim() || view?.quota?.account?.name?.trim() || undefined;
    const runtimeEntry = this.deps.runtime
      .listRuntimeCatalog()
      .find((entry) => entry.id === session.runtimeId);
    const override = this.deps.config.runtimes.overrides[session.runtimeId];
    const cliStatus = await this.deps.runtimeAuth.checkStatus({
      runtimeId: session.runtimeId,
      command: override?.command ?? runtimeEntry?.command,
      workspaceRoot: session.workspaceRoot,
      extraEnv: override?.env,
    });

    const cliAccount = cliStatus?.accountLabel?.trim() || undefined;
    const needsAuthRecovery = Boolean(
      view && (view.connectionStatus === "awaiting_auth" || isAuthRequiredMessage(view.lastError)),
    );
    const accountSwitched = Boolean(
      cliStatus?.loggedIn &&
        cliAccount &&
        acpAccount &&
        cliAccount.toLowerCase() !== acpAccount.toLowerCase(),
    );
    const externallyLoggedOut = Boolean(
      cliStatus &&
        !cliStatus.loggedIn &&
        !cliStatus.error &&
        !cliStatus.stale &&
        (acpAccount || view?.connectionStatus === "connected"),
    );

    if (!view?.isTurnRunning) {
      if ((cliStatus?.loggedIn && needsAuthRecovery) || accountSwitched) {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: accountSwitched ? "external account switch" : "external login recovery",
          })) ?? [];
        const reconn = await this.reconnectSession(sessionId);
        if (reconn.ok && !reconn.view?.quota) {
          void this.refreshQuota(sessionId).catch(() => undefined);
        }
        this.emitUpdatedSessions(sessionId, affected);

        const freshView = this.deps.runtime.getRuntimeView(sessionId);
        const freshAcpAccount =
          freshView?.quota?.account?.email?.trim() ||
          freshView?.quota?.account?.name?.trim() ||
          undefined;
        const effectiveLabel = freshAcpAccount ?? cliAccount;
        return {
          loggedIn: true,
          ...(effectiveLabel ? { accountLabel: effectiveLabel } : {}),
          ...(freshAcpAccount ? { acpAccountLabel: freshAcpAccount } : {}),
          ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
          synced: true,
          detail: effectiveLabel
            ? `ACP 已同步当前账号：${effectiveLabel}`
            : (cliStatus?.detail ?? "已检测到远端登录并重连 ACP"),
          checkedAt: Date.now(),
        };
      }

      if (externallyLoggedOut) {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: "external logout detected",
          })) ?? [];
        this.emitUpdatedSessions(sessionId, affected);
        return {
          ...cliStatus!,
          synced: true,
        };
      }
    } else if (accountSwitched && acpAccount && cliAccount) {
      return {
        loggedIn: true,
        accountLabel: acpAccount,
        acpAccountLabel: acpAccount,
        cliAccountLabel: cliAccount,
        detail: `当前回合运行中（ACP: ${acpAccount}，CLI 已切换为 ${cliAccount}，回合结束后自动生效）`,
        checkedAt: Date.now(),
      };
    }

    if (cliStatus) {
      if (acpAccount && (cliStatus.loggedIn || cliStatus.error || cliStatus.stale)) {
        return {
          ...cliStatus,
          loggedIn: true,
          accountLabel: acpAccount,
          acpAccountLabel: acpAccount,
          ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
          detail:
            cliStatus.detail && !cliStatus.loggedIn
              ? `ACP 使用 ${acpAccount}（CLI 探测异常：${cliStatus.detail}）`
              : `ACP 会话已认证：${acpAccount}`,
        };
      }
      return {
        ...cliStatus,
        ...(cliAccount ? { cliAccountLabel: cliAccount } : {}),
      };
    }

    if (acpAccount) {
      return {
        loggedIn: true,
        accountLabel: acpAccount,
        acpAccountLabel: acpAccount,
        detail: `ACP 会话已认证：${acpAccount}`,
        checkedAt: Date.now(),
      };
    }

    return null;
  }

  async startRemoteAuth(
    sessionId: string,
    options?: { methodId?: string; logoutFirst?: boolean },
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    if (!this.deps.runtimeAuth) {
      return { ok: false, error: "当前实例未启用远程认证服务" };
    }
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "会话不存在或已归档" };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const runtimeEntry = this.deps.runtime
      .listRuntimeCatalog()
      .find((entry) => entry.id === session.runtimeId);
    const runtimeInfo = this.deps.runtime.resolveRuntime(session.runtimeId);
    const override = this.deps.config.runtimes.overrides[session.runtimeId];

    const flow = await this.deps.runtimeAuth.startFlow({
      sessionId,
      runtimeId: session.runtimeId,
      runtimeName: view?.runtimeName ?? runtimeInfo?.name ?? session.runtimeId,
      workspaceRoot: session.workspaceRoot,
      command: override?.command ?? runtimeEntry?.command,
      extraEnv: override?.env,
      acpAuthMethods: view?.capabilities.authMethods,
      preferredMethodId: options?.methodId,
      logoutFirst: options?.logoutFirst,
      runAcpAuthenticate: (methodId) => this.deps.runtime.authenticate(sessionId, methodId),
      runAcpLogout: this.deps.runtime.logout
        ? () => this.deps.runtime.logout!(sessionId)
        : undefined,
      onUpdate: (updatedFlow) => {
        this.deps.eventBus.emit({ type: "auth.flow_updated", payload: updatedFlow });
      },
      onSucceeded: async () => {
        const affected =
          (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
            reason: "remote auth completed",
          })) ?? [];
        const result = await this.reconnectSession(sessionId);
        if (!result.ok || result.view?.connectionStatus !== "connected") {
          throw new Error(result.view?.lastError || "未能建立 ACP 会话");
        }
        this.emitUpdatedSessions(sessionId, affected);
        if (!result.view.quota) {
          void this.refreshQuota(sessionId).catch(() => undefined);
        }
      },
    });
    return { ok: true, flow };
  }

  async submitRemoteAuthCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    if (!this.deps.runtimeAuth) {
      return { ok: false, error: "当前实例未启用远程认证服务" };
    }
    return this.deps.runtimeAuth.submitCode(sessionId, code);
  }

  async cancelRemoteAuth(sessionId: string): Promise<boolean> {
    if (!this.deps.runtimeAuth) return false;
    return this.deps.runtimeAuth.cancelFlow(sessionId);
  }

  async logoutSession(
    sessionId: string,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "会话不存在或已归档" };
    }

    if (this.deps.runtimeAuth?.logoutCli) {
      const runtimeEntry = this.deps.runtime
        .listRuntimeCatalog()
        .find((entry) => entry.id === session.runtimeId);
      const override = this.deps.config.runtimes.overrides[session.runtimeId];
      const res = await this.deps.runtimeAuth.logoutCli({
        runtimeId: session.runtimeId,
        command: override?.command ?? runtimeEntry?.command,
        workspaceRoot: session.workspaceRoot,
        extraEnv: override?.env,
        runAcpLogout: this.deps.runtime.logout
          ? () => this.deps.runtime.logout!(sessionId)
          : undefined,
      });
      if (!res.ok) return { ok: false, error: res.error };
    } else if (this.deps.runtime.logout) {
      const res = await this.deps.runtime.logout(sessionId);
      if (!res.ok) return { ok: false, error: res.error.message };
    } else {
      return { ok: false, error: "当前运行时不支持远程注销" };
    }

    const affected =
      (await this.deps.runtime.invalidateRuntimeAuth?.(session.runtimeId, {
        reason: "manual logout",
      })) ?? [];
    await this.deps.runtimeAuth?.cancelFlow(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.emitUpdatedSessions(sessionId, affected);
    return { ok: true, view };
  }

  async archiveSession(sessionId: string): Promise<SessionRecord | null> {
    const session = this.deps.repo.getSessionById(sessionId);
    await this.deps.runtimeAuth?.cancelFlow(sessionId).catch(() => undefined);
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
