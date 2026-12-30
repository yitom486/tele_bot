import type { WorkspacePreview } from "./workspace-preview";
import type { OperationsConfig } from "../config/schema";
import type { HostReading, HostSample, ServiceReading } from "../shared/operations";
import type { TurnMeasurement } from "../shared/session-metrics";
import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import type { UploadAction, UploadReceipt } from "../shared/large-upload";
import type { TurnCredentials } from "../shared/contracts";
import type { WebAuthRenewal } from "../shared/web-auth";
import type {
  ApprovalMode,
  AuthenticatedUser,
  ChannelAlert,
  ChannelCapabilities,
  ChannelId,
  ChannelTarget,
  CodeModeSetting,
  CreateSessionInput,
  DomainAuthMethod,
  DomainResult,
  EnqueuePendingPromptInput,
  EventLogRecord,
  ExternalChatId,
  ExternalThreadId,
  NormalizedAgentEvent,
  PendingPromptRecord,
  PromptFailure,
  PermissionPromptPayload,
  PrincipalId,
  PromptAudioInput,
  PromptImageInput,
  RecentWorkspaceStat,
  RuntimeBasicInfo,
  SaveTurnInput,
  SessionMcpAttachment,
  SessionMcpContext,
  SessionRecord,
  SessionRuntimeSnapshot,
  StoredAttachmentFile,
  TurnEventSink,
  TurnRecord,
  TurnSnapshot,
  UpdateSessionPatch,
  UserPrefsRecord,
  WorkspaceValidationResult,
} from "../domain/models";
import type {
  LiveStreamDeltaDto,
  LocalRuntimeDiscoveryStatusDto,
  PendingPermissionDto,
  PermissionResponsePayloadDto,
  QueuedPromptDto,
  QuotaInfoDto,
  ReviewTargetDto,
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeEntryDto,
  ThreadGoalDto,
  TurnAttachmentDto,
  WorkspaceBrowseResponseDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceGitDiffDto,
} from "../shared/contracts";

export interface OperationsProbePort {
  local(): HostReading;
  services(targets: OperationsConfig["services"], signal: AbortSignal): Promise<ServiceReading[]>;
  remote(peer: OperationsConfig["peers"][number], signal: AbortSignal): Promise<HostSample>;
}

export interface OperationsStorePort {
  diagnosticStats(since: number, now: number): import("../shared/operations").LocalDiagnostics;
  saveOperations(batch: { name: string; sample: HostSample }[], services?: ServiceReading[]): void;
  readServices(): ServiceReading[];
  readOperations(name: string, since: number): HostSample[];
}

export type AppEvent =
  | { type: "session.updated"; sessionId?: string }
  | { type: "session.quota_updated"; sessionId: string }
  | { type: "turn.delta"; initial?: true; payload: LiveStreamDeltaDto }
  | { type: "turn.finished"; turnId: string; sessionId: string; turn?: TurnRecord | null }
  | { type: "queue.updated"; sessionId: string; items: QueuedPromptDto[] }
  | { type: "permission.requested"; payload: PendingPermissionDto }
  | { type: "permission.resolved"; token: string; sessionId: string; statusText: string }
  | { type: "auth.flow_updated"; payload: RuntimeAuthFlowDto };

export type AppEventListener = (event: AppEvent) => void;

export interface EventBusPort {
  on(listener: AppEventListener): () => void;
  emit(event: AppEvent): void;
  clear(): void;
}

export interface SessionRepositoryPort {
  getSessionById(id: string): SessionRecord | null;
  getSessionByChannelThread(
    channel: ChannelId,
    externalChatId: ExternalChatId,
    externalThreadId?: ExternalThreadId,
  ): SessionRecord | null;
  getSessionByThread(chatId: number, threadId?: number): SessionRecord | null;
  listSessions(options?: {
    channel?: ChannelId;
    externalChatId?: ExternalChatId;
    ownerPrincipalId?: PrincipalId;
    chatId?: number;
    ownerUserId?: PrincipalId | number;
    includeArchived?: boolean;
    limit?: number;
  }): SessionRecord[];
  createSessionRecord(input: CreateSessionInput): SessionRecord;
  updateSessionRecord(id: string, patch: UpdateSessionPatch): SessionRecord | null;
  getLatestAvailableCommandsByRuntime?(runtimeId: string): string | null;
  setSessionCustomTitle(id: string, title: string | null): SessionRecord | null;
  setSessionAgentTitle(id: string, title: string): SessionRecord | null;
  archiveSessionRecord(id: string): SessionRecord | null;
  getUserPrefs(userId: PrincipalId | number): UserPrefsRecord | null;
  upsertUserPrefs(input: {
    principalId?: PrincipalId;
    userId?: PrincipalId | number;
    defaultRuntimeId?: string | null;
    defaultWorkspace?: string | null;
    activeSessionId?: string | null;
    pinnedWorkspaces?: string[];
    showThinking?: boolean;
    showTools?: boolean;
  }): UserPrefsRecord;
  listRecentWorkspaces(userId: PrincipalId | number, limit?: number): RecentWorkspaceStat[];
  appendEventLog(input: {
    sessionId?: string | null;
    kind: string;
    summary: string;
    payload?: unknown;
  }): void;
  listEventLogs(sessionId?: string, limit?: number): EventLogRecord[];
  saveTurnRecord(input: SaveTurnInput, maxPerSession?: number): TurnRecord;
  markInterruptedTurns(sessionId?: string, excludeTurnIds?: string[]): number;
  getTurnById(id: string): TurnRecord | null;
  completedAnswers(sessionId: string): Iterable<string>;
  listTurnsBySession(sessionId: string, limit?: number, offset?: number): TurnRecord[];
  enqueuePendingPrompt(input: EnqueuePendingPromptInput): {
    record: PendingPromptRecord;
    deduplicated: boolean;
  };
  getPendingPromptByRequestId(sessionId: string, requestId: string): PendingPromptRecord | null;
  saveMeasurement(sessionId: string, sample: TurnMeasurement): void;
  listMeasurements(sessionId: string): TurnMeasurement[];
  countQueuedPrompts(sessionId: string): number;
  listPendingPrompts(sessionId: string): PendingPromptRecord[];
  listAllPendingPrompts(): PendingPromptRecord[];
  peekPendingPrompt(sessionId: string): PendingPromptRecord | null;
  claimPendingPrompt(sessionId: string, id: string, turnId: string): boolean;
  recoverPendingClaims(): void;
  failPendingClaim(turnId: string, error: PromptFailure, retryAt: number | null): void;
  commitPendingClaim(turn: SaveTurnInput & { id: string }, maxPerSession: number): boolean;
  pausePendingRetries(sessionId: string): boolean;
  resumeAuthPrompt(sessionId: string): boolean;
  promotePendingPrompt(sessionId: string, queueId: string): PendingPromptRecord | null;
  deletePendingPrompt(sessionId: string, queueId: string): boolean;
  clearPendingPrompts(sessionId: string): number;
}

export interface RecoverableTurnChannelMeta {
  channel: ChannelId;
  externalChatId: ExternalChatId;
  inboundExternalThreadId?: ExternalThreadId;
  chatId?: number;
  inboundThreadId?: number;
  replyToMessageId?: string | number;
  requestId?: string;
}

export interface RecoverableWorkerTurn {
  turnId: string;
  sessionId: string;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  startedAt: number;
  status: "running" | "finished";
  lastSeq: number;
  channelMeta?: RecoverableTurnChannelMeta;
}

export interface StartDetachedTurnParams {
  traceparent?: string;
  sessionId: string;
  turnId: string;
  prompt: string;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  images?: PromptImageInput[];
  audios?: PromptAudioInput[];
  audioFallbackText?: string;
  startedAt: number;
  channelMeta?: RecoverableTurnChannelMeta;
}

export interface TurnSubscriptionHandlers {
  onEvent: (seq: number, event: NormalizedAgentEvent) => void;
  onAutoApproved?: (
    seq: number,
    info: { id?: string; title?: string; kind?: string; optionId: string },
  ) => void;
  onFinished: (seq: number, result: DomainResult<unknown>) => void;
  onDisconnected?: () => void;
}

export interface RawLocalRuntimeSessionItem {
  runtimeId: string;
  runtimeName: string;
  acpSessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

export interface ListLocalSessionsPortResult {
  items: RawLocalRuntimeSessionItem[];
  runtimes: LocalRuntimeDiscoveryStatusDto[];
}

export interface AgentRuntimePort {
  projectConfig?(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult>;
  readonly isExternalWorker?: boolean;
  connect?(): Promise<void>;
  listRecoverableTurns?(): Promise<RecoverableWorkerTurn[]>;
  startDetachedTurn?(params: StartDetachedTurnParams): Promise<DomainResult<void>>;
  subscribeTurn?(
    turnId: string,
    afterSeq: number,
    handlers: TurnSubscriptionHandlers,
  ): Promise<() => void>;
  ackTurn?(turnId: string): Promise<void>;
  listLocalSessions?(options: {
    runtimeId?: string;
    cwd?: string;
    cwds?: string[];
    limitPerRuntime?: number;
    forceRefresh?: boolean;
  }): Promise<ListLocalSessionsPortResult>;
  listRuntimeCatalog(): RuntimeEntryDto[];
  resolveRuntime(runtimeId: string): RuntimeBasicInfo | null;
  getRuntimeView(sessionId: string): SessionRuntimeSnapshot | null;
  openOrRestoreSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
    sink?: TurnEventSink,
  ): Promise<DomainResult<unknown>>;
  steerPrompt?(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
  ): Promise<DomainResult<unknown>>;
  compactSession?(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<DomainResult<unknown>>;
  rewindSession?(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<DomainResult<unknown>>;
  forkSession?(
    sessionId: string,
    options?: {
      cwd?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
    },
  ): Promise<DomainResult<{ acpSessionId: string }>>;
  getThreadGoal?(sessionId: string): Promise<DomainResult<ThreadGoalDto | null>>;
  setThreadGoal?(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<DomainResult<ThreadGoalDto | null>>;
  clearThreadGoal?(sessionId: string): Promise<DomainResult<{ cleared: boolean }>>;
  startCodeReview?(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<DomainResult<unknown>>;
  cancelTurn(sessionId: string): Promise<DomainResult<void>>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | number | boolean,
  ): Promise<DomainResult<SessionRuntimeSnapshot>>;
  setSessionMode?(sessionId: string, modeId: string): Promise<DomainResult<SessionRuntimeSnapshot>>;
  setApprovalMode(sessionId: string, mode: ApprovalMode): SessionRuntimeSnapshot | null;
  setDisplayPreferences(
    sessionId: string,
    prefs: { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
  ): SessionRuntimeSnapshot | null;
  setManualTitle(sessionId: string, title: string | null): SessionRuntimeSnapshot | null;
  ensureInitialAutoTitle(sessionId: string, promptText: string): void;
  refreshQuota(sessionId: string): Promise<QuotaInfoDto | null>;
  authenticate(sessionId: string, methodId: string): Promise<DomainResult<void>>;
  logout?(sessionId: string): Promise<DomainResult<void>>;
  invalidateRuntimeAuth?(runtimeId: string, options?: { reason?: string }): Promise<string[]>;
  reconnectSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>>;
  archiveSession(sessionId: string): Promise<void>;
  startHealthLoop(): void;
  disposeAll(): Promise<void>;
}

export interface TurnChannelDeliveryPort {
  onStart?(snapshot: TurnSnapshot): void;
  onUpdate?(snapshot: TurnSnapshot): void;
  onTick?(snapshot: TurnSnapshot): void;
  onFinish?(params: {
    snapshot: TurnSnapshot;
    savedTurn: TurnRecord | null;
    outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean };
  }): Promise<void>;
  onDispose?(): void;
}

export interface CreateTurnDeliveryParams {
  view: SessionRuntimeSnapshot;
  target: ChannelTarget;
  replyToMessageId?: string | number;
  userPrompt: string;
  onCancelRequested: () => Promise<void>;
}

export interface PermissionPromptPresenterHandle {
  onResolved?(statusText: string): Promise<void> | void;
}

export interface ChannelPresenterPort {
  readonly channelId: ChannelId;
  readonly capabilities: ChannelCapabilities;
  createThread?(
    target: ChannelTarget,
    title: string,
  ): Promise<
    { ok: true; threadId: ExternalThreadId; legacyThreadId?: number } | { ok: false; error: string }
  >;
  reopenThread?(target: ChannelTarget): Promise<void>;
  closeThread?(target: ChannelTarget): Promise<void>;
  buildThreadJumpLink?(target: ChannelTarget): { label: string; url: string } | undefined;
  getThreadCreatedHint?(): string | undefined;
  sendNotice(params: {
    target: ChannelTarget;
    markdown: string;
    fallbackPlain: string;
    jumpUrl?: { label: string; url: string };
  }): Promise<void>;
  sendAndPinControlPanel?(sessionId: string): Promise<void>;
  syncThreadTitle?(sessionId: string): Promise<void>;
  refreshControlPanel?(sessionId: string): Promise<void>;
  createTurnDelivery(params: CreateTurnDeliveryParams): TurnChannelDeliveryPort;
  presentPermissionPrompt?(
    session: SessionRecord,
    prompt: PermissionPromptPayload,
  ): Promise<PermissionPromptPresenterHandle | void>;
  sendSessionAlert(session: SessionRecord, alert: ChannelAlert): Promise<void>;
  sendDirectMessage(params: {
    target: ChannelTarget;
    title?: string;
    message: string;
  }): Promise<void>;
  sendDocument?(params: {
    target: ChannelTarget;
    fileName: string;
    mimeType: string;
    data: Buffer;
    caption?: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface ChannelRegistryPort {
  register(presenter: ChannelPresenterPort): void;
  get(channelId: ChannelId): ChannelPresenterPort | undefined;
  list(): ChannelPresenterPort[];
  getDefault(): ChannelPresenterPort | undefined;
}

export type WebAuthResult =
  | {
      ok: true;
      user: AuthenticatedUser;
      isDevBypass?: boolean;
      expiresAtSec?: number;
      renewal?: WebAuthRenewal;
    }
  | { ok: false; status: 401 | 403; error: string };

export interface WebAuthProviderPort {
  readonly name: string;
  authenticate(req: Request): WebAuthResult | null;
}

export interface WebAuthServicePort {
  authenticateRequest(req: Request): WebAuthResult;
}

export interface ChannelHttpMount {
  basePath: string;
  fetch: (req: Request) => Response | Promise<Response>;
}

export interface ChannelPluginPort {
  readonly channelId: ChannelId;
  readonly presenter: ChannelPresenterPort;
  readonly webAuthProvider?: WebAuthProviderPort;
  readonly httpMount?: ChannelHttpMount;
  start?(): Promise<void>;
  stop?(): Promise<void>;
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

export type ResolvedAttachment = {
  id: string;
  absPath: string;
  relPath: string;
  fileName: string;
  mimeType: string;
  size: number;
} & ({ kind: "file"; data: Blob } | { kind: "image" | "audio"; data: Buffer });

export interface WorkspaceFsPort {
  transferUpload(root: string, session: string, input: UploadAction): Promise<UploadReceipt>;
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
  readFile(workspaceRoot: string, relPath: string, allowsOutput?: (path: string) => boolean): Promise<WorkspaceFileContentDto>;
  openPreview(root: string, path: string, allowsOutput: (path: string) => boolean): Promise<WorkspacePreview>;
  readFileRaw?(
    workspaceRoot: string,
    inputPath: string,
    maxBytes?: number,
    allowsOutput?: (path: string) => boolean,
  ): Promise<{
    absPath: string;
    relPath: string;
    fileName: string;
    mimeType: string;
    size: number;
    data: Buffer;
  }>;
  getGitDiff(workspaceRoot: string): Promise<WorkspaceGitDiffDto>;
  saveSessionAttachment(
    workspaceRoot: string,
    input: { fileName: string; mimeType: string; data: Buffer; prefix?: "att" | "out" },
  ): Promise<StoredAttachmentFile>;
  resolveSessionAttachment(workspaceRoot: string, attachmentId: string): Promise<ResolvedAttachment | null>;
}

export interface SpeechToTextPort {
  readonly isConfigured: boolean;
  readonly alwaysTranscribe?: boolean;
  transcribe(input: {
    data: Buffer;
    mimeType: string;
    fileName: string;
    absPath?: string;
    contextHint?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
}

export interface PermissionBridgePort {
  listPendingForSession(sessionId: string): PendingPermissionDto[];
  listAllPending(): PendingPermissionDto[];
  resolvePermission(
    token: string,
    choice: PermissionResponsePayloadDto,
  ): { ok: true; statusText: string } | { ok: false; error: string };
  resolvePermissionByIndex?(
    token: string,
    indexOrCancel: number | "cancel",
  ): { ok: true; statusText: string } | { ok: false; error: string };
}

/**
 * Extension seam for resolving per-session platform MCP servers, health monitors,
 * and future host-side MCP orchestration (e.g., sandboxed codemode proxies).
 */
export type { SessionMcpAttachment, SessionMcpContext };

export interface ClientPresencePort {
  /**
   * Returns true when the given principal currently has a foreground WebApp / Mini App
   * WebSocket session open, so chat channels (e.g. Telegram) can silence duplicate system notifications.
   */
  isPrincipalActiveInWebApp(principalId: PrincipalId): boolean;
}

export interface RuntimeAuthStartContext {
  sessionId: string;
  runtimeId: string;
  runtimeName: string;
  workspaceRoot: string;
  command?: string;
  extraEnv?: Record<string, string>;
  acpAuthMethods?: DomainAuthMethod[];
  preferredMethodId?: string;
  logoutFirst?: boolean;
  runAcpAuthenticate?: (methodId: string) => Promise<DomainResult<void>>;
  runAcpLogout?: () => Promise<DomainResult<void>>;
  onUpdate: (flow: RuntimeAuthFlowDto) => void;
  onSucceeded?: () => Promise<void> | void;
}

export interface RuntimeAuthStatusContext {
  runtimeId: string;
  command?: string;
  workspaceRoot: string;
  extraEnv?: Record<string, string>;
}

export interface RuntimeAuthLogoutContext {
  runtimeId: string;
  command?: string;
  workspaceRoot: string;
  extraEnv?: Record<string, string>;
  runAcpLogout?: () => Promise<DomainResult<void>>;
}

export interface RuntimeAuthPort {
  getActiveFlow(sessionId: string): RuntimeAuthFlowDto | null;
  checkStatus?(ctx: RuntimeAuthStatusContext): Promise<RuntimeAuthStatusDto | null>;
  logoutCli?(
    ctx: RuntimeAuthLogoutContext,
  ): Promise<{ ok: true; detail?: string } | { ok: false; error: string }>;
  startFlow(ctx: RuntimeAuthStartContext): Promise<RuntimeAuthFlowDto>;
  submitCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }>;
  cancelFlow(sessionId: string): Promise<boolean>;
  disposeAll(): void;
}

export interface McpProviderPort {
  readonly id: string;
  resolveForSession(
    ctx: SessionMcpContext,
    signal?: AbortSignal,
  ): Promise<SessionMcpAttachment | null> | SessionMcpAttachment | null;
  disposeAll?(): Promise<void> | void;
}

export interface WebRtcCandidateSnapshot {
  candidates: string[];
  complete: boolean;
}

export interface WebRtcOfferResult {
  gatherId?: string;
  complete?: boolean;
  pcId: string;
  sdp: string;
  type: string;
}

export interface WebRtcRelayPort {
  isReady(): boolean;
  issueTurnCredentials?(): TurnCredentials | undefined;
  getClientIceServers(): Array<{ urls: string[] }>;
  createAnswer(params: {
    trickle?: boolean;
    pcId?: string;
    principalId: PrincipalId;
    sdp: string;
    type: string;
    instance?: string;
  }): Promise<WebRtcOfferResult>;
  readCandidates(params: {
    principalId: PrincipalId;
    pcId: string;
    gatherId: string;
  }): Promise<WebRtcCandidateSnapshot>;
  addCandidate(params: {
    gatherId?: string;
    principalId: PrincipalId;
    pcId: string;
    candidate: Record<string, unknown>;
  }): Promise<{ ok: boolean }>;
  start?(upstreamPort: number, instanceId: string): Promise<void>;
  dispose?(): Promise<void>;
}
