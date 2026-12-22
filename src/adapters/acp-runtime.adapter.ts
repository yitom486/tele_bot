import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import { checkRuntimeAvailability, listAllRuntimeEntries, resolveRuntimeInfo } from "../acp/runtime-catalog";
import type { SessionManager } from "../acp/session-manager";
import type { AppConfig } from "../config/schema";
import type {
  ApprovalMode,
  CodeModeSetting,
  DomainResult,
  PromptAudioInput,
  PromptImageInput,
  RuntimeBasicInfo,
  SessionRuntimeSnapshot,
  TurnEventSink,
} from "../domain/models";
import type { AgentRuntimePort, ListLocalSessionsPortResult } from "../ports/outbound";
import type { QuotaInfoDto, ReviewTargetDto, RuntimeEntryDto, ThreadGoalDto } from "../shared/contracts";

/**
 * Driven adapter exposing multi-runtime ACP management via `AgentRuntimePort`.
 */
export class AcpRuntimeAdapter implements AgentRuntimePort {
  constructor(
    private readonly config: AppConfig,
    private readonly sessionManager: SessionManager,
  ) {}

  listLocalSessions(options: {
    runtimeId?: string;
    cwd?: string;
    cwds?: string[];
    limitPerRuntime?: number;
    forceRefresh?: boolean;
  }): Promise<ListLocalSessionsPortResult> {
    return this.sessionManager.listLocalSessions(options);
  }

  listRuntimeCatalog(): RuntimeEntryDto[] {
    return listAllRuntimeEntries(this.config).map((e) => {
      const av = checkRuntimeAvailability(e.info.id, this.config);
      return {
        id: e.info.id,
        name: e.info.name,
        description: e.info.description,
        enabled: e.enabled,
        isDefault: e.isDefault,
        commandFound: av?.commandFound ?? false,
        authReady: av?.authReady ?? false,
        command: e.info.command,
        ...(e.info.authHint ? { authHint: e.info.authHint } : {}),
        ...(av?.availability ? { availability: av.availability } : {}),
        ...(av?.launchKind ? { launchKind: av.launchKind } : {}),
        ...(av?.blocker ? { blocker: av.blocker } : {}),
        ...(e.info.supportTier ? { supportTier: e.info.supportTier } : {}),
        ...(e.info.verifiedVersions?.length
          ? { verifiedVersions: [...e.info.verifiedVersions] }
          : {}),
      };
    });
  }

  resolveRuntime(runtimeId: string): RuntimeBasicInfo | null {
    const info = resolveRuntimeInfo(runtimeId, this.config.runtimes.overrides[runtimeId]);
    if (!info) return null;
    return { id: info.id, name: info.name, description: info.description };
  }

  getRuntimeView(sessionId: string): SessionRuntimeSnapshot | null {
    return this.sessionManager.getRuntimeView(sessionId);
  }

  openOrRestoreSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>> {
    return this.sessionManager.openOrRestoreSession(sessionId);
  }

  sendPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
    sink?: TurnEventSink,
  ): Promise<DomainResult<unknown>> {
    return this.sessionManager.sendPrompt(sessionId, prompt, options, sink);
  }

  steerPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
  ): Promise<DomainResult<unknown>> {
    return this.sessionManager.steerPrompt(sessionId, prompt, options);
  }

  compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<DomainResult<unknown>> {
    return this.sessionManager.compactSession(sessionId, options);
  }

  rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<DomainResult<unknown>> {
    return this.sessionManager.rewindSession(sessionId, options);
  }

  forkSession(
    sessionId: string,
    options?: {
      cwd?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
    },
  ): Promise<DomainResult<{ acpSessionId: string }>> {
    return this.sessionManager.forkSession(sessionId, options);
  }

  getThreadGoal(sessionId: string): Promise<DomainResult<ThreadGoalDto | null>> {
    return this.sessionManager.getThreadGoal(sessionId);
  }

  setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<DomainResult<ThreadGoalDto | null>> {
    return this.sessionManager.setThreadGoal(sessionId, options);
  }

  clearThreadGoal(sessionId: string): Promise<DomainResult<{ cleared: boolean }>> {
    return this.sessionManager.clearThreadGoal(sessionId);
  }

  startCodeReview(sessionId: string, target: ReviewTargetDto): Promise<DomainResult<unknown>> {
    return this.sessionManager.startCodeReview(sessionId, target);
  }

  cancelTurn(sessionId: string): Promise<DomainResult<void>> {
    return this.sessionManager.cancelTurn(sessionId);
  }

  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | number | boolean,
  ): Promise<DomainResult<SessionRuntimeSnapshot>> {
    return this.sessionManager.setConfigOption(sessionId, configId, String(value));
  }

  setSessionMode(sessionId: string, modeId: string): Promise<DomainResult<SessionRuntimeSnapshot>> {
    return this.sessionManager.setSessionMode(sessionId, modeId);
  }

  setApprovalMode(sessionId: string, mode: ApprovalMode): SessionRuntimeSnapshot | null {
    return this.sessionManager.setApprovalMode(sessionId, mode);
  }

  setDisplayPreferences(
    sessionId: string,
    prefs: { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
  ): SessionRuntimeSnapshot | null {
    return this.sessionManager.setDisplayPreferences(sessionId, prefs);
  }

  setManualTitle(sessionId: string, title: string | null): SessionRuntimeSnapshot | null {
    return this.sessionManager.setManualTitle(sessionId, title);
  }

  ensureInitialAutoTitle(sessionId: string, promptText: string): void {
    this.sessionManager.ensureInitialAutoTitle(sessionId, promptText);
  }

  projectConfig(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult> {
    return this.sessionManager.projectConfig(sessionId, change);
  }

  refreshQuota(sessionId: string): Promise<QuotaInfoDto | null> {
    return this.sessionManager.refreshQuota(sessionId) as Promise<QuotaInfoDto | null>;
  }

  authenticate(sessionId: string, methodId: string): Promise<DomainResult<void>> {
    return this.sessionManager.authenticate(sessionId, methodId);
  }

  logout(sessionId: string): Promise<DomainResult<void>> {
    return this.sessionManager.logout(sessionId);
  }

  invalidateRuntimeAuth(runtimeId: string, options?: { reason?: string }): Promise<string[]> {
    return this.sessionManager.invalidateRuntimeAuth(runtimeId, options);
  }

  reconnectSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>> {
    return this.sessionManager.reconnectSession(sessionId);
  }

  archiveSession(sessionId: string): Promise<void> {
    return this.sessionManager.archiveSession(sessionId);
  }

  startHealthLoop(): void {
    this.sessionManager.startHealthLoop();
  }

  disposeAll(): Promise<void> {
    return this.sessionManager.disposeAll();
  }
}
