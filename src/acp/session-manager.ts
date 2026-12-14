import {
  AcpClient,
  AcpSessionHandle,
  parseAcpConfigOptions,
  supportsCodeMode,
  type AcpAgentCapabilities,
  type AcpAgentQuota,
  type AcpAvailableCommand,
  type AcpClientOptions,
  type AcpCompactSessionOptions,
  type AcpConfigOption,
  type AcpConnectionStatus,
  type AcpDisconnectOptions,
  type AcpElicitationCompleteNotification,
  type AcpElicitationResponse,
  type AcpForkSessionOptions,
  type AcpHostCapabilities,
  type AcpListSessionsOptions,
  type AcpMcpHealthMonitor,
  type AcpMcpProcessRestartInput,
  type AcpPermissionOutcome,
  type AcpPermissionSecurityWarning,
  type AcpPromptContentBlock,
  type AcpRewindSessionOptions,
  type AcpSessionEvent,
  type AcpSessionModes,
  type AcpSessionOpenReport,
  type AcpSessionPage,
  type AcpSessionRestoreMethod,
  type AcpSessionRestorePolicy,
  type AcpSteerOptions,
  type AgentInitializeResponse,
  type AppError,
  type AppResourceReport,
  type Result,
  type TerminalCreateApprovalDecision,
  type TerminalCreateApprovalRequest,
} from "@yitom/acp-client";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  PermissionDecisionOutcome,
  PromptAudioInput,
  SessionMcpAttachment,
  SessionRecord,
} from "../domain/models";
import { mergeMcpServerLists } from "../domain/rules";
import type {
  ListLocalSessionsPortResult,
  McpProviderPort,
  RawLocalRuntimeSessionItem,
  SessionRepositoryPort,
} from "../ports/outbound";
import type {
  ContextUsageDto,
  LocalRuntimeDiscoveryStatusDto,
  ReviewTargetDto,
  ThreadGoalDto,
} from "../shared/contracts";
import {
  acpClientEnvWithGatewaySecretsRemoved,
  isAntigravityRuntimeId,
  isGatewaySecretEnvKey,
  listGatewaySecretKeys,
  omitGatewaySecretEnv,
  withUnifiedRuntimeAuthEnv,
} from "../shared/gateway-env";
import { provisionIsolatedCodexHome } from "./codex-code-mode";
import {
  applyModelVariantFamilies,
  authenticateCompat,
  extractSessionMeta,
  findModeConfigOption,
  formatAcpErrorWithGuidance,
  getRuntimeModelVariantFamilies,
  isReadOnlyToolCall,
  logoutCompat,
  mergeSessionModesIntoConfigOptions,
  pickAutoApproveOptionId,
  probeQuotaCompat,
  probeRuntimeCapabilities,
  setConfigOptionCompat,
  type NormalizedSessionMeta,
  type RuntimeCapabilities,
} from "./compatibility";
import {
  normalizeAcpSessionEvent,
  normalizeSessionUpdate,
  parseThreadGoalObject,
  type NormalizedAgentEvent,
} from "./event-normalizer";
import {
  checkRuntimeAvailability,
  isCodexFamilyRuntime,
  isCodexNativeRuntime,
  resolveRuntimeInfo,
  runtimeSupportsQuota,
} from "./runtime-catalog";

export interface AcpClientLike {
  readonly isConnected: boolean;
  readonly currentStatus: AcpConnectionStatus;
  readonly initializeResponse: AgentInitializeResponse | null;
  readonly resourceReport: AppResourceReport | null;
  readonly capabilities?: AcpAgentCapabilities;
  capabilitiesFor?(sessionId: string): AcpAgentCapabilities;
  connect(): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>>;
  createSession(options?: {
    resumeSessionId?: string | null;
    restorePolicy?: AcpSessionRestorePolicy;
    mcpServers?: unknown[];
    mcpHealth?: AcpMcpHealthMonitor;
    codeMode?: "on" | "off";
    suppressReplayUpdates?: boolean;
  }): Promise<Result<AcpSessionHandle, AppError>>;
  closeSession?(sessionId: string): Promise<Result<void, AppError>>;
  listSessions?(options?: AcpListSessionsOptions): Promise<Result<AcpSessionPage, AppError>>;
  authenticate?(methodId: string): Promise<Result<void, AppError>>;
  logout?(): Promise<Result<void, AppError>>;
  requestAgent?(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Result<unknown, AppError>>;
  getQuota(sessionIdOrOptions?: Parameters<AcpClient["getQuota"]>[0]): Promise<AcpAgentQuota | null>;
  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined;
  disconnect(reason?: string, options?: AcpDisconnectOptions): Promise<void>;
}

export type AcpClientFactory = (options: AcpClientOptions) => AcpClientLike;

export interface PermissionPromptRequest {
  sessionId: string;
  toolCall?: { id?: string; title?: string; kind?: string };
  params: Record<string, unknown>;
  signal: AbortSignal;
  requestKind?: "permission" | "question" | "elicitation";
  nonAutoApprovable?: boolean;
  securityWarning?: AcpPermissionSecurityWarning;
}

export interface SessionLifecycleListener {
  onPermissionPrompt?: (req: PermissionPromptRequest) => Promise<PermissionDecisionOutcome>;
  onAsyncAlert?: (alert: {
    sessionId: string;
    kind: "disconnected" | "error" | "quota_warning" | "auth_required" | "session_restore_fallback";
    message: string;
    authMethods?: RuntimeCapabilities["authMethods"];
  }) => void | Promise<void>;
  onConfigOrMetaChanged?: (sessionId: string) => void | Promise<void>;
}

export interface TurnEventSink {
  onEvent: (event: NormalizedAgentEvent) => void;
  onAutoApproved?: (toolCall: { id?: string; title?: string; kind?: string; optionId: string }) => void;
}

export type ContextUsageInfo = ContextUsageDto;

export interface SessionRuntimeView {
  record: SessionRecord;
  runtimeName: string;
  connectionStatus: AcpConnectionStatus | "idle";
  isTurnRunning: boolean;
  capabilities: RuntimeCapabilities;
  configOptions: AcpConfigOption[];
  meta: NormalizedSessionMeta;
  availableCommands: AcpAvailableCommand[];
  quota: AcpAgentQuota | null;
  contextUsage: ContextUsageInfo | null;
  threadGoal?: ThreadGoalDto | null;
  resourceReport: AppResourceReport | null;
  lastRestoreMethod?: AcpSessionRestoreMethod;
  lastOpenReport?: AcpSessionOpenReport;
  lastActivityAt: number;
  lastError?: string;
}

interface ManagedSession {
  record: SessionRecord;
  client: AcpClientLike | null;
  handle: AcpSessionHandle | null;
  capabilities: RuntimeCapabilities | null;
  sessionModes?: AcpSessionModes;
  hasNativeModeConfigOption: boolean;
  rawConfigOptions: AcpConfigOption[];
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
  quota: AcpAgentQuota | null;
  quotaRefreshInFlight: Promise<AcpAgentQuota | null> | null;
  contextUsage: ContextUsageInfo | null;
  threadGoal?: ThreadGoalDto | null;
  resourceReport: AppResourceReport | null;
  lastRestoreMethod?: AcpSessionRestoreMethod;
  lastOpenReport?: AcpSessionOpenReport;
  lastActivityAt: number;
  lastError?: string;
  activeTurnSink: TurnEventSink | null;
  pendingPermissions: Map<AbortController, (outcome: PermissionDecisionOutcome) => void>;
  pendingElicitations: Map<string, { complete: () => void }>;
  handledUpdateRaws: WeakSet<object>;
  mcpAttachments: SessionMcpAttachment[];
  connectLock: Promise<Result<SessionRuntimeView, AppError>> | null;
  intentionalDisconnect: boolean;
  awaitingAuth: boolean;
}

const INTENTIONAL_DISCONNECT_REASONS =
  /^(idle timeout|archived|manual reconnect|reconnecting|shutdown|closed|connect failed)$/i;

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
  private readonly managed = new Map<string, ManagedSession>();
  private readonly runtimeCommandsCache = new Map<string, AcpAvailableCommand[]>();
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener = {},
    private readonly clientFactory: AcpClientFactory = DEFAULT_ACP_CLIENT_FACTORY,
    private readonly mcpProviders: readonly McpProviderPort[] = [],
  ) {}

  startHealthLoop(): void {
    if (this.healthTimer || this.disposed) return;
    this.healthTimer = setInterval(() => {
      void this.runHealthCheckTick();
    }, this.config.session.healthCheckIntervalMs);
  }

  stopHealthLoop(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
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
        mcpAttachments: [],
        connectLock: null,
        intentionalDisconnect: false,
        awaitingAuth: false,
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
    const capabilities: RuntimeCapabilities = liveSessionCaps?.audioPromptSupport
      ? {
          ...baseCapabilities,
          supportsAudio: liveSessionCaps.audioPromptSupport === "supported",
          audioPromptSupport: liveSessionCaps.audioPromptSupport,
        }
      : baseCapabilities;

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
      capabilities,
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
    const dbRecord = this.repo.getSessionById(sessionId);
    if (!dbRecord || dbRecord.archived) {
      return { ok: false, error: { code: "INVALID_STATE", message: "会话不存在或已归档" } };
    }
    const entry = this.getOrCreateManaged(dbRecord);
    if (entry.client?.isConnected && entry.handle) {
      entry.lastActivityAt = Date.now();
      return { ok: true, value: this.getRuntimeView(sessionId)! };
    }
    if (entry.connectLock) {
      return entry.connectLock;
    }

    // Refresh activity before slow cold starts (e.g. bunx codex-acp / claude) so health checks never reap an in-flight connect
    entry.lastActivityAt = Date.now();
    entry.connectLock = this.connectAndOpenInternal(entry).finally(() => {
      entry.connectLock = null;
    });
    return entry.connectLock;
  }

  private async connectAndOpenInternal(
    entry: ManagedSession,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    const record = entry.record;
    const override = this.config.runtimes.overrides[record.runtimeId];
    const runtimeInfo = resolveRuntimeInfo(record.runtimeId, override);
    if (!runtimeInfo) {
      const msg = `未知或未配置的运行时: ${record.runtimeId}`;
      entry.lastError = msg;
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: msg } };
    }

    if (entry.client) {
      entry.intentionalDisconnect = true;
      try {
        await entry.client.disconnect("reconnecting");
      } catch {
        // ignore
      }
      entry.client = null;
      entry.handle = null;
    }
    await this.disposeSessionMcpAttachments(entry);

    const sessionMcp = await this.resolveSessionMcp(entry);
    entry.mcpAttachments = sessionMcp.attachments;

    let extraCodexEnv: Record<string, string | undefined> | undefined;
    if (
      isCodexFamilyRuntime(record.runtimeId) &&
      record.codeMode === "on" &&
      override?.isolatedCodexCodeModeHome === true &&
      !override?.env?.CODEX_HOME
    ) {
      try {
        const provisioned = await provisionIsolatedCodexHome({
          dataDir: this.config.session.dataDir,
        });
        extraCodexEnv = { CODEX_HOME: provisioned.home };
      } catch (err) {
        this.repo.appendEventLog({
          sessionId: record.id,
          kind: "acp:warn",
          summary: `Isolated CODEX_HOME provision failed: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            400,
          ),
        });
      }
    }

    entry.intentionalDisconnect = false;
    const enableElicitation =
      Boolean(this.listener.onPermissionPrompt) || Boolean(override?.hostCapabilities?.elicitation);
    const effectiveHostCapabilities: AcpHostCapabilities | undefined = enableElicitation
      ? {
          ...(override?.hostCapabilities ?? {}),
          elicitation: {
            form:
              override?.hostCapabilities?.elicitation?.form ??
              Boolean(this.listener.onPermissionPrompt),
            url:
              override?.hostCapabilities?.elicitation?.url ??
              Boolean(this.listener.onPermissionPrompt),
          },
        }
      : override?.hostCapabilities;

    const mergedExtraEnv = extraCodexEnv
      ? { ...(override?.env ?? {}), ...extraCodexEnv }
      : override?.env;
    const runtimeExtraEnv = withUnifiedRuntimeAuthEnv(record.runtimeId, mergedExtraEnv);

    const client = this.clientFactory({
      runtime: runtimeInfo,
      workspaceRoot: record.workspaceRoot,
      processScopeKey: `tele_bot:${record.id}`,
      ...(this.config.session.reuseWarmProcess ? { reuseWarmProcess: true } : {}),
      dataDir: this.config.session.dataDir,
      clientInfo: { name: "tele_bot", version: "0.1.0" },
      proxy: override?.proxy,
      env: acpClientEnvWithGatewaySecretsRemoved(runtimeExtraEnv, process.env),
      terminalEnv: {
        policy: override?.terminalEnv?.policy ?? "inherit",
        ...(override?.terminalEnv?.allowedEnvKeys?.length
          ? { allowedEnvKeys: override.terminalEnv.allowedEnvKeys }
          : {}),
        blockedEnvKeys: [
          ...listGatewaySecretKeys(process.env),
          ...(override?.terminalEnv?.blockedEnvKeys ?? []),
        ],
        envFilter: (key) => !isGatewaySecretEnvKey(key),
      },
      ...(override?.maxReadBytes ? { maxReadBytes: override.maxReadBytes } : {}),
      requestTimeoutMs: this.config.session.requestTimeoutMs,
      promptIdleTimeoutMs: this.config.session.promptIdleTimeoutMs,
      promptMaxDurationMs: this.config.session.promptMaxDurationMs,
      resources: override?.resources,
      ...(effectiveHostCapabilities ? { hostCapabilities: effectiveHostCapabilities } : {}),
      callbacks: {
        onStatusChange: (status, detail) => {
          if (status === "error" && detail) {
            entry.lastError = detail;
            this.repo.appendEventLog({
              sessionId: record.id,
              kind: "error",
              summary: detail,
            });
          }
          if (status === "disconnected" && detail && !this.disposed) {
            const isIntentional =
              entry.intentionalDisconnect ||
              INTENTIONAL_DISCONNECT_REASONS.test(detail.trim());
            if (isIntentional) {
              this.repo.appendEventLog({
                sessionId: record.id,
                kind: "session_idle",
                summary: detail,
              });
              void this.listener.onConfigOrMetaChanged?.(record.id);
            } else {
              void this.listener.onAsyncAlert?.({
                sessionId: record.id,
                kind: "disconnected",
                message: detail,
              });
            }
          }
        },
        onStderrLine: (line) => {
          if (/error|fatal|unauthorized/i.test(line)) {
            this.repo.appendEventLog({
              sessionId: record.id,
              kind: "stderr",
              summary: line.slice(0, 400),
            });
          }
        },
        onLog: (level, message, meta) => {
          if (level === "warn" || level === "error" || message.startsWith("mcp.recovery.")) {
            this.repo.appendEventLog({
              sessionId: record.id,
              kind: `acp:${level}`,
              summary: message.slice(0, 400),
              payload: meta,
            });
          }
        },
        onPermissionRequest: (payload) => this.handlePermissionRequest(entry, payload),
        onBeforeTerminalCreate: (payload) => this.handleBeforeTerminalCreate(entry, payload),
        ...(sessionMcp.onColdRestart ? { onMcpColdRestart: sessionMcp.onColdRestart } : {}),
        ...(enableElicitation
          ? {
              onElicitationRequest: (payload) => this.handleElicitationRequest(entry, payload),
              onElicitationComplete: (params) => this.handleElicitationComplete(entry, params),
            }
          : {}),
        onSessionEvent: (event) => this.handleSessionEvent(entry, event),
        onSessionUpdate: (params) => this.handleSessionUpdate(entry, params),
      },
    });

    entry.client = client;
    const connectRes = await client.connect();
    if (!connectRes.ok) {
      entry.lastError = formatAcpErrorWithGuidance(connectRes.error);
      await client.disconnect("connect failed").catch(() => undefined);
      await this.disposeSessionMcpAttachments(entry);
      entry.client = null;
      return { ok: false, error: connectRes.error };
    }

    const init = connectRes.value.init;
    const capsRecord = (init.agentCapabilities ?? {}) as Record<string, unknown>;
    const desiredCodeMode: CodeModeSetting | undefined =
      record.codeMode === "on" && supportsCodeMode(capsRecord) ? "on" : undefined;

    const requestedAcpSessionId = record.acpSessionId;
    const sessionRes = await client.createSession({
      resumeSessionId: requestedAcpSessionId,
      mcpServers: sessionMcp.mcpServers,
      ...(sessionMcp.mcpHealth ? { mcpHealth: sessionMcp.mcpHealth } : {}),
      codeMode: desiredCodeMode,
      suppressReplayUpdates: true,
    });

    if (!sessionRes.ok) {
      const formattedError = formatAcpErrorWithGuidance(sessionRes.error);
      entry.lastError = formattedError;
      if (
        sessionRes.error.code === "UNAUTHORIZED" ||
        sessionRes.error.nextAction === "authenticate"
      ) {
        const preCaps = probeRuntimeCapabilities({
          runtimeId: record.runtimeId,
          initResponse: init,
          configOptions: [],
        });
        entry.capabilities = preCaps;
        entry.quota = null;
        entry.awaitingAuth = true;
        entry.intentionalDisconnect = true;
        await client.disconnect("auth required").catch(() => undefined);
        await this.disposeSessionMcpAttachments(entry);
        entry.client = null;
        entry.handle = null;
        void this.listener.onAsyncAlert?.({
          sessionId: record.id,
          kind: "auth_required",
          message: formattedError,
          authMethods: preCaps.authMethods,
        });
        void this.listener.onConfigOrMetaChanged?.(record.id);
      } else {
        entry.awaitingAuth = false;
      }
      return { ok: false, error: sessionRes.error };
    }

    const handle = sessionRes.value;
    entry.awaitingAuth = false;
    const openReport = handle.openReport;
    entry.handle = handle;
    entry.lastRestoreMethod = handle.restoreMethod;
    entry.lastOpenReport = openReport;
    entry.resourceReport = handle.resourceReport ?? client.resourceReport;
    const rawHandleOptions = parseAcpConfigOptions(handle.configOptions);
    entry.sessionModes = handle.modes
      ? { ...handle.modes, availableModes: [...(handle.modes.availableModes ?? [])] }
      : undefined;
    entry.hasNativeModeConfigOption = Boolean(findModeConfigOption(rawHandleOptions));
    this.setEntryConfigOptions(entry, rawHandleOptions);
    const liveCommands =
      handle.availableCommands ?? client.getAvailableCommands(handle.sessionId) ?? [];
    if (liveCommands.length > 0) {
      entry.availableCommands = liveCommands;
      this.runtimeCommandsCache.set(record.runtimeId, liveCommands);
    }
    entry.lastError = undefined;
    entry.lastActivityAt = Date.now();

    // Apply defaultConfigOptions on brand new sessions
    if (handle.restoreMethod === "new" && override?.defaultConfigOptions) {
      for (const [cfgId, cfgVal] of Object.entries(override.defaultConfigOptions)) {
        if (
          entry.configOptions.some((o) => o.configId === cfgId) ||
          entry.rawConfigOptions.some((o) => o.configId === cfgId)
        ) {
          const applied = await setConfigOptionCompat(
            handle,
            entry.rawConfigOptions,
            cfgId,
            cfgVal,
            { runtimeId: record.runtimeId },
          );
          if (applied.ok) {
            this.setEntryConfigOptions(entry, applied.updatedOptions);
          }
        }
      }
    }

    // Best-effort non-blocking quota check with short grace window (never slow down session open)
    const INITIAL_QUOTA_WAIT_MS = 350;
    let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
    const initialQuotaEnv: NodeJS.ProcessEnv = {
      ...omitGatewaySecretEnv(process.env),
      ...runtimeExtraEnv,
    };
    const initialQuotaPromise = probeQuotaCompat(
      client as AcpClient,
      record.runtimeId,
      handle.sessionId,
      { env: initialQuotaEnv },
    ).catch(() => null);

    const quota = await Promise.race([
      initialQuotaPromise.finally(() => {
        if (initialQuotaTimer) {
          clearTimeout(initialQuotaTimer);
          initialQuotaTimer = null;
        }
      }),
      new Promise<null>((resolve) => {
        initialQuotaTimer = setTimeout(() => {
          initialQuotaTimer = null;
          resolve(null);
        }, INITIAL_QUOTA_WAIT_MS);
      }),
    ]);

    if (quota) {
      entry.quota = quota;
    } else {
      void initialQuotaPromise.then((lateQuota) => {
        if (!lateQuota) return;
        if (entry.client !== client || entry.handle !== handle) return;
        entry.quota = lateQuota;
        if (entry.capabilities && !entry.capabilities.supportsQuota) {
          entry.capabilities = { ...entry.capabilities, supportsQuota: true };
          this.repo.updateSessionRecord(record.id, {
            capabilitiesJson: JSON.stringify(entry.capabilities),
          });
        }
        if (lateQuota.status === "warning" || lateQuota.status === "exhausted") {
          void this.listener.onAsyncAlert?.({
            sessionId: record.id,
            kind: "quota_warning",
            message:
              lateQuota.message ??
              `额度预警 (${lateQuota.primaryWindow?.percentLeft ?? 0}% remaining)`,
          });
        }
        void this.listener.onConfigOrMetaChanged?.(record.id);
      });
    }

    const capabilities = probeRuntimeCapabilities({
      runtimeId: record.runtimeId,
      initResponse: init,
      configOptions: entry.configOptions,
      availableCommands: entry.availableCommands,
      quotaSupportedHint: quota !== null || runtimeSupportsQuota(record.runtimeId),
      agentCapabilities: client.capabilities,
      modes: handle.modes,
    });
    entry.capabilities = capabilities;

    const updated = this.repo.updateSessionRecord(record.id, {
      acpSessionId: handle.sessionId,
      configSnapshotJson: JSON.stringify(entry.configOptions),
      capabilitiesJson: JSON.stringify(capabilities),
      ...(entry.availableCommands.length > 0
        ? { availableCommandsJson: JSON.stringify(entry.availableCommands) }
        : {}),
    });
    if (updated) entry.record = updated;

    this.repo.appendEventLog({
      sessionId: record.id,
      kind: "session_opened",
      summary: `${record.runtimeId} (${handle.restoreMethod}) -> ${handle.sessionId}`,
    });

    const restoreFellBack = openReport
      ? Boolean(openReport.requestedSessionId && !openReport.sessionRestored)
      : Boolean(requestedAcpSessionId && handle.restoreMethod === "new");

    if (restoreFellBack) {
      const attemptsSummary = openReport?.restoreAttempts?.length
        ? openReport.restoreAttempts
            .map((a) => `${a.method}${a.error ? `: ${a.error}` : ""}`)
            .join("；")
        : undefined;
      const fallbackMessage = attemptsSummary
        ? `未能恢复原会话上下文（${attemptsSummary}），已自动开启全新 ACP 会话，之前未落盘的对话记忆不会延续。`
        : "未能恢复原会话上下文，已自动开启全新 ACP 会话，之前未落盘的对话记忆不会延续。";

      this.repo.appendEventLog({
        sessionId: record.id,
        kind: "session_restore_fallback",
        summary: fallbackMessage.slice(0, 400),
        payload: openReport,
      });
      void this.listener.onAsyncAlert?.({
        sessionId: record.id,
        kind: "session_restore_fallback",
        message: fallbackMessage,
      });
    }

    return { ok: true, value: this.getRuntimeView(record.id)! };
  }

  private requestInteractivePermission(
    entry: ManagedSession,
    req: {
      toolCall?: { id?: string; title?: string; kind?: string };
      params: Record<string, unknown>;
      signal?: AbortSignal;
      requestKind?: "permission" | "question" | "elicitation";
      nonAutoApprovable?: boolean;
      securityWarning?: AcpPermissionSecurityWarning;
    },
  ): Promise<PermissionDecisionOutcome> {
    if (!this.listener.onPermissionPrompt) {
      return Promise.resolve({ outcome: "cancelled" });
    }

    const controller = new AbortController();
    const signal = req.signal
      ? AbortSignal.any([req.signal, controller.signal])
      : controller.signal;

    return new Promise<PermissionDecisionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: PermissionDecisionOutcome) => {
        if (settled) return;
        settled = true;
        entry.pendingPermissions.delete(controller);
        resolve(outcome);
      };

      entry.pendingPermissions.set(controller, finish);
      signal.addEventListener("abort", () => finish({ outcome: "cancelled" }), { once: true });

      this.listener
        .onPermissionPrompt!({
          sessionId: entry.record.id,
          toolCall: req.toolCall,
          params: req.params,
          signal,
          ...(req.requestKind ? { requestKind: req.requestKind } : {}),
          ...(req.nonAutoApprovable ? { nonAutoApprovable: true } : {}),
          ...(req.securityWarning ? { securityWarning: req.securityWarning } : {}),
        })
        .then(finish)
        .catch(() => finish({ outcome: "cancelled" }));
    });
  }

  private async handlePermissionRequest(
    entry: ManagedSession,
    payload: {
      sessionId?: string;
      toolCall?: { id?: string; title?: string; kind?: string };
      params: Record<string, unknown>;
      signal?: AbortSignal;
      kind?: "permission" | "question" | "elicitation";
      nonAutoApprovable?: boolean;
      securityWarning?: AcpPermissionSecurityWarning;
    },
  ): Promise<AcpPermissionOutcome> {
    const mode = entry.record.approvalMode;
    const allowId = pickAutoApproveOptionId(payload.params);
    const paramsToolCall =
      payload.params.toolCall && typeof payload.params.toolCall === "object"
        ? (payload.params.toolCall as Record<string, unknown>)
        : undefined;
    const rawInput =
      paramsToolCall?.rawInput && typeof paramsToolCall.rawInput === "object"
        ? (paramsToolCall.rawInput as Record<string, unknown>)
        : undefined;
    const hasStructuredQuestions =
      (Array.isArray(payload.params.questions) && payload.params.questions.length > 0) ||
      (Array.isArray(rawInput?.questions) && rawInput.questions.length > 0) ||
      paramsToolCall?.name === "AskUserQuestion";
    const effectiveRequestKind =
      payload.kind ?? (hasStructuredQuestions ? "question" : undefined);
    const nonAutoApprovable =
      payload.nonAutoApprovable === true ||
      effectiveRequestKind === "question" ||
      hasStructuredQuestions;

    if (!nonAutoApprovable && mode === "auto_all" && allowId) {
      entry.activeTurnSink?.onAutoApproved?.({
        id: payload.toolCall?.id,
        title: payload.toolCall?.title,
        kind: payload.toolCall?.kind,
        optionId: allowId,
      });
      return { outcome: "selected", optionId: allowId };
    }

    if (
      !nonAutoApprovable &&
      mode === "auto_readonly" &&
      isReadOnlyToolCall(payload.toolCall) &&
      allowId
    ) {
      entry.activeTurnSink?.onAutoApproved?.({
        id: payload.toolCall?.id,
        title: payload.toolCall?.title,
        kind: payload.toolCall?.kind,
        optionId: allowId,
      });
      return { outcome: "selected", optionId: allowId };
    }

    if (!this.listener.onPermissionPrompt) {
      return !nonAutoApprovable && allowId && mode !== "ask"
        ? { outcome: "selected", optionId: allowId }
        : { outcome: "cancelled" };
    }

    const decision = await this.requestInteractivePermission(entry, {
      toolCall: payload.toolCall,
      params: payload.params,
      signal: payload.signal,
      requestKind: effectiveRequestKind,
      nonAutoApprovable,
      securityWarning: payload.securityWarning,
    });
    if (decision.outcome === "selected") {
      return {
        outcome: "selected",
        optionId: decision.optionId,
        ...(decision.answers && Object.keys(decision.answers).length > 0
          ? { answers: decision.answers }
          : {}),
      };
    }
    return { outcome: "cancelled" };
  }

  private async handleBeforeTerminalCreate(
    entry: ManagedSession,
    payload: TerminalCreateApprovalRequest,
  ): Promise<TerminalCreateApprovalDecision> {
    if (entry.record.approvalMode === "auto_all") {
      return { allowed: true };
    }
    if (!this.listener.onPermissionPrompt) {
      return {
        allowed: false,
        reason: "当前审批模式需要人工确认终端命令，但未启用交互审批",
      };
    }

    const cmdDisplay = [payload.command, ...(payload.args ?? [])].join(" ").trim();
    const shortCmd = cmdDisplay.length > 80 ? `${cmdDisplay.slice(0, 77)}...` : cmdDisplay;
    const rawInput = {
      command: payload.command,
      ...(payload.args?.length ? { args: payload.args } : {}),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
      workspaceRoot: payload.workspaceRoot,
    };

    const outcome = await this.requestInteractivePermission(entry, {
      toolCall: {
        id: `term:${Date.now()}`,
        title: `终端执行: ${shortCmd}`,
        kind: "execute",
      },
      params: {
        options: [{ optionId: "allow_once", kind: "allow_once", name: "✅ 允许执行" }],
        toolCall: { rawInput },
      },
      signal: payload.signal,
    });

    return outcome.outcome === "selected" && outcome.optionId === "allow_once"
      ? { allowed: true }
      : { allowed: false, reason: "用户拒绝执行终端命令" };
  }

  private async handleElicitationRequest(
    entry: ManagedSession,
    payload: {
      sessionId?: string;
      requestId?: string | number;
      mode: string;
      message: string;
      params: Record<string, unknown>;
      signal: AbortSignal;
    },
  ): Promise<AcpElicitationResponse> {
    this.repo.appendEventLog({
      sessionId: entry.record.id,
      kind: "elicitation_request",
      summary: `${payload.mode || "unknown"}: ${payload.message}`.slice(0, 400),
      payload: payload.params,
    });

    if (payload.signal.aborted) {
      return { action: "cancel" };
    }
    if (!this.listener.onPermissionPrompt) {
      return { action: "decline" };
    }

    const mode: "url" | "form" = payload.mode === "url" ? "url" : "form";
    const url = typeof payload.params.url === "string" ? payload.params.url : undefined;
    const elicitationId =
      typeof payload.params.elicitationId === "string" ? payload.params.elicitationId : undefined;
    const requestedSchema =
      payload.params.requestedSchema && typeof payload.params.requestedSchema === "object"
        ? (payload.params.requestedSchema as Record<string, unknown>)
        : undefined;
    const completeController = new AbortController();
    let completedExternally = false;

    if (elicitationId) {
      entry.pendingElicitations.set(elicitationId, {
        complete: () => {
          completedExternally = true;
          completeController.abort("elicitation_complete");
        },
      });
    }

    const combinedSignal = AbortSignal.any([payload.signal, completeController.signal]);
    try {
      const outcome = await this.requestInteractivePermission(entry, {
        toolCall: {
          id: elicitationId ? `elicit:${elicitationId}` : `elicit:${Date.now()}`,
          title: mode === "url" ? "外部链接确认" : "表单信息确认",
          kind: mode === "url" ? "elicitation_url" : "elicitation_form",
        },
        requestKind: "elicitation",
        nonAutoApprovable: true,
        params: {
          options: [
            { optionId: "accept", name: mode === "form" ? "✅ 提交表单" : "✅ 已完成 / 确认" },
            { optionId: "decline", name: "🚫 拒绝" },
          ],
          elicitation: {
            mode,
            message: payload.message,
            ...(url ? { url } : {}),
            ...(elicitationId ? { elicitationId } : {}),
            ...(requestedSchema ? { requestedSchema } : {}),
          },
          toolCall: {
            rawInput: {
              message: payload.message,
              ...(url ? { url } : {}),
              ...(elicitationId ? { elicitationId } : {}),
            },
          },
        },
        signal: combinedSignal,
      });

      if (completedExternally) return { action: "accept" };
      if (outcome.outcome === "selected" && outcome.optionId === "accept") {
        if (mode === "form" && outcome.formContent && Object.keys(outcome.formContent).length > 0) {
          return { action: "accept", content: outcome.formContent };
        }
        return { action: "accept" };
      }
      if (outcome.outcome === "selected" && outcome.optionId === "decline") {
        return { action: "decline" };
      }
      return { action: "cancel" };
    } finally {
      if (elicitationId) {
        entry.pendingElicitations.delete(elicitationId);
      }
    }
  }

  private handleElicitationComplete(
    entry: ManagedSession,
    params: AcpElicitationCompleteNotification,
  ): void {
    this.repo.appendEventLog({
      sessionId: entry.record.id,
      kind: "elicitation_complete",
      summary: params.elicitationId,
      payload: params,
    });
    const waiter = entry.pendingElicitations.get(params.elicitationId);
    if (waiter) {
      entry.pendingElicitations.delete(params.elicitationId);
      waiter.complete();
    }
  }

  private setEntryConfigOptions(entry: ManagedSession, rawOptions: AcpConfigOption[]): void {
    const merged = mergeSessionModesIntoConfigOptions(rawOptions, entry.sessionModes);
    entry.rawConfigOptions = merged;
    entry.configOptions = applyModelVariantFamilies(
      merged,
      getRuntimeModelVariantFamilies(entry.record.runtimeId),
    );
  }

  private handleSessionEvent(entry: ManagedSession, sdkEvent: AcpSessionEvent): void {
    if ("isReplay" in sdkEvent && sdkEvent.isReplay === true) return;
    const normalized = normalizeAcpSessionEvent(sdkEvent);
    if (!normalized) return;

    // Mark raw update payload as handled when `onSessionUpdate` would normalize the exact same update
    const rawObj =
      "raw" in sdkEvent && sdkEvent.raw && typeof sdkEvent.raw === "object"
        ? (sdkEvent.raw as Record<string, unknown>)
        : undefined;
    const rawUpdate =
      rawObj?.update && typeof rawObj.update === "object"
        ? (rawObj.update as Record<string, unknown>)
        : undefined;
    const rawSessionUpdate =
      typeof rawUpdate?.sessionUpdate === "string" ? rawUpdate.sessionUpdate : undefined;
    if (
      rawObj &&
      (rawSessionUpdate === sdkEvent.type ||
        (sdkEvent.type === "context_usage" && rawSessionUpdate === "usage_update") ||
        (sdkEvent.type === "message_item" && rawSessionUpdate === "agent_message_item"))
    ) {
      entry.handledUpdateRaws.add(rawObj);
    }

    entry.lastActivityAt = Date.now();
    this.applyNormalizedEvent(entry, normalized);
  }

  private handleSessionUpdate(entry: ManagedSession, params: Record<string, unknown>): void {
    if (entry.handledUpdateRaws.has(params)) return;
    entry.lastActivityAt = Date.now();
    const event = normalizeSessionUpdate(params);
    if (!event) return;
    this.applyNormalizedEvent(entry, event);
  }

  private applyNormalizedEvent(entry: ManagedSession, event: NormalizedAgentEvent): void {
    if (event.type === "config_updated") {
      this.setEntryConfigOptions(entry, event.configOptions);
      if (entry.capabilities) {
        const meta = extractSessionMeta(entry.configOptions);
        entry.capabilities = {
          ...entry.capabilities,
          supportsConfigOptions: entry.configOptions.length > 0,
          supportsModelSwitch: Boolean(meta.modelOption && (meta.modelOption.options?.length ?? 0) > 0),
          supportsThinkingSwitch: Boolean(meta.thinkingOption),
          supportsModeSwitch: Boolean(meta.modeOption),
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "mode_updated") {
      if (entry.sessionModes) {
        entry.sessionModes = {
          ...entry.sessionModes,
          currentModeId: event.currentModeId,
        };
      }
      const hasModeOpt = entry.rawConfigOptions.some(
        (opt) => opt.category === "mode" || opt.configId === "mode",
      );
      const updatedRaw = hasModeOpt
        ? entry.rawConfigOptions.map((opt) =>
            opt.category === "mode" || opt.configId === "mode"
              ? { ...opt, currentValue: event.currentModeId }
              : opt,
          )
        : entry.rawConfigOptions;
      this.setEntryConfigOptions(entry, updatedRaw);
      if (entry.capabilities) {
        const meta = extractSessionMeta(entry.configOptions);
        entry.capabilities = {
          ...entry.capabilities,
          supportsModeSwitch: Boolean(meta.modeOption),
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "commands_updated") {
      entry.availableCommands = event.commands;
      if (event.commands.length > 0) {
        this.runtimeCommandsCache.set(entry.record.runtimeId, event.commands);
      }
      if (entry.capabilities) {
        entry.capabilities = {
          ...entry.capabilities,
          supportsSlashCommands: event.commands.length > 0,
        };
      }
      this.repo.updateSessionRecord(entry.record.id, {
        availableCommandsJson: JSON.stringify(event.commands),
        capabilitiesJson: entry.capabilities ? JSON.stringify(entry.capabilities) : undefined,
      });
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "session_info_updated") {
      const incomingTitle = event.title?.trim();
      if (incomingTitle) {
        const updated = this.repo.setSessionAgentTitle(entry.record.id, incomingTitle);
        if (updated) entry.record = updated;
        if (!entry.record.titleLocked) {
          void this.listener.onConfigOrMetaChanged?.(entry.record.id);
        }
      }
    } else if (event.type === "usage_updated") {
      const u = event.usage;
      const promptTokens = typeof u.promptTokens === "number" ? u.promptTokens : undefined;
      const used =
        typeof u.used === "number"
          ? u.used
          : typeof u.usedTokens === "number"
            ? u.usedTokens
            : promptTokens !== undefined
              ? promptTokens
              : typeof u.inputTokens === "number"
                ? u.inputTokens + (typeof u.outputTokens === "number" ? u.outputTokens : 0)
                : undefined;
      const size =
        typeof u.size === "number"
          ? u.size
          : typeof u.maxTokens === "number"
            ? u.maxTokens
            : undefined;
      if (used !== undefined) {
        entry.contextUsage = {
          used,
          ...(size !== undefined ? { size } : {}),
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(typeof u.inputTokens === "number" ? { inputTokens: u.inputTokens } : {}),
          ...(typeof u.outputTokens === "number" ? { outputTokens: u.outputTokens } : {}),
          ...(typeof u.cachedReadTokens === "number" ? { cachedReadTokens: u.cachedReadTokens } : {}),
          ...(typeof u.cachedWriteTokens === "number"
            ? { cachedWriteTokens: u.cachedWriteTokens }
            : {}),
          ...(typeof u.costUsd === "number" ? { costUsd: u.costUsd } : {}),
        };
      }
    } else if (event.type === "thread_goal_updated") {
      entry.threadGoal = event.state === "cleared" ? null : event.goal;
      void this.listener.onConfigOrMetaChanged?.(entry.record.id);
    } else if (event.type === "notice" && event.level === "quota") {
      void this.listener.onAsyncAlert?.({
        sessionId: entry.record.id,
        kind: "quota_warning",
        message: event.text,
      });
    }

    entry.activeTurnSink?.onEvent(event);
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
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (entry.activeTurnSink) {
      return { ok: false, error: { code: "INVALID_STATE", message: "当前会话正在生成中，请先停止或等待完成" } };
    }

    entry.activeTurnSink = sink ?? null;
    entry.lastActivityAt = Date.now();

    let resolvedBlocks = options?.blocks;
    if (!resolvedBlocks && options?.audios && options.audios.length > 0) {
      const blocks: AcpPromptContentBlock[] = [];
      if (promptText.trim()) {
        blocks.push({ type: "text", text: promptText });
      }
      for (const img of options.images ?? []) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
      }
      for (const aud of options.audios) {
        blocks.push({ type: "audio", mimeType: aud.mimeType, data: aud.data });
      }
      resolvedBlocks = blocks;
    }

    const promptOptions = {
      idleTimeoutMs: options?.idleTimeoutMs ?? this.config.session.promptIdleTimeoutMs,
      maxDurationMs: options?.maxDurationMs ?? this.config.session.promptMaxDurationMs,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(!resolvedBlocks && options?.images !== undefined ? { images: options.images } : {}),
      ...(resolvedBlocks !== undefined ? { blocks: resolvedBlocks } : {}),
      ...(options?.audioFallbackText ? { audioFallbackText: options.audioFallbackText } : {}),
    };

    try {
      const res = await entry.handle.prompt(resolvedBlocks ? "" : promptText, promptOptions);
      entry.lastActivityAt = Date.now();
      if (!res.ok) {
        entry.lastError = formatAcpErrorWithGuidance(res.error);
      } else {
        entry.lastError = undefined;
      }
      return res;
    } finally {
      entry.activeTurnSink = null;
      this.abortPendingPermissions(entry);
    }
  }

  async cancelTurn(sessionId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "当前会话未连接" } };
    }
    this.abortPendingPermissions(entry);
    return entry.handle.cancel();
  }

  async steerPrompt(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions & { audios?: PromptAudioInput[]; audioFallbackText?: string },
  ): Promise<Result<unknown, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client?.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "当前会话未连接" } };
    }
    if (!entry.capabilities?.supportsNativeSteer) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持原生中途插队 (steer)" },
      };
    }
    const maybeSteer = (entry.handle as AcpSessionHandle & {
      steer?: (text: string, opts?: AcpSteerOptions) => Promise<Result<unknown, AppError>>;
    }).steer;
    if (typeof maybeSteer !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 steer" },
      };
    }
    entry.lastActivityAt = Date.now();
    let steerOptions: AcpSteerOptions | undefined = options;
    let steerText = promptText;
    if (options?.audios && options.audios.length > 0 && !options.blocks) {
      const blocks: AcpPromptContentBlock[] = [];
      if (promptText.trim()) blocks.push({ type: "text", text: promptText });
      for (const img of options.images ?? []) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
      }
      for (const aud of options.audios) {
        blocks.push({ type: "audio", mimeType: aud.mimeType, data: aud.data });
      }
      steerText = "";
      steerOptions = {
        blocks,
        ...(options.audioFallbackText ? { audioFallbackText: options.audioFallbackText } : {}),
      };
    }
    const res = await maybeSteer.call(entry.handle, steerText, steerOptions);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
    }
    return res;
  }

  async compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!entry.capabilities?.supportsCompact) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持主动压缩上下文 (compact)" },
      };
    }
    const maybeCompact = (entry.handle as AcpSessionHandle & {
      compact?: (opts?: AcpCompactSessionOptions) => Promise<Result<unknown, AppError>>;
    }).compact;
    if (typeof maybeCompact !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 compact" },
      };
    }
    entry.lastActivityAt = Date.now();
    const compactOpts =
      options?.instructions && entry.capabilities.supportsCompactionInstructions
        ? { instructions: options.instructions }
        : undefined;
    const res = await maybeCompact.call(entry.handle, compactOpts);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "session_compacted",
      summary: compactOpts?.instructions
        ? `Compacted context with instructions (${compactOpts.instructions.slice(0, 120)})`
        : "Compacted context",
    });
    return res;
  }

  async rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!entry.capabilities?.supportsRewind) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持回退轮次 (rewind)" },
      };
    }
    const maybeRewind = (entry.handle as AcpSessionHandle & {
      rewind?: (opts?: AcpRewindSessionOptions) => Promise<Result<unknown, AppError>>;
    }).rewind;
    if (typeof maybeRewind !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 rewind" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await maybeRewind.call(entry.handle, options);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "session_rewound",
      summary: `Rewound session (${JSON.stringify(options ?? { numTurns: 1 })})`,
    });
    return res;
  }

  async forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<{ acpSessionId: string }, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!entry.capabilities?.supportsFork) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持会话分叉 (fork)" },
      };
    }
    const maybeFork = (entry.handle as AcpSessionHandle & {
      fork?: (opts?: AcpForkSessionOptions) => Promise<Result<AcpSessionHandle, AppError>>;
    }).fork;
    if (typeof maybeFork !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 fork" },
      };
    }
    entry.lastActivityAt = Date.now();
    const forkOpts: AcpForkSessionOptions = {
      cwd: options?.cwd ?? entry.record.workspaceRoot,
      ...(options?.upToMessageId ? { upToMessageId: options.upToMessageId } : {}),
      ...(options?.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
      ...(options?.beforeTurnId ? { beforeTurnId: options.beforeTurnId } : {}),
    };
    const res = await maybeFork.call(entry.handle, forkOpts);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const forkedAcpSessionId = res.value.sessionId;
    // Close forked handle on source client (without deleting persisted session) so the new
    // SessionRecord opens in its own strictly isolated AcpClient process.
    if (entry.client?.closeSession && forkedAcpSessionId !== entry.handle.sessionId) {
      await entry.client.closeSession(forkedAcpSessionId).catch(() => undefined);
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "session_forked",
      summary: `Forked ACP session ${entry.handle.sessionId} -> ${forkedAcpSessionId}`,
    });
    return { ok: true, value: { acpSessionId: forkedAcpSessionId } };
  }

  async getThreadGoal(sessionId: string): Promise<Result<ThreadGoalDto | null, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持线程目标 (thread/goal)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/get", {
      threadId: entry.handle.sessionId,
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { goal?: unknown } | null | undefined;
    const goal = parseThreadGoalObject(payload?.goal);
    entry.threadGoal = goal;
    return { ok: true, value: goal };
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<Result<ThreadGoalDto | null, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持设置线程目标 (thread/goal/set)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/set", {
      threadId: entry.handle.sessionId,
      origin: "user",
      objective: options.objective,
      ...(options.status ? { status: options.status } : {}),
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { goal?: unknown } | null | undefined;
    const goal = parseThreadGoalObject(payload?.goal) ?? { objective: options.objective };
    entry.threadGoal = goal;
    this.repo.appendEventLog({
      sessionId,
      kind: "thread_goal_set",
      summary: `Set thread goal: ${goal.objective.slice(0, 160)}`,
    });
    return { ok: true, value: goal };
  }

  async clearThreadGoal(sessionId: string): Promise<Result<{ cleared: boolean }, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持清除线程目标 (thread/goal/clear)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/clear", {
      threadId: entry.handle.sessionId,
      origin: "user",
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { cleared?: boolean } | null | undefined;
    entry.threadGoal = null;
    this.repo.appendEventLog({
      sessionId,
      kind: "thread_goal_cleared",
      summary: "Cleared thread goal",
    });
    return { ok: true, value: { cleared: Boolean(payload?.cleared ?? true) } };
  }

  async startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持原生代码评审 (review/start)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const rpcTarget =
      target.type === "commit"
        ? { type: "commit", sha: target.sha, title: target.title ?? null }
        : target;
    const res = await entry.client.requestAgent("review/start", {
      threadId: entry.handle.sessionId,
      target: rpcTarget,
      delivery: "inline",
    });
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "code_review_started",
      summary: `Started Codex review (${target.type})`,
    });
    return res;
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId)!;
    if (!entry.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }

    const existingOpt = (
      entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions
    ).find((opt) => opt.configId === configId);
    const isModeTarget = existingOpt?.category === "mode" || configId === "mode";
    const preferSetModeForModeOption = Boolean(
      entry.sessionModes?.availableModes?.length && !entry.hasNativeModeConfigOption,
    );

    const res = await setConfigOptionCompat(
      entry.handle,
      entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions,
      configId,
      value,
      {
        runtimeId: entry.record.runtimeId,
        sessionModes: entry.sessionModes,
        preferSetModeForModeOption,
      },
    );
    if (!res.ok) {
      return {
        ok: false,
        error: { code: "ACP_PROTOCOL_ERROR", message: res.error ?? "修改配置失败" },
      };
    }

    if (isModeTarget && entry.sessionModes) {
      entry.sessionModes = {
        ...entry.sessionModes,
        currentModeId: String(value),
      };
    }
    this.setEntryConfigOptions(entry, res.updatedOptions);
    this.repo.updateSessionRecord(sessionId, {
      configSnapshotJson: JSON.stringify(entry.configOptions),
    });
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return { ok: true, value: this.getRuntimeView(sessionId)! };
  }

  async setSessionMode(
    sessionId: string,
    modeId: string,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId)!;
    if (!entry.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }

    const maybeSetMode = (entry.handle as AcpSessionHandle & {
      setMode?: (id: string) => Promise<Result<unknown, AppError>>;
    }).setMode;
    if (typeof maybeSetMode !== "function") {
      return { ok: false, error: { code: "ACP_UNSUPPORTED", message: "当前会话不支持切换模式" } };
    }

    const res = await maybeSetMode.call(entry.handle, modeId);
    if (!res.ok) {
      return res;
    }

    if (entry.sessionModes) {
      entry.sessionModes = {
        ...entry.sessionModes,
        currentModeId: modeId,
      };
    }
    const baseOptions = entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions;
    const hasModeOpt = baseOptions.some((opt) => opt.category === "mode" || opt.configId === "mode");
    const updatedRaw = hasModeOpt
      ? baseOptions.map((opt) =>
          opt.category === "mode" || opt.configId === "mode"
            ? { ...opt, currentValue: modeId }
            : opt,
        )
      : baseOptions;
    if (hasModeOpt || entry.sessionModes) {
      this.setEntryConfigOptions(entry, updatedRaw);
      this.repo.updateSessionRecord(sessionId, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
      });
    }
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return { ok: true, value: this.getRuntimeView(sessionId)! };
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
    const dbRecord = this.repo.getSessionById(sessionId);
    if (!dbRecord) return null;
    const entry = this.getOrCreateManaged(dbRecord);

    if (entry.quotaRefreshInFlight) {
      return entry.quotaRefreshInFlight;
    }

    const override = this.config.runtimes.overrides[dbRecord.runtimeId];
    const quotaEnv: NodeJS.ProcessEnv = {
      ...omitGatewaySecretEnv(process.env),
      ...withUnifiedRuntimeAuthEnv(dbRecord.runtimeId, override?.env),
    };
    const task = (async () => {
      const q = await probeQuotaCompat(
        entry.client as AcpClient | null,
        dbRecord.runtimeId,
        entry.handle?.sessionId,
        { force: true, env: quotaEnv },
      );
      if (!q) {
        console.warn(
          `[acp] quota probe returned null runtime=${dbRecord.runtimeId} connected=${Boolean(entry.client?.isConnected)}`,
        );
      } else if (q.status === "unavailable" || q.status === "unauthorized") {
        console.warn(
          `[acp] quota ${q.status} runtime=${dbRecord.runtimeId}: ${q.message ?? "no message"}`,
        );
      }
      if (q) {
        entry.quota = q;
        if (entry.capabilities && !entry.capabilities.supportsQuota) {
          entry.capabilities = { ...entry.capabilities, supportsQuota: true };
          this.repo.updateSessionRecord(sessionId, {
            capabilitiesJson: JSON.stringify(entry.capabilities),
          });
        }
        if (q.status === "warning" || q.status === "exhausted") {
          void this.listener.onAsyncAlert?.({
            sessionId,
            kind: "quota_warning",
            message: q.message ?? `额度预警 (${q.primaryWindow?.percentLeft ?? 0}% remaining)`,
          });
        }
        return q;
      }
      return entry.quota;
    })().finally(() => {
      if (entry.quotaRefreshInFlight === task) {
        entry.quotaRefreshInFlight = null;
      }
    });

    entry.quotaRefreshInFlight = task;
    return task;
  }

  async authenticate(sessionId: string, methodId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.client || !entry.client.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "请先连接会话后再执行认证" } };
    }
    return authenticateCompat(entry.client as AcpClient, methodId);
  }

  async logout(sessionId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.client || !entry.client.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "请先连接会话后再退出登录" } };
    }
    const res = await logoutCompat(entry.client as AcpClient);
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

  async reconnectSession(sessionId: string): Promise<Result<SessionRuntimeView, AppError>> {
    const entry = this.managed.get(sessionId);
    if (entry?.client) {
      entry.intentionalDisconnect = true;
      this.abortPendingPermissions(entry);
      await entry.client.disconnect("manual reconnect").catch(() => undefined);
      entry.client = null;
      entry.handle = null;
    }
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

  async invalidateRuntimeAuth(
    runtimeId: string,
    options?: { reason?: string },
  ): Promise<string[]> {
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

  private async disposeSessionMcpAttachments(entry: ManagedSession): Promise<void> {
    if (entry.mcpAttachments.length === 0) return;
    const attachments = entry.mcpAttachments;
    entry.mcpAttachments = [];
    await Promise.allSettled(attachments.map((att) => att.dispose?.()));
  }

  private async resolveSessionMcp(entry: ManagedSession): Promise<{
    attachments: SessionMcpAttachment[];
    mcpServers: Record<string, unknown>[];
    mcpHealth?: AcpMcpHealthMonitor;
    onColdRestart?: (input: AcpMcpProcessRestartInput) => Promise<void>;
  }> {
    const record = entry.record;
    const override = this.config.runtimes.overrides[record.runtimeId];
    if (this.mcpProviders.length === 0) {
      return {
        attachments: [],
        mcpServers: mergeMcpServerLists(this.config.mcp.servers, override?.mcpServers ?? []),
      };
    }

    const attachments: SessionMcpAttachment[] = [];
    const serverLists: Array<ReadonlyArray<Record<string, unknown>>> = [];
    let mcpHealth: AcpMcpHealthMonitor | undefined;
    let healthWarned = false;
    const coldRestartHandlers: Array<(input: unknown) => Promise<void>> = [];

    const ctx = {
      session: record,
      runtimeId: record.runtimeId,
      workspaceRoot: record.workspaceRoot,
      codeMode: record.codeMode,
      orchestrationMode: this.config.mcp.orchestrationMode,
    };

    for (const provider of this.mcpProviders) {
      try {
        const attachment = await provider.resolveForSession(ctx);
        if (!attachment) continue;
        attachments.push(attachment);
        if (attachment.mcpServers.length > 0) {
          serverLists.push(attachment.mcpServers);
        }
        if (attachment.mcpHealth) {
          if (!mcpHealth) {
            mcpHealth = attachment.mcpHealth as AcpMcpHealthMonitor;
          } else if (!healthWarned) {
            healthWarned = true;
            this.repo.appendEventLog({
              sessionId: record.id,
              kind: "mcp:warn",
              summary: `Multiple MCP health monitors returned; keeping first monitor and ignoring monitor from ${provider.id}`,
            });
          }
        }
        if (attachment.onColdRestart) {
          coldRestartHandlers.push(attachment.onColdRestart);
        }
      } catch (err) {
        this.repo.appendEventLog({
          sessionId: record.id,
          kind: "mcp:error",
          summary: `MCP provider ${provider.id} failed: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            400,
          ),
        });
      }
    }

    const mcpServers =
      serverLists.length > 0
        ? mergeMcpServerLists(...serverLists)
        : mergeMcpServerLists(this.config.mcp.servers, override?.mcpServers ?? []);

    const onColdRestart =
      coldRestartHandlers.length > 0
        ? async (input: AcpMcpProcessRestartInput) => {
            for (const fn of coldRestartHandlers) {
              await fn(input);
            }
          }
        : undefined;

    return { attachments, mcpServers, mcpHealth, onColdRestart };
  }

  async disconnectSession(
    sessionId: string,
    reason = "closed",
    options?: AcpDisconnectOptions,
  ): Promise<void> {
    const entry = this.managed.get(sessionId);
    if (!entry) return;
    entry.intentionalDisconnect = true;
    this.abortPendingPermissions(entry);
    if (entry.client) {
      await entry.client.disconnect(reason, options).catch(() => undefined);
      entry.client = null;
      entry.handle = null;
    }
    await this.disposeSessionMcpAttachments(entry);
  }

  async archiveSession(sessionId: string): Promise<void> {
    const entry = this.managed.get(sessionId);
    if (entry?.client?.isConnected && entry.handle && entry.capabilities?.supportsClose) {
      this.abortPendingPermissions(entry);
      if (typeof entry.handle.close === "function") {
        await entry.handle.close().catch(() => undefined);
      } else if (typeof entry.client.closeSession === "function") {
        await entry.client.closeSession(entry.handle.sessionId).catch(() => undefined);
      }
    }
    await this.disconnectSession(sessionId, "archived");
    this.repo.archiveSessionRecord(sessionId);
    this.managed.delete(sessionId);
  }

  private abortPendingPermissions(entry: ManagedSession): void {
    for (const [controller, finish] of entry.pendingPermissions) {
      controller.abort("session_cancelled");
      finish({ outcome: "cancelled" });
    }
    entry.pendingPermissions.clear();
    entry.pendingElicitations.clear();
  }

  async runHealthCheckTick(): Promise<void> {
    const now = Date.now();
    const idleTimeout = this.config.session.idleTimeoutMs;

    for (const [sessionId, entry] of this.managed) {
      if (entry.connectLock) continue;
      if (!entry.client) continue;

      if (!entry.client.isConnected && entry.client.currentStatus !== "connecting") {
        entry.handle = null;
        entry.client = null;
        await this.disposeSessionMcpAttachments(entry);
        if (this.config.notifications.notifyOnDisconnect) {
          void this.listener.onAsyncAlert?.({
            sessionId,
            kind: "disconnected",
            message: "ACP 后台连接已断开，发送下一条消息或点击重连即可自动恢复上下文。",
          });
        }
        continue;
      }

      if (!entry.activeTurnSink && now - entry.lastActivityAt > idleTimeout) {
        await this.disconnectSession(sessionId, "idle timeout");
        void this.listener.onConfigOrMetaChanged?.(sessionId);
      }
    }
  }

  private readonly localSessionsCache = new Map<
    string,
    {
      expiresAt: number;
      items: RawLocalRuntimeSessionItem[];
      status: LocalRuntimeDiscoveryStatusDto;
    }
  >();

  async listLocalSessions(options: {
    runtimeId?: string;
    cwd?: string;
    cwds?: string[];
    limitPerRuntime?: number;
    forceRefresh?: boolean;
  } = {}): Promise<ListLocalSessionsPortResult> {
    const rawTargetRuntimeIds = options.runtimeId
      ? [options.runtimeId]
      : [...new Set(this.config.runtimes.enabled)];
    // Codex ACP and Codex Native read the same local ~/.codex store; avoid slow duplicate bunx probing.
    const targetRuntimeIds =
      !options.runtimeId && rawTargetRuntimeIds.includes("codex-native")
        ? rawTargetRuntimeIds.filter((id) => id !== "codex-acp")
        : rawTargetRuntimeIds;
    const limitPerRuntime = Math.min(Math.max(options.limitPerRuntime ?? 30, 1), 100);
    const isSingleRuntime = targetRuntimeIds.length === 1;
    const probeTimeoutMs = isSingleRuntime ? 10_000 : 6_000;
    const CACHE_TTL_MS = 30_000;

    const probeOneRuntime = async (
      runtimeId: string,
    ): Promise<{
      items: RawLocalRuntimeSessionItem[];
      status: LocalRuntimeDiscoveryStatusDto;
    }> => {
      const runtimeInfo = resolveRuntimeInfo(runtimeId, this.config.runtimes.overrides[runtimeId]);
      const runtimeName = runtimeInfo?.name ?? runtimeId;
      if (!runtimeInfo) {
        return {
          items: [],
          status: { runtimeId, runtimeName, status: "unavailable", count: 0, error: "未知运行时" },
        };
      }

      const cacheKey = `${runtimeId}|${options.cwd ?? "__all__"}`;
      if (!options.forceRefresh) {
        const cached = this.localSessionsCache.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
          return { items: cached.items, status: cached.status };
        }
      }

      // Reuse an existing connected client for this runtime when available (zero-spawn fast path),
      // unless no client is connected yet and local binary/auth probe says unavailable.
      let reusableClient: AcpClientLike | null = null;
      for (const managed of this.managed.values()) {
        if (
          managed.record.runtimeId === runtimeId &&
          managed.client?.isConnected &&
          typeof managed.client.listSessions === "function"
        ) {
          reusableClient = managed.client;
          break;
        }
      }

      if (!reusableClient && this.clientFactory === DEFAULT_ACP_CLIENT_FACTORY) {
        const avail = checkRuntimeAvailability(runtimeId, this.config);
        if (!avail?.commandFound) {
          return {
            items: [],
            status: {
              runtimeId,
              runtimeName,
              status: "unavailable",
              count: 0,
              error: "未安装本地 CLI",
            },
          };
        }
      }

      let tempClient: AcpClientLike | null = null;
      let timedOut = false;
      const runProbe = async (): Promise<{
        items: RawLocalRuntimeSessionItem[];
        status: LocalRuntimeDiscoveryStatusDto;
      }> => {
        try {
          let client = reusableClient;
          if (!client) {
            const override = this.config.runtimes.overrides[runtimeId];
            const probeCwd =
              options.cwd ?? options.cwds?.[0] ?? this.config.workspaces.defaultWorkspace;
            const probeRuntimeEnv = withUnifiedRuntimeAuthEnv(runtimeId, override?.env);
            tempClient = this.clientFactory({
              runtime: runtimeInfo,
              workspaceRoot: probeCwd,
              processScopeKey: `tele_bot:list:${runtimeId}:${crypto.randomUUID().slice(0, 8)}`,
              dataDir: this.config.session.dataDir,
              clientInfo: { name: "tele_bot", version: "0.1.0" },
              proxy: override?.proxy,
              env: acpClientEnvWithGatewaySecretsRemoved(probeRuntimeEnv, process.env),
              requestTimeoutMs: probeTimeoutMs,
            });
            const connectRes = await tempClient.connect();
            if (timedOut) {
              return {
                items: [],
                status: { runtimeId, runtimeName, status: "error", count: 0, error: "探测超时" },
              };
            }
            if (!connectRes.ok) {
              return {
                items: [],
                status: {
                  runtimeId,
                  runtimeName,
                  status: "error",
                  count: 0,
                  error: connectRes.error.message,
                },
              };
            }
            client = tempClient;
          }

          if (typeof client.listSessions !== "function") {
            return {
              items: [],
              status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
            };
          }

          const deduped = new Map<string, RawLocalRuntimeSessionItem>();
          const collectPage = (page: AcpSessionPage, fallbackCwd: string) => {
            for (const s of page.sessions ?? []) {
              if (!s?.sessionId) continue;
              if (deduped.has(s.sessionId)) continue;
              deduped.set(s.sessionId, {
                runtimeId,
                runtimeName,
                acpSessionId: s.sessionId,
                cwd: s.cwd || fallbackCwd,
                title: s.title ?? null,
                updatedAt: s.updatedAt ?? null,
              });
            }
          };

          const queryCwds = options.cwd
            ? [options.cwd]
            : [...new Set((options.cwds ?? []).filter(Boolean))].slice(0, 6);

          if (options.cwd) {
            const listed = await client.listSessions({ cwd: options.cwd });
            if (!listed.ok) {
              const unsupported = listed.error.code === "ACP_UNSUPPORTED";
              return {
                items: [],
                status: {
                  runtimeId,
                  runtimeName,
                  status: unsupported ? "unsupported" : "error",
                  count: 0,
                  ...(unsupported ? {} : { error: listed.error.message }),
                },
              };
            }
            collectPage(listed.value, options.cwd);
          } else {
            const globalRes = await client.listSessions({});
            if (globalRes.ok) {
              collectPage(globalRes.value, this.config.workspaces.defaultWorkspace);
            } else if (globalRes.error.code === "ACP_UNSUPPORTED") {
              return {
                items: [],
                status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
              };
            }

            if (deduped.size === 0 && queryCwds.length > 0) {
              let lastErr: string | undefined = globalRes.ok ? undefined : globalRes.error.message;
              let anyOk = globalRes.ok;
              for (const dir of queryCwds) {
                if (timedOut) break;
                const res = await client.listSessions({ cwd: dir });
                if (res.ok) {
                  anyOk = true;
                  collectPage(res.value, dir);
                } else if (res.error.code === "ACP_UNSUPPORTED") {
                  return {
                    items: [],
                    status: { runtimeId, runtimeName, status: "unsupported", count: 0 },
                  };
                } else {
                  lastErr = res.error.message;
                }
              }
              if (!anyOk && lastErr) {
                return {
                  items: [],
                  status: { runtimeId, runtimeName, status: "error", count: 0, error: lastErr },
                };
              }
            }
          }

          const items = [...deduped.values()].slice(0, limitPerRuntime);
          const result = {
            items,
            status: { runtimeId, runtimeName, status: "ok" as const, count: items.length },
          };
          this.localSessionsCache.set(cacheKey, {
            expiresAt: Date.now() + CACHE_TTL_MS,
            ...result,
          });
          return result;
        } catch (err) {
          return {
            items: [],
            status: {
              runtimeId,
              runtimeName,
              status: "error",
              count: 0,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        } finally {
          if (tempClient) {
            await tempClient.disconnect("listSessions complete").catch(() => undefined);
          }
        }
      };

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<{
        items: RawLocalRuntimeSessionItem[];
        status: LocalRuntimeDiscoveryStatusDto;
      }>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (tempClient) {
            void tempClient.disconnect("listSessions timeout").catch(() => undefined);
          }
          resolve({
            items: [],
            status: {
              runtimeId,
              runtimeName,
              status: "error",
              count: 0,
              error: `探测超时 (${Math.round(probeTimeoutMs / 1000)}s)`,
            },
          });
        }, probeTimeoutMs);
        timer.unref?.();
      });

      try {
        return await Promise.race([runProbe(), timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const settled = await Promise.all(targetRuntimeIds.map((id) => probeOneRuntime(id)));
    return {
      items: settled.flatMap((r) => r.items),
      runtimes: settled.map((r) => r.status),
    };
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.stopHealthLoop();
    const tasks: Promise<void>[] = [];
    for (const sessionId of this.managed.keys()) {
      tasks.push(this.disconnectSession(sessionId, "shutdown"));
    }
    await Promise.allSettled(tasks);
    this.managed.clear();
  }
}
