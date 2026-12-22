import {
  parseAcpConfigOptions,
  supportsCodeMode,
  type AcpAvailableCommand,
  type AcpDisconnectOptions,
  type AcpHostCapabilities,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import type { AppConfig, CodeModeSetting } from "../config/schema";
import type { SessionRecord } from "../domain/models";
import type { ProjectMcp } from "../mcp/project-mcp";
import { agentRuntime } from "./session-memory";
import { SessionResources } from "./session-resources";
import type { McpProviderPort, SessionRepositoryPort } from "../ports/outbound";
import {
  acpClientEnvWithGatewaySecretsRemoved,
  isGatewaySecretEnvKey,
  listGatewaySecretKeys,
  withUnifiedRuntimeAuthEnv,
} from "../shared/gateway-env";
import { createSessionPermissionCallbacks } from "./session-permissions";
import { provisionIsolatedCodexHome } from "./codex-code-mode";
import {
  findModeConfigOption,
  formatAcpErrorWithGuidance,
  probeRuntimeCapabilities,
  setConfigOptionCompat,
  withSessionControls,
} from "./compatibility";
import {
  isCodexFamilyRuntime,
  isCodexNativeRuntime,
  resolveRuntimeInfo,
  runtimeSupportsQuota,
} from "./runtime-catalog";

import type {
  ContextUsageInfo,
  AcpClientFactory,
  ManagedSession,
  SessionLifecycleListener,
  QuotaProbe,
  SessionRuntimeView,
} from "./managed-session";
import { SessionQuota } from "./session-quota";
import type { SessionEvents } from "./session-events";
import type { SessionManager } from "./session-manager";

const INTENTIONAL_DISCONNECT_REASONS =
  /^(idle timeout|archived|manual reconnect|reconnecting|shutdown|closed|connect failed)$/i;

interface ConnectionDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  listener: SessionLifecycleListener;
  clientFactory: AcpClientFactory;
  mcpProviders: readonly McpProviderPort[];
  projectProvider: ProjectMcp;
  quotaProbe: QuotaProbe;
  quota: SessionQuota;
  events: SessionEvents;
  runtimeCommandsCache: Map<string, AcpAvailableCommand[]>;
  getOrCreateManaged: (record: SessionRecord) => ManagedSession;
  getRuntimeView: SessionManager["getRuntimeView"];
  isDisposed: () => boolean;
}

export class SessionConnection {
  constructor(private readonly deps: ConnectionDeps) {}

  async openOrRestoreSession(sessionId: string): Promise<Result<SessionRuntimeView, AppError>> {
    if (this.deps.isDisposed()) {
      return { ok: false, error: { code: "INVALID_STATE", message: "会话管理器已关闭" } };
    }
    const dbRecord = this.deps.repo.getSessionById(sessionId);
    if (!dbRecord || dbRecord.archived) {
      return { ok: false, error: { code: "INVALID_STATE", message: "会话不存在或已归档" } };
    }
    const entry = this.deps.getOrCreateManaged(dbRecord);
    if (entry.connectLock) return entry.connectLock;
    if (entry.client?.isConnected && entry.handle) {
      entry.lastActivityAt = Date.now();
      return { ok: true, value: this.deps.getRuntimeView(sessionId)! };
    }

    entry.lastActivityAt = Date.now();
    const resources = new SessionResources();
    const previous = this.releaseConnection(entry, "reconnecting");
    entry.resources = resources;
    const opening = previous
      .then(() => this.connectAndOpenInternal(entry, resources))
      .catch(async (error: unknown) => {
        if (entry.resources === resources) await this.releaseConnection(entry, "connect failed");
        throw error;
      })
      .finally(() => {
        if (entry.connectLock === opening) entry.connectLock = null;
      });
    entry.connectLock = opening;
    return opening;
  }

  private async connectAndOpenInternal(
    entry: ManagedSession,
    resources: SessionResources,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    const cancelled = { ok: false, error: { code: "CANCELLED", message: "连接已取消" } } as const;
    if (resources.closed) return cancelled;
    const record = entry.record;
    const override = this.deps.config.runtimes.overrides[record.runtimeId];
    const runtimeInfo = resolveRuntimeInfo(record.runtimeId, override);
    if (!runtimeInfo) {
      const msg = `未知或未配置的运行时: ${record.runtimeId}`;
      entry.lastError = msg;
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: msg } };
    }

    const sessionMcp = await resources.resolveMcp({
      record,
      providers: this.deps.mcpProviders,
      project: this.deps.projectProvider,
      config: this.deps.config,
      repo: this.deps.repo,
    });
    if (resources.closed) return cancelled;

    let extraCodexEnv: Record<string, string | undefined> | undefined;
    if (
      isCodexFamilyRuntime(record.runtimeId) &&
      record.codeMode === "on" &&
      override?.isolatedCodexCodeModeHome === true &&
      !override?.env?.CODEX_HOME
    ) {
      try {
        const provisioned = await provisionIsolatedCodexHome({
          dataDir: this.deps.config.session.dataDir,
        });
        extraCodexEnv = { CODEX_HOME: provisioned.home };
      } catch (err) {
        if (resources.closed) return cancelled;
        this.deps.repo.appendEventLog({
          sessionId: record.id,
          kind: "acp:warn",
          summary:
            `Isolated CODEX_HOME provision failed: ${err instanceof Error ? err.message : String(err)}`.slice(
              0,
              400,
            ),
        });
      }
    }

    if (resources.closed) return cancelled;
    entry.intentionalDisconnect = false;
    const enableElicitation =
      Boolean(this.deps.listener.onPermissionPrompt) || Boolean(override?.hostCapabilities?.elicitation);
    const effectiveHostCapabilities: AcpHostCapabilities | undefined = enableElicitation
      ? {
          ...(override?.hostCapabilities ?? {}),
          elicitation: {
            form:
              override?.hostCapabilities?.elicitation?.form ?? Boolean(this.deps.listener.onPermissionPrompt),
            url:
              override?.hostCapabilities?.elicitation?.url ?? Boolean(this.deps.listener.onPermissionPrompt),
          },
        }
      : override?.hostCapabilities;

    const mergedExtraEnv = extraCodexEnv ? { ...(override?.env ?? {}), ...extraCodexEnv } : override?.env;
    const runtimeExtraEnv = withUnifiedRuntimeAuthEnv(record.runtimeId, mergedExtraEnv);

    const jobs = this.deps.config.session.buildJobs;
    if (jobs) {
      for (const key of ["CARGO_BUILD_JOBS", "RUST_TEST_THREADS", "CMAKE_BUILD_PARALLEL_LEVEL", "CTEST_PARALLEL_LEVEL"]) {
        runtimeExtraEnv[key] ??= process.env[key] ?? String(jobs);
      }
    }

    const requestedAcpSessionId = record.acpSessionId;
    const restoreCodex = Boolean(requestedAcpSessionId) && isCodexNativeRuntime(record.runtimeId);
    let resumedUsage: ContextUsageInfo | null = null;
    const client = this.deps.clientFactory({
      runtime: agentRuntime(runtimeInfo, this.deps.config.session.agentMemoryHighMiB),
      workspaceRoot: record.workspaceRoot,
      processScopeKey: `tele_bot:${record.id}`,
      ...(this.deps.config.session.reuseWarmProcess ? { reuseWarmProcess: true } : {}),
      dataDir: this.deps.config.session.dataDir,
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
      requestTimeoutMs: this.deps.config.session.requestTimeoutMs,
      promptIdleTimeoutMs: this.deps.config.session.promptIdleTimeoutMs,
      promptMaxDurationMs: this.deps.config.session.promptMaxDurationMs,
      resources: override?.resources,
      ...(effectiveHostCapabilities ? { hostCapabilities: effectiveHostCapabilities } : {}),
      callbacks: {
        onNativeNotification: (notification) => {
          if (resources.closed) return;
          entry.compaction?.notify(notification);
          // suppressReplayUpdates also filters the initial usage snapshot. Publish it only after verifying the ID.
          if (
            restoreCodex &&
            !entry.handle &&
            notification.sessionId === requestedAcpSessionId &&
            notification.method === "thread/tokenUsage/updated"
          ) {
            const usage = notification.params.tokenUsage as
              | {
                  last?: { totalTokens?: unknown };
                  modelContextWindow?: unknown;
                }
              | undefined;
            const used = usage?.last?.totalTokens;
            const size = usage?.modelContextWindow;
            if (typeof used === "number" && used >= 0 && typeof size === "number" && size > 0) {
              resumedUsage = { used, size };
            }
          }
        },
        onStatusChange: (status, detail) => {
          if (!resources.closed && status === "disconnected") entry.compaction?.close();
          if (resources.closed && (status !== "disconnected" || entry.resources)) return;
          if (status === "error" && detail) {
            entry.lastError = detail;
            this.deps.repo.appendEventLog({
              sessionId: record.id,
              kind: "error",
              summary: detail,
            });
          }
          if (status === "disconnected" && detail && !this.deps.isDisposed()) {
            const isIntentional =
              entry.intentionalDisconnect || INTENTIONAL_DISCONNECT_REASONS.test(detail.trim());
            if (isIntentional) {
              this.deps.repo.appendEventLog({
                sessionId: record.id,
                kind: "session_idle",
                summary: detail,
              });
              void this.deps.listener.onConfigOrMetaChanged?.(record.id);
            } else {
              void this.deps.listener.onAsyncAlert?.({
                sessionId: record.id,
                kind: "disconnected",
                message: detail,
              });
            }
          }
        },
        onStderrLine: (line) => {
          if (resources.closed) return;
          if (/error|fatal|unauthorized/i.test(line)) {
            this.deps.repo.appendEventLog({
              sessionId: record.id,
              kind: "stderr",
              summary: line.slice(0, 400),
            });
          }
        },
        onLog: (level, message, meta) => {
          if (resources.closed) return;
          if (level === "warn" || level === "error" || message.startsWith("mcp.recovery.")) {
            this.deps.repo.appendEventLog({
              sessionId: record.id,
              kind: `acp:${level}`,
              summary: message.slice(0, 400),
              payload: meta,
            });
          }
        },
        ...createSessionPermissionCallbacks({
          entry,
          resources,
          repo: this.deps.repo,
          prompt: this.deps.listener.onPermissionPrompt,
          enableElicitation,
        }),
        ...(sessionMcp.onColdRestart ? { onMcpColdRestart: sessionMcp.onColdRestart } : {}),
        onSessionEvent: (event) => {
          if (!resources.closed) this.deps.events.handleSessionEvent(entry, event);
        },
        onSessionUpdate: (params) => {
          if (!resources.closed) this.deps.events.handleSessionUpdate(entry, params);
        },
      },
    });

    entry.client = client;
    const connectRes = await client.connect();
    if (resources.closed) {
      if (client.isConnected) await client.disconnect("closed").catch(() => undefined);
      return cancelled;
    }
    if (!connectRes.ok) {
      entry.lastError = formatAcpErrorWithGuidance(connectRes.error);
      await this.releaseConnection(entry, "connect failed");
      return { ok: false, error: connectRes.error };
    }

    const init = connectRes.value.init;
    const capsRecord = (init.agentCapabilities ?? {}) as Record<string, unknown>;
    const desiredCodeMode: CodeModeSetting | undefined =
      record.codeMode === "on" && supportsCodeMode(capsRecord) ? "on" : undefined;

    const sessionRes = await client.createSession({
      resumeSessionId: requestedAcpSessionId,
      // History is served from SQLite. A full thread/resume reply can exceed the transport line limit.
      ...(restoreCodex ? { restorePolicy: "restore-only", nativeOptions: { excludeTurns: true } } : {}),
      mcpServers: sessionMcp.mcpServers,
      ...(sessionMcp.mcpHealth ? { mcpHealth: sessionMcp.mcpHealth } : {}),
      codeMode: desiredCodeMode,
      suppressReplayUpdates: true,
    });

    if (resources.closed) return cancelled;
    if (!sessionRes.ok) {
      const formattedError = formatAcpErrorWithGuidance(sessionRes.error);
      entry.lastError = formattedError;
      if (sessionRes.error.code === "UNAUTHORIZED" || sessionRes.error.nextAction === "authenticate") {
        const preCaps = probeRuntimeCapabilities({
          runtimeId: record.runtimeId,
          initResponse: init,
          configOptions: [],
        });
        entry.capabilities = preCaps;
        entry.quota = null;
        entry.awaitingAuth = true;
        await this.releaseConnection(entry, "auth required");
        void this.deps.listener.onAsyncAlert?.({
          sessionId: record.id,
          kind: "auth_required",
          message: formattedError,
          authMethods: preCaps.authMethods,
        });
        void this.deps.listener.onConfigOrMetaChanged?.(record.id);
      } else {
        entry.awaitingAuth = false;
        await this.releaseConnection(entry, "connect failed");
      }
      return { ok: false, error: sessionRes.error };
    }

    const handle = sessionRes.value;
    entry.awaitingAuth = false;
    const openReport = handle.openReport;
    if (
      restoreCodex &&
      (handle.sessionId !== requestedAcpSessionId ||
        handle.restoreMethod === "new" ||
        openReport?.sessionRestored === false)
    ) {
      const message = "Codex 未能恢复原会话，已保留原会话绑定。请稍后重试。";
      entry.lastError = message;
      await this.releaseConnection(entry, "connect failed");
      return { ok: false, error: { code: "INVALID_STATE", message } };
    }
    if (resumedUsage) entry.contextUsage = resumedUsage;
    resources.sessionOpened(sessionMcp.mcpServers, openReport?.mcpStatus);
    entry.handle = handle;
    entry.lastRestoreMethod = handle.restoreMethod;
    entry.lastOpenReport = openReport;
    entry.resourceReport = handle.resourceReport ?? client.resourceReport;
    const rawHandleOptions = parseAcpConfigOptions(handle.configOptions);
    entry.sessionModes = handle.modes
      ? { ...handle.modes, availableModes: [...(handle.modes.availableModes ?? [])] }
      : undefined;
    entry.hasNativeModeConfigOption = Boolean(findModeConfigOption(rawHandleOptions));
    this.deps.events.setEntryConfigOptions(entry, rawHandleOptions);
    const liveCommands = handle.availableCommands ?? client.getAvailableCommands(handle.sessionId) ?? [];
    if (liveCommands.length > 0) {
      entry.availableCommands = liveCommands;
      this.deps.runtimeCommandsCache.set(record.runtimeId, liveCommands);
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
          const applied = await setConfigOptionCompat(handle, entry.rawConfigOptions, cfgId, cfgVal, {
            runtimeId: record.runtimeId,
          });
          if (resources.closed) return cancelled;
          if (applied.ok) {
            this.deps.events.setEntryConfigOptions(entry, applied.updatedOptions);
          }
        }
      }
    }

    // Best-effort non-blocking quota check with short grace window (never slow down session open)
    const INITIAL_QUOTA_WAIT_MS = 350;
    let initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
    const initialQuotaPromise = this.deps
      .quotaProbe(client, record.runtimeId, handle.sessionId, {
        env: this.deps.quota.environment(record.runtimeId, runtimeExtraEnv),
      })
      .catch(() => null);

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

    if (resources.closed) return cancelled;
    if (quota) {
      entry.quota = quota;
    } else {
      void initialQuotaPromise.then((lateQuota) => {
        if (!lateQuota) return;
        if (entry.client !== client || entry.handle !== handle) return;
        entry.quota = lateQuota;
        if (entry.capabilities && !entry.capabilities.supportsQuota) {
          entry.capabilities = { ...entry.capabilities, supportsQuota: true };
          this.deps.repo.updateSessionRecord(record.id, {
            capabilitiesJson: JSON.stringify(entry.capabilities),
          });
        }
        if (lateQuota.status === "warning" || lateQuota.status === "exhausted") {
          void this.deps.listener.onAsyncAlert?.({
            sessionId: record.id,
            kind: "quota_warning",
            message:
              lateQuota.message ?? `额度预警 (${lateQuota.primaryWindow?.percentLeft ?? 0}% remaining)`,
          });
        }
        void this.deps.listener.onConfigOrMetaChanged?.(record.id);
      });
    }

    const baseCapabilities = probeRuntimeCapabilities({
      runtimeId: record.runtimeId,
      initResponse: init,
      configOptions: entry.configOptions,
      availableCommands: entry.availableCommands,
      quotaSupportedHint: quota !== null || runtimeSupportsQuota(record.runtimeId),
      agentCapabilities: handle.capabilities ?? client.capabilities,
      modes: handle.modes,
    });
    const capabilities = withSessionControls(baseCapabilities, handle.controls);
    entry.capabilities = capabilities;

    const updated = this.deps.repo.updateSessionRecord(record.id, {
      acpSessionId: handle.sessionId,
      configSnapshotJson: JSON.stringify(entry.configOptions),
      capabilitiesJson: JSON.stringify(capabilities),
      ...(entry.availableCommands.length > 0
        ? { availableCommandsJson: JSON.stringify(entry.availableCommands) }
        : {}),
    });
    if (updated) entry.record = updated;

    this.deps.repo.appendEventLog({
      sessionId: record.id,
      kind: "session_opened",
      summary: `${record.runtimeId} (${handle.restoreMethod}) -> ${handle.sessionId}`,
    });

    const restoreFellBack = openReport
      ? Boolean(openReport.requestedSessionId && !openReport.sessionRestored)
      : Boolean(requestedAcpSessionId && handle.restoreMethod === "new");

    if (restoreFellBack) {
      const attemptsSummary = openReport?.restoreAttempts?.length
        ? openReport.restoreAttempts.map((a) => `${a.method}${a.error ? `: ${a.error}` : ""}`).join("；")
        : undefined;
      const fallbackMessage = attemptsSummary
        ? `未能恢复原会话上下文（${attemptsSummary}），已自动开启全新 ACP 会话，之前未落盘的对话记忆不会延续。`
        : "未能恢复原会话上下文，已自动开启全新 ACP 会话，之前未落盘的对话记忆不会延续。";

      this.deps.repo.appendEventLog({
        sessionId: record.id,
        kind: "session_restore_fallback",
        summary: fallbackMessage.slice(0, 400),
        payload: openReport,
      });
      void this.deps.listener.onAsyncAlert?.({
        sessionId: record.id,
        kind: "session_restore_fallback",
        message: fallbackMessage,
      });
    }

    return { ok: true, value: this.deps.getRuntimeView(record.id)! };
  }
  async releaseConnection(
    entry: ManagedSession,
    reason: string,
    options?: AcpDisconnectOptions,
  ): Promise<void> {
    const { client, resources } = entry;
    entry.intentionalDisconnect = true;
    entry.client = null;
    entry.handle = null;
    entry.resources = null;
    entry.compaction?.close();
    entry.compaction = undefined;
    entry.activeTurnSink = null;
    this.abortPendingPermissions(entry);
    await resources?.close(client, reason, options);
  }
  abortPendingPermissions(entry: ManagedSession): void {
    for (const [controller, finish] of entry.pendingPermissions) {
      controller.abort("session_cancelled");
      finish({ outcome: "cancelled" });
    }
    entry.pendingPermissions.clear();
    entry.pendingElicitations.clear();
  }
}
