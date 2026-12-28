/**
 * Pure TypeScript DTOs & WebSocket wire events shared between backend (`src/`) and frontend (`webapp/`).
 * Keep zero Node/Bun runtime imports in this file.
 */

export type ChannelId = "telegram" | "wecom" | "web" | (string & {});
export type PrincipalId = string;
export type ExternalChatId = string;
export type ExternalThreadId = string;

export type ApprovalModeDto = "auto_all" | "auto_readonly" | "ask";
export type CodeModeDto = "on" | "off";
export type McpOrchestrationModeDto = "off" | "read-only" | "full";
export type ConnectionStatusDto =
  | "idle"
  | "connecting"
  | "connected"
  | "awaiting_auth"
  | "disconnected"
  | "error";

export type TurnPhaseDto =
  | "thinking"
  | "tooling"
  | "answering"
  | "done"
  | "stopped"
  | "interrupted"
  | "error";

export type PromptBusyModeDto = "follow_up" | "steer" | "reject";

export interface QueuedPromptDto {
  status?: "retry_wait" | "auth" | "failed";
  id: string;
  sessionId: string;
  requestId?: string | null;
  mode: "follow_up" | "steer";
  priority: number;
  promptText: string;
  displayPrompt: string;
  attachmentCount: number;
  createdAt: number;
}

export type AttachmentKindDto = "image" | "audio" | "file";

export type AudioPromptSupportDto =
  | "supported"
  | "unsupported"
  | "unknown"
  | "transport-unavailable";

export interface TurnAttachmentDto {
  id: string;
  kind: AttachmentKindDto;
  name: string;
  mimeType: string;
  size: number;
  relPath: string;
}

export interface TurnOutputImageDto {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  relPath: string;
}

export type TurnSegmentDto =
  | { type: "thought"; id: string; text: string }
  | { type: "text"; id: string; text: string }
  | { type: "tool"; id: string; toolCallId: string }
  | { type: "image"; id: string; image: TurnOutputImageDto };

export interface TurnSegmentDeltaDto {
  index: number;
  id: string;
  type: "thought" | "text";
  delta: string;
}

export type PermissionRequestKindDto = "permission" | "question" | "elicitation";

export interface PermissionSecurityWarningDto {
  title?: string;
  message?: string;
}

export type OpsRiskLevelDto = "medium" | "high";

export interface PermissionOpsRiskDto {
  level: OpsRiskLevelDto;
  actionLabel: string;
  targetHost?: string;
  impactScope?: string;
  rollbackHint?: string;
  requiresConfirmTap?: boolean;
}

export interface PendingPermissionOptionDto {
  optionId: string;
  name: string;
  description?: string;
}

export interface PermissionQuestionOptionDto {
  label: string;
  description?: string;
}

export interface PermissionQuestionItemDto {
  id: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: PermissionQuestionOptionDto[];
}

export type ElicitationFieldValueDto = string | number | boolean | string[];

export interface PermissionElicitationFieldDto {
  name: string;
  title?: string;
  description?: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  enumValues?: string[];
  defaultValue?: string | number | boolean;
}

export interface PermissionElicitationDto {
  mode: "url" | "form";
  message: string;
  url?: string;
  elicitationId?: string;
  fields?: PermissionElicitationFieldDto[];
}

export interface PermissionResponsePayloadDto {
  optionId?: string;
  cancel?: boolean;
  answers?: Record<string, string[]>;
  formContent?: Record<string, ElicitationFieldValueDto>;
}

export interface PendingPermissionDto {
  token: string;
  sessionId: string;
  title: string;
  kind: string;
  requestKind?: PermissionRequestKindDto;
  nonAutoApprovable?: boolean;
  securityWarning?: PermissionSecurityWarningDto;
  opsRisk?: PermissionOpsRiskDto;
  preview?: string;
  options: PendingPermissionOptionDto[];
  questions?: PermissionQuestionItemDto[];
  elicitation?: PermissionElicitationDto;
  createdAt: number;
}

export interface ThreadGoalDto {
  objective: string;
  status?: string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
}

export type ReviewTargetDto =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string | null }
  | { type: "custom"; instructions: string };

export type RuntimeAuthStrategyKindDto =
  | "acp_native"
  | "oauth_code_paste"
  | "device_code"
  | "cli_interactive"
  | "unsupported";

export type RuntimeAuthFlowStatusDto =
  | "idle"
  | "starting"
  | "awaiting_url_code"
  | "awaiting_device_code"
  | "awaiting_acp"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface RuntimeAuthFlowDto {
  flowId: string;
  sessionId: string;
  runtimeId: string;
  runtimeName: string;
  strategy: RuntimeAuthStrategyKindDto;
  status: RuntimeAuthFlowStatusDto;
  authUrl?: string;
  deviceCode?: string;
  needsCodeInput?: boolean;
  instruction?: string;
  outputTail?: string;
  fallbackCommand?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export interface RuntimeAuthStatusDto {
  loggedIn: boolean;
  accountLabel?: string;
  /** Account reported by the live ACP session (preferred effective account). */
  acpAccountLabel?: string;
  /** Account reported by the standalone CLI status probe. */
  cliAccountLabel?: string;
  detail?: string;
  /** True when a transient probe failure reused the last known result. */
  stale?: boolean;
  /** True when checking auth status automatically reconnected/invalidated ACP to match CLI credentials. */
  synced?: boolean;
  /** Probe failure reason (network/timeout/missing executable). */
  error?: string;
  checkedAt: number;
}

export interface AuthMethodSummaryDto {
  id: string;
  name?: string;
  type?: string;
  description?: string | null;
}

export type RuntimeSupportTierDto = "tier1-verified" | "tier2-contract" | "experimental";

export type RuntimeAvailabilityDto =
  | "ready"
  | "needs_auth"
  | "bridge_fallback"
  | "not_installed"
  | "blocked";

export type RuntimeLaunchKindDto =
  | "native-cli"
  | "sdk"
  | "acp-cli"
  | "bunx-bridge"
  | "npx-bridge";

export interface RuntimeEntryDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  commandFound: boolean;
  authReady: boolean;
  command?: string;
  authHint?: string;
  availability?: RuntimeAvailabilityDto;
  launchKind?: RuntimeLaunchKindDto;
  blocker?: string;
  supportTier?: RuntimeSupportTierDto;
  verifiedVersions?: string[];
}

/** Model call accounting is separate from current context window occupancy. */
export interface TurnSpendDto {
  accounting: "turn_cumulative" | "snapshot";
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  reasoningIncludedInOutput: boolean;
  stepCount?: number;
  costUsd?: number;
}

export interface ContextUsageDto {
  used: number;
  size?: number;
  turnSpend?: TurnSpendDto;
  promptTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  costUsd?: number;
}

export interface QuotaWindowDto {
  group?: string;
  label: string;
  percentLeft: number;
  windowDurationMins?: number;
  resetsAt?: string | number;
}

export interface QuotaExtraWindowDto {
  group?: string;
  label: string;
  percentLeft: number;
  windowDurationMins?: number;
  resetsAt?: string | number;
}

export interface QuotaInfoDto {
  runtimeId?: string;
  provider?: string;
  status?: string;
  message?: string;
  updatedAt: number;
  account?: { name?: string; plan?: string; email?: string };
  primaryWindow?: QuotaWindowDto;
  secondaryWindow?: QuotaWindowDto;
  extraWindows?: QuotaExtraWindowDto[];
  credits?: { unlimited?: boolean; balance?: string | number; currency?: string };
}

export interface ConfigOptionValueDto {
  value: string;
  name: string;
}

export interface AvailableCommandDto {
  name: string;
  description: string;
  input?: { hint: string } | null;
}

export interface AcpConfigOptionDto {
  configId: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string | number | boolean;
  options?: ConfigOptionValueDto[];
}

export interface SessionSummaryDto {
  id: string;
  channel?: ChannelId;
  externalChatId?: string;
  externalThreadId?: string;
  chatId: number;
  threadId: number;
  runtimeId: string;
  runtimeName: string;
  workspaceRoot: string;
  acpSessionId: string | null;
  title: string;
  customTitle: string | null;
  agentTitle: string | null;
  displayTitle: string;
  isActiveDefault: boolean;
  approvalMode: ApprovalModeDto;
  codeMode: CodeModeDto;
  showThinking: boolean;
  showTools: boolean;
  connectionStatus: ConnectionStatusDto;
  isTurnRunning: boolean;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  contextUsage: ContextUsageDto | null;
  quota: QuotaInfoDto | null;
  updatedAt: number;
}

export interface SessionRuntimeViewDto {
  record: {
    id: string;
    channel?: ChannelId;
    externalChatId?: string;
    externalThreadId?: string;
    chatId: number;
    threadId: number;
    runtimeId: string;
    workspaceRoot: string;
    acpSessionId: string | null;
    title: string;
    customTitle: string | null;
    agentTitle: string | null;
    titleLocked: boolean;
    approvalMode: ApprovalModeDto;
    codeMode: CodeModeDto;
    showThinking: boolean;
    showTools: boolean;
  };
  runtimeName: string;
  connectionStatus: ConnectionStatusDto;
  isTurnRunning: boolean;
  capabilities: {
    agentName?: string;
    agentVersion?: string;
    supportsResume: boolean;
    supportsLoad: boolean;
    supportsImages: boolean;
    supportsAudio?: boolean;
    audioPromptSupport?: AudioPromptSupportDto;
    sttConfigured?: boolean;
    supportsCodeMode: boolean;
    supportsModelSwitch: boolean;
    supportsThinkingSwitch: boolean;
    supportsModeSwitch: boolean;
    supportsSlashCommands?: boolean;
    supportsQuota: boolean;
    steering?: "none" | "queue" | "inject";
    supportsNativeSteer?: boolean;
    supportsCompact?: boolean;
    supportsCompactionInstructions?: boolean;
    supportsRewind?: boolean;
    supportsFork?: boolean;
    supportsThreadGoal?: boolean;
    supportsCodeReview?: boolean;
    authMethods?: AuthMethodSummaryDto[];
  };
  configOptions: AcpConfigOptionDto[];
  meta: {
    modelOption?: AcpConfigOptionDto;
    thinkingOption?: AcpConfigOptionDto;
    modeOption?: AcpConfigOptionDto;
    otherOptions: AcpConfigOptionDto[];
    modelLabel: string;
    thinkingLabel: string;
    modeLabel: string;
  };
  availableCommands?: AvailableCommandDto[];
  quota: QuotaInfoDto | null;
  contextUsage: ContextUsageDto | null;
  threadGoal?: ThreadGoalDto | null;
  lastError?: string;
}

export interface TurnRecordDto {
  id: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  toolsJson: string;
  planJson: string;
  attachmentsJson?: string;
  outputImagesJson?: string;
  segmentsJson?: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage: string | null;
  createdAt: number;
}

export interface WorkspaceQuickEntryDto {
  path: string;
  label: string;
  pinned?: boolean;
  useCount?: number;
  lastUsedAt?: number;
}

export interface WorkspaceBrowseEntryDto {
  name: string;
  path: string;
  isGitRepo?: boolean;
}

export interface WorkspaceBrowseResponseDto {
  currentPath: string;
  parentPath: string | null;
  rootPaths: string[];
  homePath: string;
  entries: WorkspaceBrowseEntryDto[];
  truncated: boolean;
}

export interface TurnCredentials {
  urls: string[];
  username: string;
  credential: string;
  ttlSeconds: number;
}

export interface WebRoutingDto {
  instance: string;
  origins: { lan?: string; tailscale?: string; easytier?: string };
  webrtc?: {
    enabled: boolean;
    iceServers: Array<{ urls: string[] }>;
    turnEnabled?: boolean;
  };
}

export interface BootstrapResponseDto {
  canViewOperations?: boolean;
  routing?: WebRoutingDto;
  user: {
    id: number;
    principalId?: string;
    channel?: ChannelId;
    externalUserId?: string;
    displayName?: string;
    first_name?: string;
    username?: string;
  };
  workspaces: {
    defaultWorkspace: string;
    presets: Record<string, string>;
    allowCustomPaths: boolean;
    homePath?: string;
    defaultBrowsePath?: string;
    pinnedWorkspaces?: string[];
    recentWorkspaces?: WorkspaceQuickEntryDto[];
  };
  runtimes: RuntimeEntryDto[];
  sessions: SessionSummaryDto[];
  initialSessionId?: string | null;
  initialSessionState?: SessionRuntimeViewDto | null;
  initialTurns?: TurnRecordDto[];
  initialHasMoreTurns?: boolean;
  initialQueuedPrompts?: QueuedPromptDto[];
  initialPendingPermissions?: PendingPermissionDto[];
}

export interface WorkspaceDirEntryDto {
  name: string;
  relPath: string;
  isDirectory: boolean;
  size: number;
}

export interface WorkspaceFileContentDto {
  relPath: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  size: number;
  language: string;
}

export interface WorkspaceGitDiffDto {
  isGitRepo: boolean;
  branch: string;
  statusLines: string[];
  diff: string;
  truncated: boolean;
}

export interface PlanEntryDto {
  content: string;
  status: string;
  priority?: string;
}

export type OpsHealthStatusDto = "ok" | "warn" | "critical" | "unknown";

export interface OpsHealthCardDto {
  kind: "ops_health";
  title: string;
  host?: string;
  env?: string;
  updatedAt?: string;
  summary?: string;
  services?: Array<{
    name: string;
    status: OpsHealthStatusDto;
    detail?: string;
  }>;
  gauges?: Array<{
    label: string;
    percent: number;
    valueText?: string;
    status?: OpsHealthStatusDto;
  }>;
  kpis?: Array<{
    label: string;
    value: string;
    status?: OpsHealthStatusDto;
  }>;
}

export interface OpsMetricsSeriesDto {
  name: string;
  color?: string;
  points: Array<{ t: string; v: number }>;
}

export interface OpsMetricsCardDto {
  kind: "ops_metrics";
  title: string;
  subtitle?: string;
  unit?: string;
  chartType?: "line" | "bar";
  timeRange?: string;
  threshold?: { value: number; label?: string; level?: "warn" | "critical" };
  series: OpsMetricsSeriesDto[];
}

export interface OpsTraceSpanDto {
  name: string;
  service?: string;
  startMs: number;
  durationMs: number;
  status?: "ok" | "error";
}

export interface OpsTraceCardDto {
  kind: "ops_trace";
  title: string;
  traceId?: string;
  rootService?: string;
  totalDurationMs: number;
  spans: OpsTraceSpanDto[];
}

export interface OpsLogsCardDto {
  kind: "ops_logs";
  title: string;
  service?: string;
  timeRange?: string;
  totalCount?: number;
  clusters: Array<{
    level: "error" | "warn" | "info";
    count: number;
    fingerprint: string;
    sample?: string;
  }>;
}

export type OpsCardDto =
  | OpsHealthCardDto
  | OpsMetricsCardDto
  | OpsTraceCardDto
  | OpsLogsCardDto;

export interface SubagentMetaDto {
  agentId: string;
  state?: string;
  childActivity?: string;
  tokens?: number;
  parentAgentId?: string;
}

export interface TurnNoticeDto {
  text: string;
  level?: string;
  resetsAt?: number;
  willRetry?: boolean;
  retryAction?: "reset_pending_message" | "none";
  attempt?: number;
  maxAttempts?: number;
  code?: string;
}

export interface ToolTraceItemDto {
  /** Worker-observed execution, excluding pending time. Absent for traces without a start event. */
  startedAt?: number;
  durationMs?: number;
  concurrencyAtStart?: number;
  approvalOnly?: boolean;
  id: string;
  title: string;
  kind?: string;
  status: string;
  approvalNote?: string;
  detail?: string;
  command?: string;
  exitCode?: number;
  filePath?: string;
  diffPreview?: string;
  opsCard?: OpsCardDto;
  subagentMeta?: SubagentMetaDto;
}

export interface LiveStreamDeltaDto {
  /** Server acknowledgement for a specific prompt, never set on client previews. */
  requestId?: string;
  turnId?: string;
  sessionId: string;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  outputImages?: TurnOutputImageDto[];
  segments?: TurnSegmentDto[];
  segmentDelta?: TurnSegmentDeltaDto;
  startedAt?: number;
  phase: TurnPhaseDto;
  elapsedSec: number;
  thoughtLength: number;
  thoughtText: string;
  thoughtDelta?: string;
  toolCount: number;
  /** Omitted on compact incremental text/thought frames when tools have not changed. */
  tools?: ToolTraceItemDto[];
  plan?: PlanEntryDto[];
  liveNotice?: TurnNoticeDto;
  proposedPlan?: string;
  answerLength: number;
  answerMarkdown: string;
  answerDelta?: string;
  answerPreview: string;
  incremental?: boolean;
}

export type WebAppRealtimeEvent =
  | {
      type: "hello";
      ok: boolean;
      activeStreams?: LiveStreamDeltaDto[];
      pendingPermissions?: PendingPermissionDto[];
      queuedPrompts?: QueuedPromptDto[];
    }
  | { type: "session_updated"; sessionId?: string }
  | { type: "quota_updated"; sessionId: string }
  | { type: "turn_delta"; payload: LiveStreamDeltaDto }
  | { type: "turn_finished"; turnId: string; sessionId: string; turn?: TurnRecordDto }
  | { type: "queue_updated"; sessionId: string; items: QueuedPromptDto[] }
  | { type: "permission_requested"; payload: PendingPermissionDto }
  | { type: "permission_resolved"; token: string; sessionId: string; statusText: string }
  | { type: "auth_flow_updated"; payload: RuntimeAuthFlowDto }
  | { type: "pong" };

export type WebAppClientMessage =
  | { type: "ping" }
  | {
      type: "presence";
      visible: boolean;
      activeSessionId?: string | null;
    };

export type MermaidExportFormat = "svg" | "png" | "mmd";

export const DOWNLOAD_PART_BYTES = 1024 * 1024;

export interface MermaidExportResponseDto {
  transferPath?: string;
  ok: true;
  downloadUrl: string;
  fileName: string;
  mimeType: string;
  size: number;
  sentToChat: boolean;
}

export type WorkspaceFileExportResponseDto = MermaidExportResponseDto;

export type TerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "restart" };

export type TerminalServerMessage =
  | { type: "ready"; sessionId: string; cwd: string; cols: number; rows: number }
  | { type: "output"; data: string }
  | { type: "exit"; code: number | null; signal?: number }
  | { type: "error"; message: string };

export type LocalSessionScopeDto = "workspace" | "all";

export interface LocalRuntimeSessionItemDto {
  runtimeId: string;
  runtimeName: string;
  acpSessionId: string;
  cwd: string;
  title: string;
  updatedAt: string | null;
  updatedAtMs: number | null;
  /** True when updated within the last 2 minutes (may still be active in desktop/CLI). */
  recentlyActive: boolean;
  /** Non-null when already imported into an active tele_bot session for this user. */
  importedSessionId: string | null;
}

export interface LocalRuntimeDiscoveryStatusDto {
  runtimeId: string;
  runtimeName: string;
  status: "ok" | "unsupported" | "unavailable" | "error";
  count: number;
  error?: string;
}

export interface ListLocalSessionsResponseDto {
  scope: LocalSessionScopeDto;
  workspacePath: string | null;
  items: LocalRuntimeSessionItemDto[];
  runtimes: LocalRuntimeDiscoveryStatusDto[];
}
