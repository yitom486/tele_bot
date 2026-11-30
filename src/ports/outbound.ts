import type {
  ApprovalMode,
  ChannelAlert,
  CodeModeSetting,
  CreateSessionInput,
  DomainResult,
  EventLogRecord,
  NormalizedAgentEvent,
  PromptImageInput,
  RecentWorkspaceStat,
  RuntimeBasicInfo,
  SaveTurnInput,
  SessionRecord,
  SessionRuntimeSnapshot,
  StoredAttachmentFile,
  ToolAutoApproveInfo,
  TurnEventSink,
  TurnRecord,
  UpdateSessionPatch,
  UserPrefsRecord,
  WorkspaceValidationResult,
} from "../domain/models";
import type {
  LiveStreamDeltaDto,
  PendingPermissionDto,
  QuotaInfoDto,
  RuntimeEntryDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  WorkspaceBrowseResponseDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceGitDiffDto,
} from "../shared/contracts";

export type AppEvent =
  | { type: "session.updated"; sessionId?: string }
  | { type: "session.quota_updated"; sessionId: string }
  | { type: "turn.delta"; payload: LiveStreamDeltaDto }
  | { type: "turn.finished"; turnId: string; sessionId: string; turn?: TurnRecord | null }
  | { type: "permission.requested"; payload: PendingPermissionDto }
  | { type: "permission.resolved"; token: string; sessionId: string; statusText: string };

export type AppEventListener = (event: AppEvent) => void;

export interface EventBusPort {
  on(listener: AppEventListener): () => void;
  emit(event: AppEvent): void;
  clear(): void;
}

export interface SessionRepositoryPort {
  getSessionById(id: string): SessionRecord | null;
  getSessionByThread(chatId: number, threadId?: number): SessionRecord | null;
  listSessions(options?: {
    chatId?: number;
    ownerUserId?: number;
    includeArchived?: boolean;
    limit?: number;
  }): SessionRecord[];
  createSessionRecord(input: CreateSessionInput): SessionRecord;
  updateSessionRecord(id: string, patch: UpdateSessionPatch): SessionRecord | null;
  setSessionCustomTitle(id: string, title: string | null): SessionRecord | null;
  setSessionAgentTitle(id: string, title: string): SessionRecord | null;
  archiveSessionRecord(id: string): SessionRecord | null;
  getUserPrefs(userId: number): UserPrefsRecord | null;
  upsertUserPrefs(input: {
    userId: number;
    defaultRuntimeId?: string | null;
    defaultWorkspace?: string | null;
    activeSessionId?: string | null;
    pinnedWorkspaces?: string[];
    showThinking?: boolean;
    showTools?: boolean;
  }): UserPrefsRecord;
  listRecentWorkspaces(userId: number, limit?: number): RecentWorkspaceStat[];
  appendEventLog(input: {
    sessionId?: string | null;
    kind: string;
    summary: string;
    payload?: unknown;
  }): void;
  listEventLogs(sessionId?: string, limit?: number): EventLogRecord[];
  saveTurnRecord(input: SaveTurnInput, maxPerSession?: number): TurnRecord;
  getTurnById(id: string): TurnRecord | null;
  listTurnsBySession(sessionId: string, limit?: number, offset?: number): TurnRecord[];
}

export interface AgentRuntimePort {
  listRuntimeCatalog(): RuntimeEntryDto[];
  resolveRuntime(runtimeId: string): RuntimeBasicInfo | null;
  getRuntimeView(sessionId: string): SessionRuntimeSnapshot | null;
  openOrRestoreSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { images?: PromptImageInput[] },
    sink?: TurnEventSink,
  ): Promise<DomainResult<unknown>>;
  cancelTurn(sessionId: string): Promise<DomainResult<void>>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | number | boolean,
  ): Promise<DomainResult<SessionRuntimeSnapshot>>;
  setApprovalMode(sessionId: string, mode: ApprovalMode): SessionRuntimeSnapshot | null;
  setDisplayPreferences(
    sessionId: string,
    prefs: { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
  ): SessionRuntimeSnapshot | null;
  setManualTitle(sessionId: string, title: string | null): SessionRuntimeSnapshot | null;
  ensureInitialAutoTitle(sessionId: string, promptText: string): void;
  refreshQuota(sessionId: string): Promise<QuotaInfoDto | null>;
  authenticate(sessionId: string, methodId: string): Promise<DomainResult<void>>;
  reconnectSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>>;
  archiveSession(sessionId: string): Promise<void>;
  startHealthLoop(): void;
  disposeAll(): Promise<void>;
}

export interface TurnStreamHandlePort {
  start(): void;
  onEvent(event: NormalizedAgentEvent): void;
  onAutoApproved(info: ToolAutoApproveInfo): void;
  finish(outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean }): Promise<void>;
}

export interface CreateTurnStreamParams {
  view: SessionRuntimeSnapshot;
  chatId: number;
  threadId: number;
  replyToMessageId?: number;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  saveOutputImage?: (img: {
    mimeType: string;
    data: string;
    index: number;
  }) => Promise<TurnOutputImageDto | null>;
  onCancelRequested: () => Promise<void>;
  onLiveDelta: (payload: LiveStreamDeltaDto) => void;
  onTurnFinished: (turn: TurnRecord | null) => void;
}

export interface ChannelPresenterPort {
  createTopic(
    chatId: number,
    title: string,
  ): Promise<{ ok: true; threadId: number } | { ok: false; error: string }>;
  reopenTopic?(chatId: number, threadId: number): Promise<void>;
  closeTopic(chatId: number, threadId: number): Promise<void>;
  sendNotice(params: {
    chatId: number;
    threadId: number;
    markdown: string;
    fallbackPlain: string;
    jumpUrl?: { label: string; url: string };
  }): Promise<void>;
  sendAndPinControlPanel(sessionId: string): Promise<void>;
  syncTopicTitle(sessionId: string): Promise<void>;
  refreshControlPanel(sessionId: string): Promise<void>;
  getBotUsername(): string | undefined;
  createTurnStream(params: CreateTurnStreamParams): TurnStreamHandlePort;
  cancelActiveTurn(sessionId: string): Promise<boolean>;
  sendSessionAlert(session: SessionRecord, alert: ChannelAlert): Promise<void>;
  sendDirectMessage(params: {
    chatId: number;
    threadId?: number;
    title?: string;
    message: string;
  }): Promise<void>;
  sendDocument?(params: {
    chatId: number;
    threadId?: number;
    fileName: string;
    mimeType: string;
    data: Buffer;
    caption?: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface MermaidRenderPort {
  renderToPng(source: string): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }>;
  renderSvgToPng?(
    svg: string,
    options?: { theme?: "dark" | "light"; backgroundColor?: string },
  ): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }>;
}

export interface TerminalClientSink {
  onOutput(data: string): void;
  onExit(code: number | null, signal?: number): void;
}

export interface TerminalPort {
  attach(params: {
    sessionId: string;
    clientId: string;
    cwd: string;
    cols?: number;
    rows?: number;
    sink: TerminalClientSink;
  }): { cwd: string; cols: number; rows: number; history: string };
  write(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  restart(sessionId: string, cwd: string): { cwd: string; cols: number; rows: number };
  detach(sessionId: string, clientId: string): void;
  disposeSession(sessionId: string): void;
  disposeAll(): void;
}

export interface WorkspaceFsPort {
  validateWorkspacePath(inputPath: string): WorkspaceValidationResult;
  directoryExists(absPath: string): boolean;
  getBrowseRoots(): { homePath: string; rootPaths: string[]; defaultBrowsePath?: string };
  browseDirectories(
    targetPath?: string,
    options?: { showHidden?: boolean },
  ): Promise<WorkspaceBrowseResponseDto>;
  listDir(
    workspaceRoot: string,
    relPath: string,
  ): Promise<{ relPath: string; entries: WorkspaceDirEntryDto[] }>;
  readFile(workspaceRoot: string, relPath: string): Promise<WorkspaceFileContentDto>;
  getGitDiff(workspaceRoot: string): Promise<WorkspaceGitDiffDto>;
  saveSessionAttachment(
    workspaceRoot: string,
    input: { fileName: string; mimeType: string; data: Buffer; prefix?: "att" | "out" },
  ): Promise<StoredAttachmentFile>;
  resolveSessionAttachment(
    workspaceRoot: string,
    attachmentId: string,
  ): Promise<{
    id: string;
    kind: "image" | "file";
    absPath: string;
    relPath: string;
    fileName: string;
    mimeType: string;
    size: number;
    data: Buffer;
  } | null>;
}

export interface PermissionBridgePort {
  listPendingForSession(sessionId: string): PendingPermissionDto[];
  listAllPending(): PendingPermissionDto[];
  resolvePermission(
    token: string,
    choice: { optionId?: string; cancel?: boolean },
  ): { ok: true; statusText: string } | { ok: false; error: string };
}
