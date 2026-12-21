import {
  AcpClient,
  AcpSessionHandle,
  type AcpAgentCapabilities,
  type AcpAgentQuota,
  type AcpAvailableCommand,
  type AcpClientOptions,
  type AcpConfigOption,
  type AcpConnectionStatus,
  type AcpDisconnectOptions,
  type AcpListSessionsOptions,
  type AcpMcpHealthMonitor,
  type AcpSessionModes,
  type AcpSessionOpenReport,
  type AcpSessionPage,
  type AcpSessionRestoreMethod,
  type AcpSessionRestorePolicy,
  type AgentInitializeResponse,
  type AppError,
  type AppResourceReport,
  type Result,
} from "@yitom/acp-client";
import type { SessionRecord } from "../domain/models";
import { SessionResources } from "./session-resources";
import type { ContextUsageDto, ThreadGoalDto } from "../shared/contracts";
import {
  type ApprovalEventSink,
  type PermissionPromptHandler,
  type SessionPermissionState,
} from "./session-permissions";
import { probeQuotaCompat, type NormalizedSessionMeta, type RuntimeCapabilities } from "./compatibility";
import { CodexCompaction } from "./codex-compaction";
import { type NormalizedAgentEvent } from "./event-normalizer";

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
    nativeOptions?: Record<string, unknown>;
  }): Promise<Result<AcpSessionHandle, AppError>>;
  closeSession?(sessionId: string): Promise<Result<void, AppError>>;
  listSessions?(options?: AcpListSessionsOptions): Promise<Result<AcpSessionPage, AppError>>;
  authenticate?(methodId: string): Promise<Result<void, AppError>>;
  logout?(): Promise<Result<void, AppError>>;
  requestAgent?(method: string, params?: Record<string, unknown>): Promise<Result<unknown, AppError>>;
  getQuota(sessionIdOrOptions?: Parameters<AcpClient["getQuota"]>[0]): Promise<AcpAgentQuota | null>;
  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined;
  disconnect(reason?: string, options?: AcpDisconnectOptions): Promise<void>;
}

export type QuotaProbe = typeof probeQuotaCompat;
export type AcpClientFactory = (options: AcpClientOptions) => AcpClientLike;

export type { PermissionPromptRequest } from "./session-permissions";

export interface SessionLifecycleListener {
  onPermissionPrompt?: PermissionPromptHandler;
  onAsyncAlert?: (alert: {
    sessionId: string;
    kind: "disconnected" | "error" | "quota_warning" | "auth_required" | "session_restore_fallback";
    message: string;
    authMethods?: RuntimeCapabilities["authMethods"];
  }) => void | Promise<void>;
  onConfigOrMetaChanged?: (sessionId: string) => void | Promise<void>;
}

export interface TurnEventSink extends ApprovalEventSink {
  onEvent: (event: NormalizedAgentEvent) => void;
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

export interface ManagedSession extends SessionPermissionState {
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
  compaction?: CodexCompaction;
  handledUpdateRaws: WeakSet<object>;
  resources: SessionResources | null;
  connectLock: Promise<Result<SessionRuntimeView, AppError>> | null;
  intentionalDisconnect: boolean;
  awaitingAuth: boolean;
  authRequests: number;
}
