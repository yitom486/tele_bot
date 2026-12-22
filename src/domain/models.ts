import type {
  AcpConfigOptionDto,
  ApprovalModeDto,
  AudioPromptSupportDto,
  ChannelId,
  CodeModeDto,
  ConnectionStatusDto,
  ContextUsageDto,
  ElicitationFieldValueDto,
  ExternalChatId,
  ExternalThreadId,
  McpOrchestrationModeDto,
  OpsCardDto,
  PermissionElicitationDto,
  PermissionOpsRiskDto,
  PermissionQuestionItemDto,
  PermissionRequestKindDto,
  PermissionSecurityWarningDto,
  PrincipalId,
  QuotaInfoDto,
  ReviewTargetDto,
  ThreadGoalDto,
  ToolTraceItemDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnPhaseDto,
  TurnSegmentDto,
} from "../shared/contracts";

export type { ChannelId, ExternalChatId, ExternalThreadId, PrincipalId };

export type ApprovalMode = ApprovalModeDto;
export type CodeModeSetting = CodeModeDto;
export type McpOrchestrationMode = McpOrchestrationModeDto;

export interface AuthenticatedUser {
  principalId: PrincipalId;
  channel: ChannelId;
  externalUserId: string;
  id: number;
  displayName?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface ChannelCapabilities {
  supportsTopics: boolean;
  supportsControlPanel: boolean;
  supportsStreamingDrafts: boolean;
  supportsDocuments: boolean;
  supportsInteractivePermissions: boolean;
}

export interface ChannelTarget {
  channel: ChannelId;
  chatId: ExternalChatId;
  threadId?: ExternalThreadId;
  legacyChatId?: number;
  legacyThreadId?: number;
}

export interface TurnSnapshot {
  sessionId: string;
  runtimeId: string;
  runtimeName: string;
  workspaceRoot?: string;
  sessionName?: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  approvalMode: ApprovalMode;
  contextUsage: ContextUsageDto | null;
  phase: TurnPhaseDto;
  elapsedSec: number;
  thoughtText: string;
  answerMarkdown: string;
  tools: ToolTraceItemDto[];
  plan: Array<{ content: string; status: string; priority?: string }>;
  attachments: TurnAttachmentDto[];
  outputImages: TurnOutputImageDto[];
  imageOutputs: Array<{ mimeType: string; data: string }>;
  segments: TurnSegmentDto[];
  showThinking: boolean;
  showTools: boolean;
  errorMessage?: string;
}

export interface PermissionPromptPayload {
  token: string;
  sessionId: string;
  title: string;
  kind: string;
  requestKind?: PermissionRequestKindDto;
  nonAutoApprovable?: boolean;
  securityWarning?: PermissionSecurityWarningDto;
  opsRisk?: PermissionOpsRiskDto;
  preview?: string;
  options: Array<{ optionId: string; name: string; description?: string }>;
  questions?: PermissionQuestionItemDto[];
  elicitation?: PermissionElicitationDto;
}

export type PermissionDecisionOutcome =
  | {
      outcome: "selected";
      optionId: string;
      answers?: Record<string, string[]>;
      formContent?: Record<string, ElicitationFieldValueDto>;
    }
  | { outcome: "cancelled" };

export interface PermissionRequestInput {
  sessionId: string;
  toolCall?: { id?: string; title?: string; kind?: string };
  params: Record<string, unknown>;
  signal: AbortSignal;
  requestKind?: PermissionRequestKindDto;
  nonAutoApprovable?: boolean;
  securityWarning?: PermissionSecurityWarningDto;
}

export interface SessionRecord {
  id: string;
  channel: ChannelId;
  externalChatId: ExternalChatId;
  externalThreadId: ExternalThreadId;
  ownerPrincipalId: PrincipalId;
  channelMetaJson: string | null;
  chatId: number;
  ownerUserId: number;
  threadId: number;
  runtimeId: string;
  workspaceRoot: string;
  acpSessionId: string | null;
  title: string;
  approvalMode: ApprovalMode;
  codeMode: CodeModeSetting;
  showThinking: boolean;
  showTools: boolean;
  configSnapshotJson: string | null;
  capabilitiesJson: string | null;
  availableCommandsJson?: string | null;
  statusMessageId: number | null;
  widgetMessageId: number | null;
  archived: boolean;
  customTitle: string | null;
  agentTitle: string | null;
  titleLocked: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSessionInput {
  id?: string;
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  externalThreadId?: ExternalThreadId;
  ownerPrincipalId?: PrincipalId;
  channelMetaJson?: string | null;
  chatId?: number;
  ownerUserId?: number;
  threadId?: number;
  runtimeId: string;
  workspaceRoot: string;
  acpSessionId?: string | null;
  title: string;
  approvalMode?: ApprovalMode;
  codeMode?: CodeModeSetting;
  showThinking?: boolean;
  showTools?: boolean;
}

export interface UpdateSessionPatch {
  runtimeId?: string;
  workspaceRoot?: string;
  acpSessionId?: string | null;
  title?: string;
  approvalMode?: ApprovalMode;
  codeMode?: CodeModeSetting;
  showThinking?: boolean;
  showTools?: boolean;
  configSnapshotJson?: string | null;
  capabilitiesJson?: string | null;
  availableCommandsJson?: string | null;
  channelMetaJson?: string | null;
  statusMessageId?: number | null;
  widgetMessageId?: number | null;
  archived?: boolean;
  customTitle?: string | null;
  agentTitle?: string | null;
  titleLocked?: boolean;
}

export interface UserPrefsRecord {
  principalId: PrincipalId;
  userId: number;
  defaultRuntimeId: string | null;
  defaultWorkspace: string | null;
  activeSessionId: string | null;
  pinnedWorkspaces: string[];
  showThinking: boolean;
  showTools: boolean;
  updatedAt: number;
}

export interface RecentWorkspaceStat {
  workspaceRoot: string;
  useCount: number;
  lastUsedAt: number;
}

export interface EventLogRecord {
  id: number;
  sessionId: string | null;
  kind: string;
  summary: string;
  payloadJson: string | null;
  createdAt: number;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  toolsJson: string;
  planJson: string;
  attachmentsJson: string;
  outputImagesJson: string;
  segmentsJson: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage: string | null;
  createdAt: number;
}

export interface SaveTurnInput {
  id?: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  tools: unknown[];
  plan: unknown[];
  attachments?: TurnAttachmentDto[];
  outputImages?: TurnOutputImageDto[];
  segments?: TurnSegmentDto[];
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage?: string | null;
}

export type PromptFailure = "open" | "auth" | "attachment" | "prepare" | "stopped";

export interface PendingPromptRecord {
  state: "pending" | "claimed" | "retry_wait" | "failed";
  attemptCount: number;
  nextAttemptAt: number | null;
  lastError: PromptFailure | null;
  id: string;
  sessionId: string;
  requestId: string | null;
  mode: "follow_up" | "steer";
  priority: number;
  promptText: string;
  displayPrompt: string;
  attachmentsJson: string;
  attachmentIdsJson: string;
  imagesJson: string;
  channel: ChannelId;
  externalChatId: ExternalChatId;
  inboundExternalThreadId: ExternalThreadId;
  chatId: number | null;
  inboundThreadId: number | null;
  replyToMessageId: string | null;
  createdAt: number;
}

export interface EnqueuePendingPromptInput {
  id?: string;
  sessionId: string;
  requestId?: string | null;
  mode: "follow_up" | "steer";
  priority?: number;
  promptText: string;
  displayPrompt: string;
  attachments?: TurnAttachmentDto[];
  attachmentIds?: string[];
  images?: PromptImageInput[];
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  inboundExternalThreadId?: ExternalThreadId;
  chatId?: number;
  inboundThreadId?: number;
  replyToMessageId?: string | number;
}

export interface StoredAttachmentFile extends TurnAttachmentDto {
  absPath: string;
}

export interface PromptImageInput {
  mimeType: string;
  data: string;
}

export interface PromptAudioInput {
  mimeType: string;
  data: string;
}

export interface ToolAutoApproveInfo {
  id?: string;
  title?: string;
  kind?: string;
  optionId: string;
}

export interface AvailableCommandInfo {
  name: string;
  description: string;
  input?: { hint: string } | null;
}

export interface DomainAuthMethod {
  id: string;
  name?: string;
  type?: string;
  description?: string | null;
}

export type NormalizedAgentEvent =
  | { type: "thought_delta"; sessionId: string; text: string }
  | { type: "message_delta"; sessionId: string; text: string; messageId?: string }
  | {
      type: "message_item";
      sessionId: string;
      messageId: string;
      phase: "started" | "completed";
      messagePhase?: string;
      text?: string;
    }
  | { type: "image_output"; sessionId: string; mimeType: string; data: string; uri?: string }
  | {
      type: "tool_call";
      observedAt?: number;
      sessionId: string;
      toolCallId: string;
      title: string;
      kind?: string;
      status: string;
      detail?: string;
      command?: string;
      exitCode?: number;
      filePath?: string;
      diffPreview?: string;
      opsCard?: OpsCardDto;
      rawInput?: unknown;
    }
  | {
      type: "tool_call_update";
      observedAt?: number;
      sessionId: string;
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      detail?: string;
      detailDelta?: string;
      command?: string;
      exitCode?: number;
      filePath?: string;
      diffPreview?: string;
      opsCard?: OpsCardDto;
    }
  | {
      type: "plan_update";
      sessionId: string;
      entries: Array<{ content: string; status: string; priority?: string }>;
    }
  | { type: "config_updated"; sessionId: string; configOptions: AcpConfigOptionDto[] }
  | { type: "mode_updated"; sessionId: string; currentModeId: string }
  | { type: "commands_updated"; sessionId: string; commands: AvailableCommandInfo[] }
  | { type: "usage_updated"; sessionId: string; usage: Record<string, unknown> }
  | { type: "session_info_updated"; sessionId: string; title?: string }
  | {
      type: "subagent_update";
      sessionId: string;
      agentId: string;
      state?: string;
      label?: string;
      summary?: string;
      error?: string;
      parentAgentId?: string;
      childActivity?: string;
      started?: boolean;
      tokens?: number;
    }
  | {
      type: "thread_goal_updated";
      sessionId: string;
      state: string;
      goal: ThreadGoalDto | null;
    }
  | { type: "plan_proposed"; sessionId: string; text: string }
  | {
      type: "notice";
      sessionId: string;
      text: string;
      level?: string;
      resetsAt?: number;
      willRetry?: boolean;
      retryAction?: "reset_pending_message" | "none";
      attempt?: number;
      maxAttempts?: number;
      code?: string;
    }
  | { type: "unknown"; sessionId: string; kind: string; raw: Record<string, unknown> };

export interface TurnEventSink {
  onEvent: (event: NormalizedAgentEvent) => void;
  onAutoApproved?: (toolCall: ToolAutoApproveInfo) => void;
}

export type ChannelAlertKind =
  | "disconnected"
  | "error"
  | "quota_warning"
  | "auth_required"
  | "session_restore_fallback"
  | "external";

export interface ChannelAlert {
  sessionId: string;
  kind: ChannelAlertKind;
  message: string;
  title?: string;
  authMethods?: DomainAuthMethod[];
}

export interface RuntimeBasicInfo {
  id: string;
  name: string;
  description: string;
}

export type McpServerDescriptor = Record<string, unknown>;

/** Structural mirror of ACP MCP health monitors, keeping `src/domain` decoupled from `@yitom/acp-client`. */
export interface McpHealthMonitorLike {
  readonly discoveries: number;
  readonly disconnects: number;
  readonly activeClients?: number;
  readonly lastDiscoveredAt?: string | null;
  readonly hasDiscoveredClient: boolean;
  waitForDiscovery(after: number, signal: AbortSignal, timeoutMs?: number): Promise<void>;
}

export interface SessionMcpContext {
  session: SessionRecord;
  runtimeId: string;
  workspaceRoot: string;
  codeMode: CodeModeSetting;
  orchestrationMode: McpOrchestrationMode;
}

export interface SessionMcpAttachment {
  mcpServers: McpServerDescriptor[];
  /** Descriptor delivery and tool discovery are separate events. */
  onSessionOpen?: (status: "accepted" | "unconfirmed" | "rejected") => void;
  promptHint?: (text: string) => string | undefined;
  mcpHealth?: McpHealthMonitorLike;
  onColdRestart?: (input: unknown) => Promise<void>;
  dispose?: () => Promise<void> | void;
}

export type WorkspaceValidationResult =
  | { ok: true; path: string }
  | { ok: false; reason: string };

export type DomainResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };

export interface SessionRuntimeSnapshot {
  record: SessionRecord;
  runtimeName: string;
  connectionStatus: ConnectionStatusDto;
  isTurnRunning: boolean;
  capabilities: {
    runtimeId?: string;
    agentName?: string;
    agentVersion?: string;
    protocolVersion?: number;
    supportsResume: boolean;
    supportsLoad: boolean;
    supportsClose?: boolean;
    supportsDelete?: boolean;
    supportsListSessions?: boolean;
    supportsImages: boolean;
    supportsAudio?: boolean;
    audioPromptSupport?: AudioPromptSupportDto;
    sttConfigured?: boolean;
    supportsEmbeddedContext?: boolean;
    supportsCodeMode: boolean;
    supportsConfigOptions?: boolean;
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
    authMethods?: DomainAuthMethod[];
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
  availableCommands: AvailableCommandInfo[];
  quota: QuotaInfoDto | null;
  contextUsage: ContextUsageDto | null;
  threadGoal?: ThreadGoalDto | null;
  lastActivityAt: number;
  lastError?: string;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export class SessionNotFoundError extends DomainError {
  constructor(sessionId: string) {
    super("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    this.name = "SessionNotFoundError";
  }
}

export class SessionAccessDeniedError extends DomainError {
  constructor(sessionId: string) {
    super("SESSION_ACCESS_DENIED", `Access denied to session: ${sessionId}`);
    this.name = "SessionAccessDeniedError";
  }
}

export class InvalidAllowedRootsError extends DomainError {
  constructor(
    public readonly allowedRoots: string[],
    public readonly homePath: string,
  ) {
    super(
      "INVALID_ALLOWED_ROOTS",
      `configured allowedRoots are missing or invalid: ${allowedRoots.join(", ")}`,
    );
    this.name = "InvalidAllowedRootsError";
  }
}
