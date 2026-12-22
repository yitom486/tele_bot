import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import { SessionAuth } from "./session-auth";
import { SessionControls } from "./session-controls";
import { SessionImport } from "./session-import";
import { SessionCreation } from "./session-creation";
import { SessionQuery } from "./session-query";
import type { AppConfig } from "../config/schema";
import type {
  ChannelId,
  ExternalChatId,
  PrincipalId,
  SessionRecord,
  SessionRuntimeSnapshot,
} from "../domain/models";
import { sessionToChannelTarget } from "../domain/rules";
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
  ListLocalSessionsResponseDto,
  LocalSessionScopeDto,
  QuotaInfoDto,
  ReviewTargetDto,
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeEntryDto,
  SessionSummaryDto,
  ThreadGoalDto,
} from "../shared/contracts";

export {
  INITIAL_BOOTSTRAP_TURN_LIMIT,
  BOOTSTRAP_TOOL_DETAIL_MAX_CHARS,
  compactTurnForBootstrap,
  isMediaSttConfigured,
} from "./session-query";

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
  private readonly query: SessionQuery;
  private readonly creation: SessionCreation;
  private readonly imports: SessionImport;
  private readonly controls: SessionControls;
  private readonly auth: SessionAuth;

  constructor(private readonly deps: SessionServiceDeps) {
    this.query = new SessionQuery(deps);
    this.creation = new SessionCreation(deps);
    this.imports = new SessionImport(deps);
    this.controls = new SessionControls(deps);
    this.auth = new SessionAuth(deps, this.controls);
  }

  listRuntimeCatalog(): RuntimeEntryDto[] {
    return this.query.listRuntimeCatalog();
  }

  listEnrichedSessions(userId: PrincipalId | number, limit = 50): SessionSummaryDto[] {
    return this.query.listEnrichedSessions(userId, limit);
  }

  getBootstrapData(user: BootstrapUserInput, options?: { sessionId?: string }): BootstrapResponseDto {
    return this.query.getBootstrapData(user, options);
  }

  getActiveSessionRecord(sessionId: string): SessionRecord | null {
    return this.query.getActiveSessionRecord(sessionId);
  }

  getSessionOwnerPrincipal(sessionId: string): PrincipalId | null {
    return this.query.getSessionOwnerPrincipal(sessionId);
  }

  getSessionOwnerId(sessionId: string): number | null {
    return this.query.getSessionOwnerId(sessionId);
  }

  getLatestExternalChatId(
    userId: PrincipalId | number,
    channel?: ChannelId,
  ): { channel: ChannelId; externalChatId: ExternalChatId } | null {
    return this.query.getLatestExternalChatId(userId, channel);
  }

  getLatestChatId(userId?: PrincipalId | number): number | null {
    return this.query.getLatestChatId(userId);
  }

  setActiveSession(userId: PrincipalId | number | undefined, sessionId: string): void {
    return this.query.setActiveSession(userId, sessionId);
  }

  async createIsolatedSession(params: CreateIsolatedSessionParams): Promise<CreateIsolatedSessionResult> {
    return this.creation.createIsolatedSession(params);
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
    return this.imports.listLocalSessions(userId, options);
  }

  async importLocalSession(params: ImportLocalSessionParams): Promise<ImportLocalSessionResult> {
    return this.imports.importLocalSession(params);
  }

  async getSessionState(
    sessionId: string,
    opts?: { connect?: boolean },
  ): Promise<SessionRuntimeSnapshot | null> {
    return this.query.getSessionState(sessionId, opts);
  }

  async renameSession(sessionId: string, customTitle: string | null): Promise<SessionRuntimeSnapshot | null> {
    return this.controls.renameSession(sessionId, customTitle);
  }

  async updateConfig(
    sessionId: string,
    patch: UpdateSessionConfigPatch,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    return this.controls.updateConfig(sessionId, patch);
  }

  async projectConfig(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult> {
    if (!this.deps.runtime.projectConfig) return { ok: false, error: "运行时尚未支持项目配置。" };
    const running = this.deps.turns?.isSessionTurnRunning(sessionId);
    if (change && running) return { ok: false, error: "请等待当前任务完成。" };
    const result = await this.deps.runtime.projectConfig(sessionId, change);
    if (result.ok && running) result.report.busy = true;
    if (result.ok && change) this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return result;
  }

  async refreshQuota(sessionId: string): Promise<{
    quota: QuotaInfoDto | null;
    view: SessionRuntimeSnapshot | null;
  }> {
    return this.controls.refreshQuota(sessionId);
  }

  async reconnectSession(sessionId: string) {
    return this.controls.reconnectSession(sessionId);
  }

  async compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    return this.controls.compactSession(sessionId, options);
  }

  async rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    return this.controls.rewindSession(sessionId, options);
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
    return this.controls.forkSession(sessionId, options);
  }

  async getThreadGoal(
    sessionId: string,
  ): Promise<
    | { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null }
    | { ok: false; error: string }
  > {
    return this.controls.getThreadGoal(sessionId);
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<
    | { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null }
    | { ok: false; error: string }
  > {
    return this.controls.setThreadGoal(sessionId, options);
  }

  async clearThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; cleared: boolean; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  > {
    return this.controls.clearThreadGoal(sessionId);
  }

  async startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    return this.controls.startCodeReview(sessionId, target);
  }

  getAuthFlow(sessionId: string): RuntimeAuthFlowDto | null {
    return this.auth.getAuthFlow(sessionId);
  }

  async checkRemoteAuthStatus(sessionId: string): Promise<RuntimeAuthStatusDto | null> {
    return this.auth.checkRemoteAuthStatus(sessionId);
  }

  async startRemoteAuth(
    sessionId: string,
    options?: { methodId?: string; logoutFirst?: boolean },
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    return this.auth.startRemoteAuth(sessionId, options);
  }

  async submitRemoteAuthCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    return this.auth.submitRemoteAuthCode(sessionId, code);
  }

  async cancelRemoteAuth(sessionId: string): Promise<boolean> {
    return this.auth.cancelRemoteAuth(sessionId);
  }

  async logoutSession(
    sessionId: string,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    return this.auth.logoutSession(sessionId);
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
