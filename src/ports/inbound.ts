import type { WorkspacePreview } from "./workspace-preview";
import type { SessionImagesDto } from "../shared/reader-citations";
import type { SessionMetricsDto } from "../shared/session-metrics";
import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import type { UploadAction, UploadReceipt } from "../shared/large-upload";
import type {
  ApprovalMode,
  AuthenticatedUser,
  ChannelAlert,
  ChannelId,
  CodeModeSetting,
  ExternalChatId,
  ExternalThreadId,
  PrincipalId,
  PromptAudioInput,
  PromptImageInput,
  SessionRecord,
  SessionRuntimeSnapshot,
  TurnRecord,
} from "../domain/models";
import type {
  BootstrapResponseDto,
  ListLocalSessionsResponseDto,
  LocalSessionScopeDto,
  MermaidExportFormat,
  PendingPermissionDto,
  PermissionResponsePayloadDto,
  PromptBusyModeDto,
  QueuedPromptDto,
  QuotaInfoDto,
  ReviewTargetDto,
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeEntryDto,
  SessionSummaryDto,
  ThreadGoalDto,
  TurnAttachmentDto,
  WorkspaceBrowseResponseDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceGitDiffDto,
  WorkspaceQuickEntryDto,
} from "../shared/contracts";

export interface CreateIsolatedSessionParams {
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  currentExternalThreadId?: ExternalThreadId;
  ownerPrincipalId?: PrincipalId;
  chatId?: number;
  userId?: number;
  currentThreadId?: number;
  isPrivateChat: boolean;
  runtimeId: string;
  workspacePath: string;
  notifyChannel?: boolean;
  notifyTelegram?: boolean;
  allowMultipleInChat?: boolean;
}

export type CreateIsolatedSessionResult =
  | {
      ok: true;
      record: SessionRecord;
      targetThreadId: number;
      targetExternalThreadId: ExternalThreadId;
      topicCreated: boolean;
      topicError?: string;
      openError?: { code: string; message: string };
    }
  | { ok: false; error: string };

export interface ImportLocalSessionParams {
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  currentExternalThreadId?: ExternalThreadId;
  ownerPrincipalId?: PrincipalId;
  chatId?: number;
  userId?: number;
  currentThreadId?: number;
  isPrivateChat: boolean;
  runtimeId: string;
  acpSessionId: string;
  workspacePath: string;
  title?: string | null;
  notifyChannel?: boolean;
  allowMultipleInChat?: boolean;
}

export type ImportLocalSessionResult =
  | {
      ok: true;
      record: SessionRecord;
      targetThreadId: number;
      targetExternalThreadId: ExternalThreadId;
      topicCreated: boolean;
      topicError?: string;
      alreadyImported: boolean;
    }
  | { ok: false; error: string };

export interface UpdateSessionConfigPatch {
  configId?: string;
  value?: string | number | boolean;
  approvalMode?: ApprovalMode;
  showThinking?: boolean;
  showTools?: boolean;
  codeMode?: CodeModeSetting;
}

export interface ExecuteTurnParams {
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  inboundExternalThreadId?: ExternalThreadId;
  chatId?: number;
  inboundThreadId?: number;
  sessionId: string;
  promptText: string;
  displayPrompt?: string;
  images?: PromptImageInput[];
  audios?: PromptAudioInput[];
  audioFallbackText?: string;
  attachments?: TurnAttachmentDto[];
  attachmentIds?: string[];
  replyToMessageId?: string | number;
  requestId?: string;
  whenBusy?: PromptBusyModeDto;
}

export type SubmitPromptResult =
  | { status: "started"; deduplicated?: boolean }
  | { status: "steered"; deduplicated?: boolean }
  | {
      status: "queued";
      item: QueuedPromptDto;
      position: number;
      deduplicated: boolean;
      interruptedCurrent?: boolean;
    }
  | {
      status: "rejected";
      reason: "busy" | "draining" | "not_found" | "invalid_attachment";
      message: string;
    };

export interface ExternalNotificationInput {
  sessionId?: string;
  channel?: ChannelId;
  externalChatId?: ExternalChatId;
  externalThreadId?: ExternalThreadId;
  chatId?: number;
  threadId?: number;
  title?: string;
  message: string;
}

export type BootstrapUserInput =
  | AuthenticatedUser
  | {
      id: number;
      principalId?: PrincipalId;
      channel?: ChannelId;
      externalUserId?: string;
      displayName?: string;
      first_name?: string;
      username?: string;
    };

export interface SessionUseCases {
  projectConfig(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult>;
  listRuntimeCatalog(): RuntimeEntryDto[];
  listEnrichedSessions(userId: PrincipalId | number, limit?: number): SessionSummaryDto[];
  getBootstrapData(
    user: BootstrapUserInput,
    options?: { sessionId?: string },
  ): BootstrapResponseDto;
  getActiveSessionRecord(sessionId: string): SessionRecord | null;
  getSessionOwnerPrincipal(sessionId: string): PrincipalId | null;
  getSessionOwnerId(sessionId: string): number | null;
  getLatestExternalChatId(
    userId: PrincipalId | number,
    channel?: ChannelId,
  ): { channel: ChannelId; externalChatId: ExternalChatId } | null;
  getLatestChatId(userId?: PrincipalId | number): number | null;
  setActiveSession(userId: PrincipalId | number | undefined, sessionId: string): void;
  createIsolatedSession(params: CreateIsolatedSessionParams): Promise<CreateIsolatedSessionResult>;
  listLocalSessions(
    userId: PrincipalId | number,
    options?: {
      scope?: LocalSessionScopeDto;
      workspacePath?: string;
      runtimeId?: string;
      forceRefresh?: boolean;
    },
  ): Promise<ListLocalSessionsResponseDto>;
  importLocalSession(params: ImportLocalSessionParams): Promise<ImportLocalSessionResult>;
  getSessionState(
    sessionId: string,
    opts?: { connect?: boolean },
  ): Promise<SessionRuntimeSnapshot | null>;
  renameSession(sessionId: string, customTitle: string | null): Promise<SessionRuntimeSnapshot | null>;
  updateConfig(
    sessionId: string,
    patch: UpdateSessionConfigPatch,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }>;
  refreshQuota(sessionId: string): Promise<{
    quota: QuotaInfoDto | null;
    view: SessionRuntimeSnapshot | null;
  }>;
  reconnectSession(sessionId: string): Promise<{
    ok: boolean;
    view: SessionRuntimeSnapshot | null;
  }>;
  compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }>;
  rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  >;
  forkSession(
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
  >;
  getThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  >;
  setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<
    { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  >;
  clearThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; cleared: boolean; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  >;
  startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  >;
  getAuthFlow?(sessionId: string): RuntimeAuthFlowDto | null;
  checkRemoteAuthStatus?(sessionId: string): Promise<RuntimeAuthStatusDto | null>;
  startRemoteAuth?(
    sessionId: string,
    options?: { methodId?: string; logoutFirst?: boolean },
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }>;
  submitRemoteAuthCode?(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }>;
  cancelRemoteAuth?(sessionId: string): Promise<boolean>;
  logoutSession?(
    sessionId: string,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }>;
  archiveSession(sessionId: string): Promise<SessionRecord | null>;
}

export interface OperationsUseCases {
  diagnose(minutes: number): import("../shared/operations").OperationsDiagnosis;
  local(): import("../shared/operations").HostReading | null;
  report(): Promise<import("../shared/operations").OperationsReport>;
}

export interface SessionMetricsUseCases {
  read(sessionId: string): SessionMetricsDto;
}

export interface TurnUseCases {
  resumeAfterAuth?(sessionId: string): void;
  executeTurn(params: ExecuteTurnParams): Promise<void>;
  submitPrompt(params: ExecuteTurnParams): Promise<SubmitPromptResult>;
  transcribeSessionAudio?(params: {
    sessionId: string;
    attachmentId: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  cancelTurn(sessionId: string): Promise<void>;
  listQueuedPrompts(sessionId: string): QueuedPromptDto[];
  listAllQueuedPromptsForUser(userId: PrincipalId | number): QueuedPromptDto[];
  cancelQueuedPrompt(sessionId: string, queueId: string): boolean;
  promoteQueuedPrompt(
    sessionId: string,
    queueId: string,
  ): Promise<{ ok: boolean; item?: QueuedPromptDto }>;
  clearQueuedPrompts(sessionId: string): number;
  recoverOnStartup(): { interruptedTurns: number; pendingSessions: string[] };
  reattachActiveTurns?(): Promise<{
    reattachedTurns: number;
    interruptedTurns: number;
    pendingSessions: string[];
  }>;
  flushActiveTurns?(): void;
  isSessionTurnRunning(sessionId: string): boolean;
  getActiveTurnCount(): number;
  isDraining(): boolean;
  beginDrain(): void;
  waitForDrain(timeoutMs?: number): Promise<boolean>;
  listTurns(sessionId: string, limit?: number, offset?: number): TurnRecord[];
  getTurnDetail(
    turnId: string,
    userId?: PrincipalId | number,
  ): {
    turn: TurnRecord;
    session: SessionRuntimeSnapshot | null;
  } | null;
}

export interface WorkspaceUseCases {
  transferUpload(sessionId: string, input: UploadAction, userId: PrincipalId | number): Promise<UploadReceipt>;
  browseWorkspaces(
    targetPath?: string,
    options?: { showHidden?: boolean },
  ): Promise<WorkspaceBrowseResponseDto>;
  togglePinnedWorkspace(
    userId: PrincipalId | number,
    workspacePath: string,
    pinned: boolean,
  ): {
    pinnedWorkspaces: string[];
    recentWorkspaces: WorkspaceQuickEntryDto[];
  };
  listSessionImages(sessionId: string, userId: PrincipalId | number): SessionImagesDto;
  listSessionFiles(
    sessionId: string,
    relPath: string,
    userId?: PrincipalId | number,
  ): Promise<{ relPath: string; entries: WorkspaceDirEntryDto[] }>;
  readSessionFile(
    sessionId: string,
    relPath: string,
    userId?: PrincipalId | number,
  ): Promise<WorkspaceFileContentDto>;
  openSessionPreview(sessionId: string, path: string, userId: PrincipalId): Promise<WorkspacePreview>;
  readSessionFileRaw(
    sessionId: string,
    relPath: string,
    userId?: PrincipalId | number,
    maxBytes?: number,
  ): Promise<{ fileName: string; relPath: string; mimeType: string; size: number; data: Buffer }>;
  getSessionGitDiff(sessionId: string, userId?: PrincipalId | number): Promise<WorkspaceGitDiffDto>;
  uploadSessionAttachment(
    sessionId: string,
    input: { fileName: string; mimeType: string; data: Buffer },
    userId?: PrincipalId | number,
  ): Promise<TurnAttachmentDto>;
  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    userId?: PrincipalId | number,
  ): Promise<{ fileName: string; mimeType: string; size: number; data: Buffer | Blob } | null>;
}

export interface PermissionUseCases {
  listPendingForUser(userId: PrincipalId | number): PendingPermissionDto[];
  listPendingForSession(sessionId: string, userId: PrincipalId | number): PendingPermissionDto[];
  respondToPermission(
    sessionId: string,
    token: string,
    choice: PermissionResponsePayloadDto,
    userId: PrincipalId | number,
  ): { ok: true; statusText: string } | { ok: false; status: 400 | 403 | 404; error: string };
}

export interface NotificationUseCases {
  emitSessionAlert(alert: ChannelAlert): Promise<void>;
  sendExternalNotification(
    input: ExternalNotificationInput,
  ): Promise<{ ok: true } | { ok: false; status: 400 | 503; error: string }>;
}

export interface ExportMermaidInput {
  userId: PrincipalId | number;
  format: MermaidExportFormat;
  source: string;
  svg?: string;
  theme?: "dark" | "light";
  backgroundColor?: string;
  fileName?: string;
  sessionId?: string;
  deliverToChat?: boolean;
}

export interface ExportWorkspaceFileInput {
  userId: PrincipalId | number;
  sessionId: string;
  relPath: string;
  deliverToChat?: boolean;
  caption?: string;
}

export interface MediaExportUseCases {
  exportMermaid(
    input: ExportMermaidInput,
  ): Promise<
    | {
        ok: true;
        token: string;
        fileName: string;
        mimeType: string;
        size: number;
        sentToChat: boolean;
      }
    | { ok: false; status: 400 | 403 | 404 | 503; error: string }
  >;
  exportWorkspaceFile(
    input: ExportWorkspaceFileInput,
  ): Promise<
    | {
        ok: true;
        token: string;
        fileName: string;
        mimeType: string;
        size: number;
        sentToChat: boolean;
      }
    | { ok: false; status: 400 | 403 | 404 | 503; error: string }
  >;
  getDownloadArtifact(token: string, userId?: string): { data: Buffer; fileName: string; mimeType: string } | null;
}

export interface TerminalAttachSink {
  onOutput(data: string): void;
  onExit(code: number | null, signal?: number): void;
}

export interface TerminalUseCases {
  authorizeSessionTerminal(
    sessionId: string,
    userId: PrincipalId | number,
  ): { ok: true; cwd: string } | { ok: false; status: 403 | 404 | 503; error: string };
  attachClient(params: {
    sessionId: string;
    userId: PrincipalId | number;
    clientId: string;
    cols?: number;
    rows?: number;
    sink: TerminalAttachSink;
  }): { cwd: string; cols: number; rows: number; history: string };
  writeInput(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  restart(sessionId: string, userId: PrincipalId | number): { cwd: string; cols: number; rows: number };
  detachClient(sessionId: string, clientId: string): void;
  closeSessionTerminal(sessionId: string): void;
}
