import type {
  AcpConfigOptionDto,
  ApprovalModeDto,
  CodeModeDto,
  ConnectionStatusDto,
  ContextUsageDto,
  QuotaInfoDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnSegmentDto,
} from "../shared/contracts";

export type ApprovalMode = ApprovalModeDto;
export type CodeModeSetting = CodeModeDto;

export interface SessionRecord {
  id: string;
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
  chatId: number;
  ownerUserId?: number;
  threadId: number;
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
  statusMessageId?: number | null;
  widgetMessageId?: number | null;
  archived?: boolean;
  customTitle?: string | null;
  agentTitle?: string | null;
  titleLocked?: boolean;
}

export interface UserPrefsRecord {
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

export interface StoredAttachmentFile extends TurnAttachmentDto {
  absPath: string;
}

export interface PromptImageInput {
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
  | { type: "message_delta"; sessionId: string; text: string }
  | { type: "image_output"; sessionId: string; mimeType: string; data: string; uri?: string }
  | {
      type: "tool_call";
      sessionId: string;
      toolCallId: string;
      title: string;
      kind?: string;
      status: string;
      rawInput?: unknown;
    }
  | {
      type: "tool_call_update";
      sessionId: string;
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      detail?: string;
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
  | { type: "notice"; sessionId: string; text: string; level?: string }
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
    supportsImages: boolean;
    supportsAudio?: boolean;
    supportsEmbeddedContext?: boolean;
    supportsCodeMode: boolean;
    supportsConfigOptions?: boolean;
    supportsModelSwitch: boolean;
    supportsThinkingSwitch: boolean;
    supportsModeSwitch: boolean;
    supportsSlashCommands?: boolean;
    supportsQuota: boolean;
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
