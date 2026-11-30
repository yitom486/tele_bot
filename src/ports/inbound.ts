import type {
  ApprovalMode,
  ChannelAlert,
  CodeModeSetting,
  PromptImageInput,
  SessionRecord,
  SessionRuntimeSnapshot,
  TurnRecord,
} from "../domain/models";
import type {
  BootstrapResponseDto,
  MermaidExportFormat,
  PendingPermissionDto,
  QuotaInfoDto,
  RuntimeEntryDto,
  SessionSummaryDto,
  TurnAttachmentDto,
  WorkspaceBrowseResponseDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceGitDiffDto,
  WorkspaceQuickEntryDto,
} from "../shared/contracts";

export interface CreateIsolatedSessionParams {
  chatId: number;
  userId?: number;
  currentThreadId: number;
  isPrivateChat: boolean;
  runtimeId: string;
  workspacePath: string;
  notifyTelegram?: boolean;
}

export type CreateIsolatedSessionResult =
  | {
      ok: true;
      record: SessionRecord;
      targetThreadId: number;
      topicCreated: boolean;
      topicError?: string;
      openError?: { code: string; message: string };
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
  chatId: number;
  inboundThreadId: number;
  sessionId: string;
  promptText: string;
  displayPrompt?: string;
  images?: PromptImageInput[];
  attachments?: TurnAttachmentDto[];
  attachmentIds?: string[];
  replyToMessageId?: number;
}

export interface ExternalNotificationInput {
  sessionId?: string;
  chatId?: number;
  threadId?: number;
  title?: string;
  message: string;
}

export interface SessionUseCases {
  listRuntimeCatalog(): RuntimeEntryDto[];
  listEnrichedSessions(userId: number, limit?: number): SessionSummaryDto[];
  getBootstrapData(
    user: {
      id: number;
      first_name?: string;
      username?: string;
    },
    options?: { sessionId?: string },
  ): BootstrapResponseDto;
  getActiveSessionRecord(sessionId: string): SessionRecord | null;
  getSessionOwnerId(sessionId: string): number | null;
  getLatestChatId(userId?: number): number | null;
  setActiveSession(userId: number | undefined, sessionId: string): void;
  createIsolatedSession(params: CreateIsolatedSessionParams): Promise<CreateIsolatedSessionResult>;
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
  archiveSession(sessionId: string): Promise<SessionRecord | null>;
}

export interface TurnUseCases {
  executeTurn(params: ExecuteTurnParams): Promise<void>;
  cancelTurn(sessionId: string): Promise<void>;
  isSessionTurnRunning(sessionId: string): boolean;
  getActiveTurnCount(): number;
  isDraining(): boolean;
  beginDrain(): void;
  waitForDrain(timeoutMs?: number): Promise<boolean>;
  listTurns(sessionId: string, limit?: number, offset?: number): TurnRecord[];
  getTurnDetail(
    turnId: string,
    userId?: number,
  ): {
    turn: TurnRecord;
    session: SessionRuntimeSnapshot | null;
  } | null;
}

export interface WorkspaceUseCases {
  browseWorkspaces(
    targetPath?: string,
    options?: { showHidden?: boolean },
  ): Promise<WorkspaceBrowseResponseDto>;
  togglePinnedWorkspace(
    userId: number,
    workspacePath: string,
    pinned: boolean,
  ): {
    pinnedWorkspaces: string[];
    recentWorkspaces: WorkspaceQuickEntryDto[];
  };
  listSessionFiles(
    sessionId: string,
    relPath: string,
    userId?: number,
  ): Promise<{ relPath: string; entries: WorkspaceDirEntryDto[] }>;
  readSessionFile(
    sessionId: string,
    relPath: string,
    userId?: number,
  ): Promise<WorkspaceFileContentDto>;
  getSessionGitDiff(sessionId: string, userId?: number): Promise<WorkspaceGitDiffDto>;
  uploadSessionAttachment(
    sessionId: string,
    input: { fileName: string; mimeType: string; data: Buffer },
    userId?: number,
  ): Promise<TurnAttachmentDto>;
  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    userId?: number,
  ): Promise<{ fileName: string; mimeType: string; size: number; data: Buffer } | null>;
}

export interface PermissionUseCases {
  listPendingForUser(userId: number): PendingPermissionDto[];
  listPendingForSession(sessionId: string, userId: number): PendingPermissionDto[];
  respondToPermission(
    sessionId: string,
    token: string,
    choice: { optionId?: string; cancel?: boolean },
    userId: number,
  ): { ok: true; statusText: string } | { ok: false; status: 400 | 403 | 404; error: string };
}

export interface NotificationUseCases {
  emitSessionAlert(alert: ChannelAlert): Promise<void>;
  sendExternalNotification(
    input: ExternalNotificationInput,
  ): Promise<{ ok: true } | { ok: false; status: 400 | 503; error: string }>;
}

export interface ExportMermaidInput {
  userId: number;
  format: MermaidExportFormat;
  source: string;
  svg?: string;
  theme?: "dark" | "light";
  backgroundColor?: string;
  fileName?: string;
  sessionId?: string;
  deliverToChat?: boolean;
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
  getDownloadArtifact(token: string): { data: Buffer; fileName: string; mimeType: string } | null;
}

export interface TerminalAttachSink {
  onOutput(data: string): void;
  onExit(code: number | null, signal?: number): void;
}

export interface TerminalUseCases {
  authorizeSessionTerminal(
    sessionId: string,
    userId: number,
  ): { ok: true; cwd: string } | { ok: false; status: 403 | 404 | 503; error: string };
  attachClient(params: {
    sessionId: string;
    userId: number;
    clientId: string;
    cols?: number;
    rows?: number;
    sink: TerminalAttachSink;
  }): { cwd: string; cols: number; rows: number; history: string };
  writeInput(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  restart(sessionId: string, userId: number): { cwd: string; cols: number; rows: number };
  detachClient(sessionId: string, clientId: string): void;
  closeSessionTerminal(sessionId: string): void;
}
