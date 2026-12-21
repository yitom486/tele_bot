import type { AppConfig } from "../config/schema";
import type {
  ChannelId,
  ExternalChatId,
  PrincipalId,
  SessionRecord,
  SessionRuntimeSnapshot,
} from "../domain/models";
import {
  buildQuickWorkspaceEntries,
  formatPrincipalId,
  normalizePrincipalId,
  parsePrincipalId,
  resolveSessionDisplayTitle,
} from "../domain/rules";
import type { BootstrapUserInput } from "../ports/inbound";
import type {
  BootstrapResponseDto,
  ConnectionStatusDto,
  QueuedPromptDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
  ToolTraceItemDto,
  TurnRecordDto,
} from "../shared/contracts";
import { toQueuedPromptDto } from "./durable-prompt-queue";
import type { SessionServiceDeps } from "./session-service";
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

function toSessionRuntimeViewDto(view: SessionRuntimeSnapshot, sttConfigured = false): SessionRuntimeViewDto {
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
      ...(view.capabilities.supportsCompactionInstructions ? { supportsCompactionInstructions: true } : {}),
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

export class SessionQuery {
  constructor(private readonly deps: SessionServiceDeps) {}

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

  getBootstrapData(user: BootstrapUserInput, options?: { sessionId?: string }): BootstrapResponseDto {
    const principalId = user.principalId
      ? normalizePrincipalId(user.principalId, user.channel ?? "telegram")
      : formatPrincipalId(user.channel ?? "telegram", user.id);
    const parsedPrincipal = parsePrincipalId(principalId);
    const sessions = this.listEnrichedSessions(principalId);
    const requested = options?.sessionId ? sessions.find((s) => s.id === options.sessionId)?.id : undefined;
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
    const pinnedWorkspaces = (this.deps.repo.getUserPrefs(principalId)?.pinnedWorkspaces ?? []).filter((p) =>
      this.deps.workspace.directoryExists(p),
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
          "displayName" in user && user.displayName ? user.displayName : (user.first_name ?? user.username),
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
}
