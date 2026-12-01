import {
  AcpClient,
  AcpSessionHandle,
  parseAcpConfigOptions,
  supportsCodeMode,
  type AcpAgentQuota,
  type AcpAvailableCommand,
  type AcpClientOptions,
  type AcpConfigOption,
  type AcpConnectionStatus,
  type AcpPermissionOutcome,
  type AcpSessionOpenReport,
  type AcpSessionRestoreMethod,
  type AcpSessionRestorePolicy,
  type AgentInitializeResponse,
  type AppError,
  type AppResourceReport,
  type Result,
} from "@yitom/acp-client";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type { SessionRecord } from "../domain/models";
import type { SessionRepositoryPort } from "../ports/outbound";
import { acpClientEnvWithGatewaySecretsRemoved } from "../shared/gateway-env";
import {
  authenticateCompat,
  extractSessionMeta,
  formatAcpErrorWithGuidance,
  isReadOnlyToolCall,
  pickAutoApproveOptionId,
  probeQuotaCompat,
  probeRuntimeCapabilities,
  setConfigOptionCompat,
  type NormalizedSessionMeta,
  type RuntimeCapabilities,
} from "./compatibility";
import { normalizeSessionUpdate, type NormalizedAgentEvent } from "./event-normalizer";
import { resolveRuntimeInfo } from "./runtime-catalog";

export interface AcpClientLike {
  readonly isConnected: boolean;
  readonly currentStatus: AcpConnectionStatus;
  readonly initializeResponse: AgentInitializeResponse | null;
  readonly resourceReport: AppResourceReport | null;
  connect(): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>>;
  createSession(options?: {
    resumeSessionId?: string | null;
    restorePolicy?: AcpSessionRestorePolicy;
    mcpServers?: unknown[];
    codeMode?: "on" | "off";
  }): Promise<Result<AcpSessionHandle, AppError>>;
  closeSession?(sessionId: string): Promise<Result<void, AppError>>;
  getQuota(sessionId?: string): Promise<AcpAgentQuota | null>;
  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined;
  disconnect(reason?: string): Promise<void>;
}

export type AcpClientFactory = (options: AcpClientOptions) => AcpClientLike;

export interface PermissionPromptRequest {
  sessionId: string;
  toolCall?: { id?: string; title?: string; kind?: string };
  params: Record<string, unknown>;
  signal: AbortSignal;
}

export interface SessionLifecycleListener {
  onPermissionPrompt?: (req: PermissionPromptRequest) => Promise<AcpPermissionOutcome>;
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

export interface ContextUsageInfo {
  used: number;
  size?: number;
}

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
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
  quota: AcpAgentQuota | null;
  contextUsage: ContextUsageInfo | null;
  resourceReport: AppResourceReport | null;
  lastRestoreMethod?: AcpSessionRestoreMethod;
  lastOpenReport?: AcpSessionOpenReport;
  lastActivityAt: number;
  lastError?: string;
  activeTurnSink: TurnEventSink | null;
  pendingPermissions: Map<AbortController, (outcome: AcpPermissionOutcome) => void>;
  connectLock: Promise<Result<SessionRuntimeView, AppError>> | null;
  intentionalDisconnect: boolean;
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

export class SessionManager {
  private readonly managed = new Map<string, ManagedSession>();
  private readonly runtimeCommandsCache = new Map<string, AcpAvailableCommand[]>();
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener = {},
    private readonly clientFactory: AcpClientFactory = (opts) => new AcpClient(opts),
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
        configOptions: cachedConfig,
        availableCommands: cachedCommands,
        quota: null,
        contextUsage: null,
        resourceReport: null,
        lastActivityAt: record.updatedAt,
        activeTurnSink: null,
        pendingPermissions: new Map(),
        connectLock: null,
        intentionalDisconnect: false,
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

    const capabilities: RuntimeCapabilities = entry.capabilities ?? {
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

    const meta = extractSessionMeta(entry.configOptions);

    return {
      record: dbRecord,
      runtimeName: runtimeInfo?.name ?? dbRecord.runtimeId,
      connectionStatus: entry.client ? entry.client.currentStatus : "idle",
      isTurnRunning: entry.activeTurnSink !== null,
      capabilities,
      configOptions: entry.configOptions,
      meta,
      availableCommands: entry.availableCommands,
      quota: entry.quota,
      contextUsage: entry.contextUsage,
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

    entry.intentionalDisconnect = false;
    const client = this.clientFactory({
      runtime: runtimeInfo,
      workspaceRoot: record.workspaceRoot,
      dataDir: this.config.session.dataDir,
      clientInfo: { name: "tele_bot", version: "0.1.0" },
      proxy: override?.proxy,
      env: acpClientEnvWithGatewaySecretsRemoved(override?.env, process.env),
      requestTimeoutMs: this.config.session.requestTimeoutMs,
      promptIdleTimeoutMs: this.config.session.promptIdleTimeoutMs,
      promptMaxDurationMs: this.config.session.promptMaxDurationMs,
      resources: override?.resources,
      ...(override?.hostCapabilities ? { hostCapabilities: override.hostCapabilities } : {}),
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
        onPermissionRequest: (payload) => this.handlePermissionRequest(entry, payload),
        onSessionUpdate: (params) => this.handleSessionUpdate(entry, params),
      },
    });

    entry.client = client;
    const connectRes = await client.connect();
    if (!connectRes.ok) {
      entry.lastError = formatAcpErrorWithGuidance(connectRes.error);
      await client.disconnect("connect failed").catch(() => undefined);
      entry.client = null;
      return { ok: false, error: connectRes.error };
    }

    const init = connectRes.value.init;
    const capsRecord = (init.agentCapabilities ?? {}) as Record<string, unknown>;
    const desiredCodeMode: CodeModeSetting | undefined =
      record.codeMode === "on" || override?.codeMode === "on"
        ? supportsCodeMode(capsRecord)
          ? "on"
          : "off"
        : undefined;

    const requestedAcpSessionId = record.acpSessionId;
    const sessionRes = await client.createSession({
      resumeSessionId: requestedAcpSessionId,
      mcpServers: override?.mcpServers,
      codeMode: desiredCodeMode,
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
        void this.listener.onAsyncAlert?.({
          sessionId: record.id,
          kind: "auth_required",
          message: formattedError,
          authMethods: preCaps.authMethods,
        });
      }
      return { ok: false, error: sessionRes.error };
    }

    const handle = sessionRes.value;
    const openReport = handle.openReport;
    entry.handle = handle;
    entry.lastRestoreMethod = handle.restoreMethod;
    entry.lastOpenReport = openReport;
    entry.resourceReport = handle.resourceReport ?? client.resourceReport;
    entry.configOptions = parseAcpConfigOptions(handle.configOptions);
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
        if (entry.configOptions.some((o) => o.configId === cfgId)) {
          const applied = await setConfigOptionCompat(handle, entry.configOptions, cfgId, cfgVal);
          if (applied.ok) {
            entry.configOptions = applied.updatedOptions;
          }
        }
      }
    }

    // Best-effort non-blocking quota check (never fail session open if quota probe fails)
    const quota = await probeQuotaCompat(client as AcpClient, record.runtimeId, handle.sessionId);
    if (quota) entry.quota = quota;

    const capabilities = probeRuntimeCapabilities({
      runtimeId: record.runtimeId,
      initResponse: init,
      configOptions: entry.configOptions,
      availableCommands: entry.availableCommands,
      quotaSupportedHint:
        quota !== null ||
        record.runtimeId === "antigravity-cli" ||
        record.runtimeId === "agy" ||
        record.runtimeId === "codex-acp" ||
        record.runtimeId === "opencode" ||
        record.runtimeId === "claude" ||
        record.runtimeId === "cursor-cli",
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

  private async handlePermissionRequest(
    entry: ManagedSession,
    payload: {
      sessionId?: string;
      toolCall?: { id?: string; title?: string; kind?: string };
      params: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<AcpPermissionOutcome> {
    const mode = entry.record.approvalMode;
    const allowId = pickAutoApproveOptionId(payload.params);

    if (mode === "auto_all" && allowId) {
      entry.activeTurnSink?.onAutoApproved?.({
        id: payload.toolCall?.id,
        title: payload.toolCall?.title,
        kind: payload.toolCall?.kind,
        optionId: allowId,
      });
      return { outcome: "selected", optionId: allowId };
    }

    if (mode === "auto_readonly" && isReadOnlyToolCall(payload.toolCall) && allowId) {
      entry.activeTurnSink?.onAutoApproved?.({
        id: payload.toolCall?.id,
        title: payload.toolCall?.title,
        kind: payload.toolCall?.kind,
        optionId: allowId,
      });
      return { outcome: "selected", optionId: allowId };
    }

    if (!this.listener.onPermissionPrompt) {
      return allowId && mode !== "ask"
        ? { outcome: "selected", optionId: allowId }
        : { outcome: "cancelled" };
    }

    const controller = new AbortController();
    const signal = payload.signal
      ? AbortSignal.any([payload.signal, controller.signal])
      : controller.signal;

    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: AcpPermissionOutcome) => {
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
          toolCall: payload.toolCall,
          params: payload.params,
          signal,
        })
        .then(finish)
        .catch(() => finish({ outcome: "cancelled" }));
    });
  }

  private handleSessionUpdate(entry: ManagedSession, params: Record<string, unknown>): void {
    entry.lastActivityAt = Date.now();
    const event = normalizeSessionUpdate(params);
    if (!event) return;

    if (event.type === "config_updated") {
      entry.configOptions = event.configOptions;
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
      const used = typeof event.usage.used === "number" ? event.usage.used : undefined;
      const size = typeof event.usage.size === "number" ? event.usage.size : undefined;
      if (used !== undefined) {
        entry.contextUsage = { used, size };
      }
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

    const promptOptions = {
      idleTimeoutMs: options?.idleTimeoutMs ?? this.config.session.promptIdleTimeoutMs,
      maxDurationMs: options?.maxDurationMs ?? this.config.session.promptMaxDurationMs,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.images !== undefined ? { images: options.images } : {}),
    };

    try {
      const res = await entry.handle.prompt(promptText, promptOptions);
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

    const res = await setConfigOptionCompat(entry.handle, entry.configOptions, configId, value);
    if (!res.ok) {
      return {
        ok: false,
        error: { code: "ACP_PROTOCOL_ERROR", message: res.error ?? "修改配置失败" },
      };
    }

    entry.configOptions = res.updatedOptions;
    this.repo.updateSessionRecord(sessionId, {
      configSnapshotJson: JSON.stringify(entry.configOptions),
    });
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

    if (entry.client) {
      const q = await probeQuotaCompat(
        entry.client as AcpClient,
        dbRecord.runtimeId,
        entry.handle?.sessionId,
      );
      if (q) {
        entry.quota = q;
        if (entry.capabilities) entry.capabilities.supportsQuota = true;
        if (q.status === "warning" || q.status === "exhausted") {
          void this.listener.onAsyncAlert?.({
            sessionId,
            kind: "quota_warning",
            message: q.message ?? `额度预警 (${q.primaryWindow?.percentLeft ?? 0}% remaining)`,
          });
        }
        return q;
      }
    }
    return entry.quota;
  }

  async authenticate(sessionId: string, methodId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.client || !entry.client.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "请先连接会话后再执行认证" } };
    }
    return authenticateCompat(entry.client as AcpClient, methodId);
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

  async disconnectSession(sessionId: string, reason = "closed"): Promise<void> {
    const entry = this.managed.get(sessionId);
    if (!entry) return;
    entry.intentionalDisconnect = true;
    this.abortPendingPermissions(entry);
    if (entry.client) {
      await entry.client.disconnect(reason).catch(() => undefined);
      entry.client = null;
      entry.handle = null;
    }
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
  }

  async runHealthCheckTick(): Promise<void> {
    const now = Date.now();
    const idleTimeout = this.config.session.idleTimeoutMs;

    for (const [sessionId, entry] of this.managed) {
      if (!entry.client) continue;

      if (!entry.client.isConnected && entry.client.currentStatus !== "connecting") {
        entry.handle = null;
        entry.client = null;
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
