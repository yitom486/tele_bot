import { hostToolPressure } from "./session-memory";
import { ProjectMcp } from "../mcp/project-mcp";
import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import { SessionEvents } from "./session-events";
import { SessionConnection } from "./session-connection";
import { SessionHealth } from "./session-health";
import { SessionPrompts } from "./session-prompts";
import { AcpSessionControls } from "./session-controls";
import {
  AcpClient,
  parseAcpConfigOptions,
  type AcpAgentQuota,
  type AcpAvailableCommand,
  type AcpCompactSessionOptions,
  type AcpConfigOption,
  type AcpDisconnectOptions,
  type AcpForkSessionOptions,
  type AcpPromptContentBlock,
  type AcpRewindSessionOptions,
  type AcpSteerOptions,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type { PromptAudioInput, SessionRecord } from "../domain/models";
import type { ListLocalSessionsPortResult, McpProviderPort, SessionRepositoryPort } from "../ports/outbound";
import type { ReviewTargetDto, ThreadGoalDto } from "../shared/contracts";
import { isAntigravityRuntimeId } from "../shared/gateway-env";
import {
  applyModelVariantFamilies,
  authenticateCompat,
  extractSessionMeta,
  getRuntimeModelVariantFamilies,
  logoutCompat,
  probeQuotaCompat,
  withSessionControls,
  type RuntimeCapabilities,
} from "./compatibility";
import { resolveRuntimeInfo } from "./runtime-catalog";

import type {
  AcpClientFactory,
  ManagedSession,
  SessionLifecycleListener,
  QuotaProbe,
  SessionRuntimeView,
  TurnEventSink,
} from "./managed-session";
import { SessionDiscovery } from "./session-discovery";
import { SessionQuota } from "./session-quota";
export type {
  AcpClientLike,
  AcpClientFactory,
  SessionLifecycleListener,
  QuotaProbe,
  SessionRuntimeView,
  TurnEventSink,
  ContextUsageInfo,
  PermissionPromptRequest,
} from "./managed-session";

function parseCachedCommands(raw?: string | null): AcpAvailableCommand[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is AcpAvailableCommand =>
        Boolean(item) && typeof item === "object" && typeof (item as AcpAvailableCommand).name === "string",
    );
  } catch {
    return [];
  }
}

const DEFAULT_ACP_CLIENT_FACTORY: AcpClientFactory = (opts) => new AcpClient(opts);

export class SessionManager {
  private readonly projects: ProjectMcp;
  private readonly managed = new Map<string, ManagedSession>();
  private readonly runtimeCommandsCache = new Map<string, AcpAvailableCommand[]>();
  private disposed = false;
  private readonly connection: SessionConnection;
  private readonly health: SessionHealth;
  private readonly controls: AcpSessionControls;
  private readonly prompts: SessionPrompts;
  private readonly discovery: SessionDiscovery;
  private readonly quota: SessionQuota;

  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener = {},
    clientFactory: AcpClientFactory = DEFAULT_ACP_CLIENT_FACTORY,
    mcpProviders: readonly McpProviderPort[] = [],
    quotaProbe: QuotaProbe = probeQuotaCompat,
    traceMcp?: import("../ports/telemetry").TraceMcp,
  ) {
    this.projects = new ProjectMcp(config, hostToolPressure, traceMcp);
    this.discovery = new SessionDiscovery(
      config,
      clientFactory,
      clientFactory === DEFAULT_ACP_CLIENT_FACTORY,
      this.managed,
    );
    this.quota = new SessionQuota(config, repo, listener, quotaProbe);
    const events = new SessionEvents(repo, listener, this.runtimeCommandsCache);
    const view = (id: string) => this.getRuntimeView(id);
    const open = (id: string) => this.openOrRestoreSession(id);
    const isDisposed = () => this.disposed;
    this.connection = new SessionConnection({
      config,
      repo,
      listener,
      clientFactory,
      mcpProviders,
      projectProvider: this.projects,
      quotaProbe,
      events,
      isDisposed,
      quota: this.quota,
      runtimeCommandsCache: this.runtimeCommandsCache,
      getOrCreateManaged: (record) => this.getOrCreateManaged(record),
      getRuntimeView: view,
    });
    this.controls = new AcpSessionControls(config, repo, listener, this.managed, events, open, view);
    this.prompts = new SessionPrompts(this.managed, config, this.connection, open);
    this.health = new SessionHealth(config, repo, listener, this.managed, this.connection, isDisposed);
  }

  startHealthLoop(): void {
    return this.health.startHealthLoop();
  }

  stopHealthLoop(): void {
    return this.health.stopHealthLoop();
  }

  private getOrCreateManaged(record: SessionRecord): ManagedSession {
    let entry = this.managed.get(record.id);
    if (!entry) {
      let cachedConfig: AcpConfigOption[] = [];
      let cachedCaps: RuntimeCapabilities | null = null;
      if (record.configSnapshotJson) {
        try {
          cachedConfig = parseAcpConfigOptions(JSON.parse(record.configSnapshotJson));
        } catch {
          cachedConfig = [];
        }
      }
      if (record.capabilitiesJson) {
        try {
          cachedCaps = JSON.parse(record.capabilitiesJson) as RuntimeCapabilities;
        } catch {
          cachedCaps = null;
        }
      }

      let cachedCommands = parseCachedCommands(record.availableCommandsJson);
      if (cachedCommands.length > 0) {
        if (!this.runtimeCommandsCache.has(record.runtimeId)) {
          this.runtimeCommandsCache.set(record.runtimeId, cachedCommands);
        }
      } else {
        const runtimeCached = this.runtimeCommandsCache.get(record.runtimeId);
        if (runtimeCached && runtimeCached.length > 0) {
          cachedCommands = runtimeCached;
        } else {
          const dbFallback = parseCachedCommands(
            this.repo.getLatestAvailableCommandsByRuntime?.(record.runtimeId),
          );
          if (dbFallback.length > 0) {
            this.runtimeCommandsCache.set(record.runtimeId, dbFallback);
            cachedCommands = dbFallback;
          }
        }
      }

      entry = {
        record,
        client: null,
        handle: null,
        capabilities: cachedCaps,
        sessionModes: undefined,
        hasNativeModeConfigOption: false,
        rawConfigOptions: cachedConfig,
        configOptions: applyModelVariantFamilies(
          cachedConfig,
          getRuntimeModelVariantFamilies(record.runtimeId),
        ),
        availableCommands: cachedCommands,
        quota: null,
        quotaRefreshInFlight: null,
        contextUsage: null,
        threadGoal: null,
        resourceReport: null,
        lastActivityAt: record.updatedAt,
        activeTurnSink: null,
        pendingPermissions: new Map(),
        pendingElicitations: new Map(),
        handledUpdateRaws: new WeakSet(),
        resources: null,
        connectLock: null,
        intentionalDisconnect: false,
        awaitingAuth: false,
        authRequests: 0,
      };
      this.managed.set(record.id, entry);
    } else {
      entry.record = record;
    }
    return entry;
  }

  getRuntimeView(sessionId: string): SessionRuntimeView | null {
    const dbRecord = this.repo.getSessionById(sessionId);
    if (!dbRecord) return null;
    const entry = this.getOrCreateManaged(dbRecord);
    const runtimeInfo = resolveRuntimeInfo(
      dbRecord.runtimeId,
      this.config.runtimes.overrides[dbRecord.runtimeId],
    );

    const baseCapabilities: RuntimeCapabilities = entry.capabilities ?? {
      runtimeId: dbRecord.runtimeId,
      protocolVersion: 1,
      supportsResume: false,
      supportsLoad: false,
      supportsImages: false,
      supportsAudio: false,
      supportsEmbeddedContext: false,
      supportsCodeMode: false,
      supportsConfigOptions: entry.configOptions.length > 0,
      supportsModelSwitch: false,
      supportsThinkingSwitch: false,
      supportsModeSwitch: false,
      supportsSlashCommands: entry.availableCommands.length > 0,
      supportsQuota: false,
      authMethods: [],
    };
    const liveSessionCaps =
      entry.handle && entry.client?.isConnected
        ? entry.client.capabilitiesFor?.(entry.handle.sessionId)
        : undefined;
    const capabilities = withSessionControls(
      baseCapabilities,
      entry.client?.isConnected ? entry.handle?.controls : undefined,
    );
    const liveCapabilities: RuntimeCapabilities = liveSessionCaps?.audioPromptSupport
      ? {
          ...capabilities,
          supportsAudio: liveSessionCaps.audioPromptSupport === "supported",
          audioPromptSupport: liveSessionCaps.audioPromptSupport,
        }
      : capabilities;

    const meta = extractSessionMeta(entry.configOptions);

    return {
      record: dbRecord,
      runtimeName: runtimeInfo?.name ?? dbRecord.runtimeId,
      connectionStatus:
        entry.awaitingAuth && !entry.handle
          ? "awaiting_auth"
          : entry.client
            ? entry.client.currentStatus
            : "idle",
      isTurnRunning: entry.activeTurnSink !== null,
      capabilities: liveCapabilities,
      configOptions: entry.configOptions,
      meta,
      availableCommands: entry.availableCommands,
      quota: entry.quota,
      contextUsage: entry.contextUsage,
      threadGoal: entry.threadGoal,
      resourceReport: entry.resourceReport,
      lastRestoreMethod: entry.lastRestoreMethod,
      lastOpenReport: entry.lastOpenReport,
      lastActivityAt: entry.lastActivityAt,
      lastError: entry.lastError,
    };
  }

  async openOrRestoreSession(sessionId: string): Promise<Result<SessionRuntimeView, AppError>> {
    return this.connection.openOrRestoreSession(sessionId);
  }

  async sendPrompt(
    sessionId: string,
    promptText: string,
    options:
      | {
          timeoutMs?: number;
          idleTimeoutMs?: number;
          maxDurationMs?: number;
          images?: Array<{ mimeType: string; data: string }>;
          audios?: PromptAudioInput[];
          audioFallbackText?: string;
          blocks?: AcpPromptContentBlock[];
        }
      | undefined,
    sink?: TurnEventSink,
  ): Promise<Result<unknown, AppError>> {
    return this.prompts.sendPrompt(sessionId, promptText, options, sink);
  }

  async cancelTurn(sessionId: string): Promise<Result<void, AppError>> {
    return this.prompts.cancelTurn(sessionId);
  }

  async steerPrompt(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions & { audios?: PromptAudioInput[]; audioFallbackText?: string },
  ): Promise<Result<unknown, AppError>> {
    return this.prompts.steerPrompt(sessionId, promptText, options);
  }

  async compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.controls.compactSession(sessionId, options);
  }

  async rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.controls.rewindSession(sessionId, options);
  }

  async forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<{ acpSessionId: string }, AppError>> {
    return this.controls.forkSession(sessionId, options);
  }

  async getThreadGoal(sessionId: string): Promise<Result<ThreadGoalDto | null, AppError>> {
    return this.controls.getThreadGoal(sessionId);
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<Result<ThreadGoalDto | null, AppError>> {
    return this.controls.setThreadGoal(sessionId, options);
  }

  async clearThreadGoal(sessionId: string): Promise<Result<{ cleared: boolean }, AppError>> {
    return this.controls.clearThreadGoal(sessionId);
  }

  async startCodeReview(sessionId: string, target: ReviewTargetDto): Promise<Result<unknown, AppError>> {
    return this.controls.startCodeReview(sessionId, target);
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    return this.controls.setConfigOption(sessionId, configId, value);
  }

  async setSessionMode(sessionId: string, modeId: string): Promise<Result<SessionRuntimeView, AppError>> {
    return this.controls.setSessionMode(sessionId, modeId);
  }

  setApprovalMode(sessionId: string, mode: ApprovalMode): SessionRuntimeView | null {
    const updated = this.repo.updateSessionRecord(sessionId, { approvalMode: mode });
    if (!updated) return null;
    const entry = this.getOrCreateManaged(updated);
    entry.record = updated;
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return this.getRuntimeView(sessionId);
  }

  setDisplayPreferences(
    sessionId: string,
    prefs: { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
  ): SessionRuntimeView | null {
    const updated = this.repo.updateSessionRecord(sessionId, prefs);
    if (!updated) return null;
    const entry = this.getOrCreateManaged(updated);
    entry.record = updated;
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return this.getRuntimeView(sessionId);
  }

  setManualTitle(sessionId: string, title: string | null): SessionRuntimeView | null {
    const updated = this.repo.setSessionCustomTitle(sessionId, title);
    if (!updated) return null;
    const entry = this.getOrCreateManaged(updated);
    entry.record = updated;
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return this.getRuntimeView(sessionId);
  }

  ensureInitialAutoTitle(sessionId: string, promptText: string): void {
    const dbRecord = this.repo.getSessionById(sessionId);
    if (!dbRecord || dbRecord.titleLocked || dbRecord.customTitle || dbRecord.agentTitle) return;
    const singleLine = promptText
      .replace(/\[用户上传[^\]]+\]/g, "")
      .replace(/[`*_#>\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!singleLine) return;
    const autoTitle = singleLine.length > 24 ? `${singleLine.slice(0, 23)}…` : singleLine;
    const updated = this.repo.setSessionAgentTitle(sessionId, autoTitle);
    if (updated) {
      const entry = this.getOrCreateManaged(updated);
      entry.record = updated;
      void this.listener.onConfigOrMetaChanged?.(sessionId);
    }
  }

  async refreshQuota(sessionId: string): Promise<AcpAgentQuota | null> {
    const record = this.repo.getSessionById(sessionId);
    return record ? this.quota.refresh(this.getOrCreateManaged(record)) : null;
  }

  async authenticate(sessionId: string, methodId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.client || !entry.client.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "请先连接会话后再执行认证" } };
    }
    entry.authRequests++;
    try {
      return await authenticateCompat(entry.client as AcpClient, methodId);
    } finally {
      entry.authRequests--;
      entry.lastActivityAt = Date.now();
    }
  }

  async logout(sessionId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.client || !entry.client.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "请先连接会话后再退出登录" } };
    }
    entry.authRequests++;
    const res = await logoutCompat(entry.client as AcpClient).finally(() => {
      entry.authRequests--;
      entry.lastActivityAt = Date.now();
    });
    if (res.ok) {
      entry.quota = null;
      this.repo.appendEventLog({
        sessionId,
        kind: "auth_logout",
        summary: `Logged out ACP runtime ${entry.record.runtimeId}`,
      });
      void this.listener.onConfigOrMetaChanged?.(sessionId);
    }
    return res;
  }

  async projectConfig(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult> {
    const session = this.repo.getSessionById(sessionId);
    if (this.disposed || !session || session.archived) return { ok: false, error: "会话不可用" };
    const busy = () => {
      const entry = this.managed.get(sessionId);
      const current = this.repo.getSessionById(sessionId);
      return Boolean(this.disposed || !current || current.archived ||
        current.workspaceRoot !== session.workspaceRoot || current.ownerPrincipalId !== session.ownerPrincipalId ||
        current.runtimeId !== session.runtimeId || this.repo.peekPendingPrompt(sessionId) ||
        entry?.connectLock || entry?.activeTurnSink || entry?.compaction || entry?.authRequests ||
        entry?.pendingPermissions.size || entry?.pendingElicitations.size);
    };
    try {
      return await this.projects.inspect(session, change, busy,
        () => this.disconnectSession(sessionId, "manual reconnect", { keepProcessWarm: false }),
        () => this.managed.get(sessionId)?.resources?.documents);
    } catch {
      return { ok: false, error: "项目目录不可用或超出允许范围。" };
    }
  }

  async reconnectSession(sessionId: string): Promise<Result<SessionRuntimeView, AppError>> {
    await this.disconnectSession(sessionId, "manual reconnect");
    return this.openOrRestoreSession(sessionId);
  }

  listManagedSnapshots(): SessionRuntimeView[] {
    const snapshots: SessionRuntimeView[] = [];
    for (const sessionId of this.managed.keys()) {
      const view = this.getRuntimeView(sessionId);
      if (view) snapshots.push(view);
    }
    return snapshots;
  }

  async invalidateRuntimeAuth(runtimeId: string, options?: { reason?: string }): Promise<string[]> {
    const affected: string[] = [];
    const targetIsAgy = isAntigravityRuntimeId(runtimeId);
    for (const [sessionId, entry] of this.managed) {
      const matches =
        entry.record.runtimeId === runtimeId ||
        (targetIsAgy && isAntigravityRuntimeId(entry.record.runtimeId));
      if (!matches) continue;

      entry.quota = null;
      entry.awaitingAuth = false;
      if (!entry.activeTurnSink) {
        entry.lastError = undefined;
        await this.disconnectSession(sessionId, options?.reason ?? "auth changed");
      }
      void this.listener.onConfigOrMetaChanged?.(sessionId);
      affected.push(sessionId);
    }
    return affected;
  }

  async disconnectSession(
    sessionId: string,
    reason = "closed",
    options?: AcpDisconnectOptions,
  ): Promise<void> {
    const entry = this.managed.get(sessionId);
    if (!entry) return;
    entry.connectLock = null;
    await this.connection.releaseConnection(entry, reason, options);
  }

  async archiveSession(sessionId: string): Promise<void> {
    const entry = this.managed.get(sessionId);
    if (entry?.client?.isConnected && entry.handle && entry.capabilities?.supportsClose) {
      this.connection.abortPendingPermissions(entry);
      if (typeof entry.handle.close === "function") {
        await entry.handle.close().catch(() => undefined);
      } else if (typeof entry.client.closeSession === "function") {
        await entry.client.closeSession(entry.handle.sessionId).catch(() => undefined);
      }
    }
    await this.disconnectSession(sessionId, "archived");
    this.projects.forget(sessionId);
    this.repo.archiveSessionRecord(sessionId);
    this.managed.delete(sessionId);
  }

  async runHealthCheckTick(sample?: { now: number; pressure: boolean }): Promise<void> {
    return this.health.runHealthCheckTick(sample);
  }

  async listLocalSessions(
    options: {
      runtimeId?: string;
      cwd?: string;
      cwds?: string[];
      limitPerRuntime?: number;
      forceRefresh?: boolean;
    } = {},
  ): Promise<ListLocalSessionsPortResult> {
    return this.discovery.listLocalSessions(options);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.stopHealthLoop();
    const tasks = [this.discovery.dispose()];
    for (const sessionId of this.managed.keys()) {
      tasks.push(this.disconnectSession(sessionId, "shutdown"));
    }
    await Promise.allSettled(tasks);
    this.managed.clear();
  }
}
