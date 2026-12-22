import type { ProjectConfigResult, ProjectConfigChange } from "../shared/project-config";
import { join } from "node:path";
import type { Socket } from "bun";
import type { AcpAvailableCommand, AcpConfigOption } from "@yitom/acp-client";
import { extractSessionMeta, type RuntimeCapabilities } from "../acp/compatibility";
import { checkRuntimeAvailability, listAllRuntimeEntries, resolveRuntimeInfo } from "../acp/runtime-catalog";
import type { PermissionPromptRequest } from "../acp/session-manager";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  DomainResult,
  PermissionDecisionOutcome,
  PromptAudioInput,
  PromptImageInput,
  RuntimeBasicInfo,
  SessionRuntimeSnapshot,
  TurnEventSink,
} from "../domain/models";
import type {
  AgentRuntimePort,
  ListLocalSessionsPortResult,
  RecoverableWorkerTurn,
  SessionRepositoryPort,
  StartDetachedTurnParams,
  TurnSubscriptionHandlers,
} from "../ports/outbound";
import type {
  QuotaInfoDto,
  ReviewTargetDto,
  RuntimeEntryDto,
  ThreadGoalDto,
} from "../shared/contracts";
import {
  encodeWireMessage,
  NdjsonDecoder,
  SocketWriteQueue,
  WORKER_PROTOCOL_VERSION,
  type WorkerFileDeliveryRequestDto,
  type WorkerFileDeliveryResult,
  type WorkerHelloResponse,
  type WorkerPendingPermissionDto,
  type WorkerPushEvent,
  type WorkerRpcResponse,
  type WorkerTurnEventFrame,
} from "../worker/protocol";

export interface RemoteRuntimeListener {
  onPermissionPrompt?: (req: PermissionPromptRequest) => Promise<PermissionDecisionOutcome>;
  onFileDeliveryRequest?: (req: WorkerFileDeliveryRequestDto) => Promise<WorkerFileDeliveryResult>;
  onAsyncAlert?: (alert: {
    sessionId: string;
    kind: "disconnected" | "error" | "quota_warning" | "auth_required" | "session_restore_fallback";
    message: string;
  }) => void;
  onConfigOrMetaChanged?: (sessionId: string) => void | Promise<void>;
  onConnected?: (hello: WorkerHelloResponse) => void;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LocalTurnSubscription {
  turnId: string;
  lastSeq: number;
  finished: boolean;
  handlers: TurnSubscriptionHandlers;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Driven adapter connecting the gateway to an out-of-process `AcpWorkerServer` over a local
 * Unix Domain Socket.
 *
 * Disposing this adapter ONLY closes the client socket; running ACP child processes inside
 * the worker survive gateway restarts and can be seamlessly re-attached on startup.
 */
export class RemoteAcpRuntimeAdapter implements AgentRuntimePort {
  readonly isExternalWorker = true;
  readonly socketPath: string;

  private socket: Socket<unknown> | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly decoder = new NdjsonDecoder();
  private readonly writeQueue = new SocketWriteQueue();
  private readonly pendingRpc = new Map<string, PendingRpcCall>();
  private readonly snapshots = new Map<string, SessionRuntimeSnapshot>();
  private readonly turnSubs = new Map<string, LocalTurnSubscription>();
  private readonly permissionAborts = new Map<string, AbortController>();

  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: RemoteRuntimeListener = {},
    socketPathOverride?: string,
  ) {
    this.socketPath =
      socketPathOverride ??
      config.runtimeHost.socketPath ??
      join(config.session.dataDir, "acp-worker.sock");
  }

  connectionState(): "connected" | "connecting" | "disconnected" {
    if (this.disposed) return "disconnected";
    if (this.connectPromise) return "connecting";
    return this.socket ? "connected" : "disconnected";
  }

  async connect(): Promise<void> {
    if (this.disposed) return;
    if (this.connectPromise) return this.connectPromise;
    if (this.socket) return;

    this.connectPromise = (async () => {
      const sock = await Bun.connect({
        unix: this.socketPath,
        socket: {
          open: () => {
            this.decoder.reset();
            this.writeQueue.clear();
          },
          data: (socket, data) => {
            if (this.socket !== socket) return;
            const messages = this.decoder.push(data);
            for (const msg of messages) {
              if (msg.type === "res") {
                this.handleRpcResponse(msg);
              } else if (msg.type === "evt") {
                this.handlePushEvent(msg);
              }
            }
          },
          drain: (socket) => {
            if (this.socket !== socket) return;
            try {
              this.writeQueue.drain(socket);
            } catch {
              // handled by close/error
            }
          },
          close: (socket) => {
            if (this.socket === socket) this.handleSocketClosed("Worker socket closed");
          },
          error: (socket, err) => {
            if (this.socket === socket) this.handleSocketClosed(`Worker socket error: ${err.message}`);
          },
        },
      });

      if (this.disposed) {
        sock.end();
        return;
      }
      this.socket = sock;
      const hello = await this.call<WorkerHelloResponse>("hello");
      if (this.disposed || this.socket !== sock) return;
      if (hello.protocolVersion !== WORKER_PROTOCOL_VERSION || !Array.isArray(hello.activeTurns)) {
        throw new Error("Incompatible ACP worker handshake");
      }
      this.snapshots.clear();
      for (const snap of hello.snapshots) {
        this.snapshots.set(snap.record.id, snap);
      }

      // A worker restart or cancellation while offline can invalidate outstanding prompts.
      const pendingIds = new Set(hello.pendingPermissions.map((perm) => perm.requestId));
      for (const [id, controller] of this.permissionAborts) {
        if (!pendingIds.has(id)) {
          this.permissionAborts.delete(id);
          controller.abort();
        }
      }
      // Forward any pending permission prompts that survived gateway restart
      for (const perm of hello.pendingPermissions) {
        this.dispatchPermissionPrompt(perm);
      }

      // Re-subscribe any locally tracked active turns from their last processed seq
      for (const sub of this.turnSubs.values()) {
        if (!sub.finished) {
          void this.resubscribeLocalTurn(sub);
        }
      }

      this.listener.onConnected?.(hello);
    })();

    try {
      await this.connectPromise;
    } catch (err) {
      this.closeFailedConnection();
      throw err;
    } finally {
      this.connectPromise = null;
    }
  }

  private closeFailedConnection(): void {
    const failed = this.socket;
    this.handleSocketClosed("Worker handshake failed");
    failed?.end();
  }

  private handleSocketClosed(reason: string): void {
    const hadSocket = this.socket !== null;
    this.socket = null;
    this.decoder.reset();
    this.writeQueue.clear();

    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }

    if (hadSocket) {
      for (const sub of this.turnSubs.values()) {
        if (!sub.finished) {
          sub.handlers.onDisconnected?.();
        }
      }
    }

    if (!this.disposed) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delayMs = this.config.runtimeHost.reconnectIntervalMs ?? 1_000;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.socket) return;
      void this.connect().catch(() => {
        if (!this.disposed) this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async ensureConnected(): Promise<void> {
    if (this.disposed) {
      throw new Error("RemoteAcpRuntimeAdapter is disposed");
    }
    if (this.connectPromise || !this.socket) {
      await this.connect();
    }
  }

  private async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    if (method !== "hello") {
      await this.ensureConnected();
    }
    const sock = this.socket;
    if (!sock) {
      throw new Error(`Not connected to ACP worker socket (${this.socketPath})`);
    }

    const id = crypto.randomUUID();
    const limit = timeoutMs ?? this.config.runtimeHost.requestTimeoutMs ?? 120_000;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`ACP worker RPC timeout (${method} after ${limit}ms)`));
      }, limit);
      timer.unref?.();

      this.pendingRpc.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.writeQueue.enqueue(sock, encodeWireMessage({ type: "req", id, method, params }));
      } catch (err) {
        this.pendingRpc.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleRpcResponse(res: WorkerRpcResponse): void {
    const pending = this.pendingRpc.get(res.id);
    if (!pending) return;
    this.pendingRpc.delete(res.id);
    clearTimeout(pending.timer);
    if (res.ok) {
      pending.resolve(res.result);
    } else {
      pending.reject(new Error(res.error || "ACP worker RPC failed"));
    }
  }

  private handlePushEvent(msg: WorkerPushEvent): void {
    switch (msg.event) {
      case "snapshot_updated": {
        this.snapshots.set(msg.payload.sessionId, msg.payload.snapshot);
        break;
      }
      case "config_or_meta_changed": {
        if (msg.payload.snapshot) {
          this.snapshots.set(msg.payload.sessionId, msg.payload.snapshot);
        }
        void this.listener.onConfigOrMetaChanged?.(msg.payload.sessionId);
        break;
      }
      case "async_alert": {
        this.listener.onAsyncAlert?.(msg.payload);
        break;
      }
      case "permission_prompt": {
        this.dispatchPermissionPrompt(msg.payload);
        break;
      }
      case "permission_cancelled": {
        const ac = this.permissionAborts.get(msg.payload.requestId);
        if (ac) {
          this.permissionAborts.delete(msg.payload.requestId);
          ac.abort();
        }
        break;
      }
      case "file_delivery_requested": {
        this.dispatchFileDeliveryRequest(msg.payload);
        break;
      }
      case "turn_event": {
        const sub = this.turnSubs.get(msg.payload.turnId);
        if (!sub || sub.finished) break;
        this.deliverTurnFrame(sub, msg.payload.frame);
        break;
      }
      case "turn_finished": {
        const sub = this.turnSubs.get(msg.payload.turnId);
        if (!sub || sub.finished) break;
        sub.finished = true;
        sub.lastSeq = Math.max(sub.lastSeq, msg.payload.seq);
        this.turnSubs.delete(msg.payload.turnId);
        sub.handlers.onFinished(msg.payload.seq, msg.payload.result);
        break;
      }
    }
  }

  private deliverTurnFrame(sub: LocalTurnSubscription, frame: WorkerTurnEventFrame): void {
    if (frame.seq <= sub.lastSeq) return;
    sub.lastSeq = frame.seq;
    if (frame.kind === "agent_event") {
      sub.handlers.onEvent(frame.seq, frame.data);
    } else if (frame.kind === "auto_approved") {
      sub.handlers.onAutoApproved?.(frame.seq, frame.data);
    }
  }

  private async resubscribeLocalTurn(sub: LocalTurnSubscription): Promise<void> {
    try {
      const res = await this.call<{
        found: boolean;
        events: WorkerTurnEventFrame[];
        finished?: { seq: number; result: DomainResult<unknown> };
      }>("subscribeTurn", { turnId: sub.turnId, afterSeq: sub.lastSeq });

      if (!res.found) {
        if (!sub.finished) {
          sub.finished = true;
          this.turnSubs.delete(sub.turnId);
          sub.handlers.onFinished(sub.lastSeq + 1, {
            ok: false,
            error: { code: "WORKER_TURN_LOST", message: "ACP worker restarted during turn" },
          });
        }
        return;
      }

      for (const frame of res.events) {
        if (sub.finished) break;
        this.deliverTurnFrame(sub, frame);
      }
      if (res.finished && !sub.finished) {
        sub.finished = true;
        sub.lastSeq = Math.max(sub.lastSeq, res.finished.seq);
        this.turnSubs.delete(sub.turnId);
        sub.handlers.onFinished(res.finished.seq, res.finished.result);
      }
    } catch {
      // Will retry on next reconnect
    }
  }

  private dispatchFileDeliveryRequest(req: WorkerFileDeliveryRequestDto): void {
    void (async () => {
      let outcome: WorkerFileDeliveryResult;
      try {
        if (!this.listener.onFileDeliveryRequest) {
          outcome = { ok: false, error: "当前网关未启用文件投递处理器" };
        } else {
          outcome = await this.listener.onFileDeliveryRequest(req);
        }
      } catch (err) {
        outcome = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      try {
        await this.call("respondFileDelivery", { requestId: req.requestId, outcome }, 15_000);
      } catch {
        // Ignore if worker disconnected while delivering
      }
    })();
  }

  private dispatchPermissionPrompt(perm: WorkerPendingPermissionDto): void {
    if (this.permissionAborts.has(perm.requestId)) return;
    const ac = new AbortController();
    this.permissionAborts.set(perm.requestId, ac);

    if (!this.listener.onPermissionPrompt) {
      this.permissionAborts.delete(perm.requestId);
      void this.call("respondPermission", {
        requestId: perm.requestId,
        outcome: { outcome: "cancelled" },
      }).catch(() => undefined);
      return;
    }

    void this.listener
      .onPermissionPrompt({
        sessionId: perm.sessionId,
        toolCall: perm.toolCall,
        params: perm.params,
        signal: ac.signal,
        requestKind: perm.requestKind,
        nonAutoApprovable: perm.nonAutoApprovable,
        securityWarning: perm.securityWarning,
      })
      .then(async (outcome) => {
        this.permissionAborts.delete(perm.requestId);
        if (ac.signal.aborted) return;
        await this.call("respondPermission", { requestId: perm.requestId, outcome }).catch(
          () => undefined,
        );
      })
      .catch(async () => {
        this.permissionAborts.delete(perm.requestId);
        if (ac.signal.aborted) return;
        await this.call("respondPermission", {
          requestId: perm.requestId,
          outcome: { outcome: "cancelled" },
        }).catch(() => undefined);
      });
  }

  async listLocalSessions(options: {
    runtimeId?: string;
    cwd?: string;
    cwds?: string[];
    limitPerRuntime?: number;
    forceRefresh?: boolean;
  }): Promise<ListLocalSessionsPortResult> {
    return this.call<ListLocalSessionsPortResult>(
      "listLocalSessions",
      options as Record<string, unknown>,
      30_000,
    );
  }

  listRuntimeCatalog(): RuntimeEntryDto[] {
    return listAllRuntimeEntries(this.config).map((e) => {
      const av = checkRuntimeAvailability(e.info.id, this.config);
      return {
        id: e.info.id,
        name: e.info.name,
        description: e.info.description,
        enabled: e.enabled,
        isDefault: e.isDefault,
        commandFound: av?.commandFound ?? false,
        authReady: av?.authReady ?? false,
        command: e.info.command,
        ...(e.info.authHint ? { authHint: e.info.authHint } : {}),
        ...(av?.availability ? { availability: av.availability } : {}),
        ...(av?.launchKind ? { launchKind: av.launchKind } : {}),
        ...(av?.blocker ? { blocker: av.blocker } : {}),
        ...(e.info.supportTier ? { supportTier: e.info.supportTier } : {}),
        ...(e.info.verifiedVersions?.length
          ? { verifiedVersions: [...e.info.verifiedVersions] }
          : {}),
      };
    });
  }

  resolveRuntime(runtimeId: string): RuntimeBasicInfo | null {
    const info = resolveRuntimeInfo(runtimeId, this.config.runtimes.overrides[runtimeId]);
    if (!info) return null;
    return { id: info.id, name: info.name, description: info.description };
  }

  getRuntimeView(sessionId: string): SessionRuntimeSnapshot | null {
    const dbRecord = this.repo.getSessionById(sessionId);
    if (!dbRecord) return null;

    const cached = this.snapshots.get(sessionId);
    if (cached) {
      return {
        ...cached,
        record: dbRecord,
      };
    }

    const runtimeInfo = resolveRuntimeInfo(
      dbRecord.runtimeId,
      this.config.runtimes.overrides[dbRecord.runtimeId],
    );
    const configOptions = parseJsonSafe<AcpConfigOption[]>(dbRecord.configSnapshotJson, []);
    const availableCommands = parseJsonSafe<AcpAvailableCommand[]>(
      dbRecord.availableCommandsJson,
      [],
    );
    const capabilities = parseJsonSafe<RuntimeCapabilities | null>(
      dbRecord.capabilitiesJson,
      null,
    ) ?? {
      runtimeId: dbRecord.runtimeId,
      protocolVersion: 1,
      supportsResume: false,
      supportsLoad: false,
      supportsImages: false,
      supportsAudio: false,
      supportsEmbeddedContext: false,
      supportsCodeMode: false,
      supportsConfigOptions: configOptions.length > 0,
      supportsModelSwitch: false,
      supportsThinkingSwitch: false,
      supportsModeSwitch: false,
      supportsSlashCommands: availableCommands.length > 0,
      supportsQuota: false,
      authMethods: [],
    };

    return {
      record: dbRecord,
      runtimeName: runtimeInfo?.name ?? dbRecord.runtimeId,
      connectionStatus: "idle",
      isTurnRunning: false,
      capabilities,
      configOptions,
      meta: extractSessionMeta(configOptions),
      availableCommands,
      quota: null,
      contextUsage: null,
      lastActivityAt: dbRecord.updatedAt,
    };
  }

  private async openRemoteSession(
    method: "openOrRestoreSession" | "reconnectSession",
    sessionId: string,
  ): Promise<DomainResult<SessionRuntimeSnapshot>> {
    const before = this.snapshots.get(sessionId);
    const res = await this.call<DomainResult<SessionRuntimeSnapshot>>(method, { sessionId });
    if (res.ok) {
      // The worker pushes a fresh snapshot before replying. Its usage may be newer
      // than the original open result, even when both arrive in one socket read.
      const current = this.snapshots.get(sessionId);
      if (current && current !== before && current.record.acpSessionId === res.value.record.acpSessionId) {
        return { ok: true, value: current };
      }
      this.snapshots.set(sessionId, res.value);
    } else {
      const latest = await this.call<SessionRuntimeSnapshot | null>("getRuntimeView", {
        sessionId,
      }).catch(() => null);
      if (latest) this.snapshots.set(sessionId, latest);
    }
    return res;
  }

  async openOrRestoreSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>> {
    try {
      return await this.openRemoteSession("openOrRestoreSession", sessionId);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "WORKER_UNAVAILABLE",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async listRecoverableTurns(): Promise<RecoverableWorkerTurn[]> {
    return this.call<RecoverableWorkerTurn[]>("listRecoverableTurns");
  }

  async startDetachedTurn(params: StartDetachedTurnParams): Promise<DomainResult<void>> {
    try {
      return await this.call<DomainResult<void>>(
        "startTurn",
        params as unknown as Record<string, unknown>,
      );
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "WORKER_UNAVAILABLE",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async subscribeTurn(
    turnId: string,
    afterSeq: number,
    handlers: TurnSubscriptionHandlers,
  ): Promise<() => void> {
    const sub: LocalTurnSubscription = {
      turnId,
      lastSeq: afterSeq,
      finished: false,
      handlers,
    };
    this.turnSubs.set(turnId, sub);

    await this.resubscribeLocalTurn(sub);

    return () => {
      if (this.turnSubs.get(turnId) === sub) {
        this.turnSubs.delete(turnId);
      }
      if (this.socket && !this.disposed) {
        void this.call("unsubscribeTurn", { turnId }).catch(() => undefined);
      }
    };
  }

  async ackTurn(turnId: string): Promise<void> {
    this.turnSubs.delete(turnId);
    if (!this.socket || this.disposed) return;
    await this.call("ackTurn", { turnId }).catch(() => undefined);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
    sink?: TurnEventSink,
  ): Promise<DomainResult<unknown>> {
    const turnId = crypto.randomUUID();
    const started = await this.startDetachedTurn({
      sessionId,
      turnId,
      prompt,
      userPrompt: prompt,
      images: options?.images,
      audios: options?.audios,
      audioFallbackText: options?.audioFallbackText,
      startedAt: Date.now(),
    });
    if (!started.ok) return started;

    return new Promise<DomainResult<unknown>>((resolve) => {
      void this.subscribeTurn(turnId, 0, {
        onEvent: (_seq, ev) => sink?.onEvent(ev),
        onAutoApproved: (_seq, info) => sink?.onAutoApproved?.(info),
        onFinished: (_seq, result) => {
          void this.ackTurn(turnId);
          resolve(result);
        },
      }).catch((err) => {
        resolve({
          ok: false,
          error: {
            code: "WORKER_UNAVAILABLE",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      });
    });
  }

  async steerPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      images?: PromptImageInput[];
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    },
  ): Promise<DomainResult<unknown>> {
    return this.call<DomainResult<unknown>>("steerPrompt", {
      sessionId,
      prompt,
      ...(options?.images ? { images: options.images } : {}),
      ...(options?.audios ? { audios: options.audios } : {}),
      ...(options?.audioFallbackText ? { audioFallbackText: options.audioFallbackText } : {}),
    });
  }

  async compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<DomainResult<unknown>> {
    return this.call<DomainResult<unknown>>("compactSession", { sessionId, options });
  }

  async rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<DomainResult<unknown>> {
    return this.call<DomainResult<unknown>>("rewindSession", { sessionId, options });
  }

  async forkSession(
    sessionId: string,
    options?: {
      cwd?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
    },
  ): Promise<DomainResult<{ acpSessionId: string }>> {
    return this.call<DomainResult<{ acpSessionId: string }>>("forkSession", {
      sessionId,
      options,
    });
  }

  async getThreadGoal(sessionId: string): Promise<DomainResult<ThreadGoalDto | null>> {
    return this.call<DomainResult<ThreadGoalDto | null>>("getThreadGoal", { sessionId });
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<DomainResult<ThreadGoalDto | null>> {
    return this.call<DomainResult<ThreadGoalDto | null>>("setThreadGoal", { sessionId, options });
  }

  async clearThreadGoal(sessionId: string): Promise<DomainResult<{ cleared: boolean }>> {
    return this.call<DomainResult<{ cleared: boolean }>>("clearThreadGoal", { sessionId });
  }

  async startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<DomainResult<unknown>> {
    return this.call<DomainResult<unknown>>("startCodeReview", { sessionId, target });
  }

  async cancelTurn(sessionId: string): Promise<DomainResult<void>> {
    return this.call<DomainResult<void>>("cancelTurn", { sessionId });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | number | boolean,
  ): Promise<DomainResult<SessionRuntimeSnapshot>> {
    const res = await this.call<DomainResult<SessionRuntimeSnapshot>>("setConfigOption", {
      sessionId,
      configId,
      value: String(value),
    });
    if (res.ok) this.snapshots.set(sessionId, res.value);
    return res;
  }

  async setSessionMode(
    sessionId: string,
    modeId: string,
  ): Promise<DomainResult<SessionRuntimeSnapshot>> {
    const res = await this.call<DomainResult<SessionRuntimeSnapshot>>("setSessionMode", {
      sessionId,
      modeId,
    });
    if (res.ok) this.snapshots.set(sessionId, res.value);
    return res;
  }

  setApprovalMode(sessionId: string, mode: ApprovalMode): SessionRuntimeSnapshot | null {
    this.repo.updateSessionRecord(sessionId, { approvalMode: mode });
    if (this.socket) {
      void this.call<SessionRuntimeSnapshot | null>("setApprovalMode", { sessionId, mode })
        .then((snap) => {
          if (snap) this.snapshots.set(sessionId, snap);
        })
        .catch(() => undefined);
    }
    return this.getRuntimeView(sessionId);
  }

  setDisplayPreferences(
    sessionId: string,
    prefs: { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
  ): SessionRuntimeSnapshot | null {
    this.repo.updateSessionRecord(sessionId, prefs);
    if (this.socket) {
      void this.call<SessionRuntimeSnapshot | null>("setDisplayPreferences", { sessionId, prefs })
        .then((snap) => {
          if (snap) this.snapshots.set(sessionId, snap);
        })
        .catch(() => undefined);
    }
    return this.getRuntimeView(sessionId);
  }

  setManualTitle(sessionId: string, title: string | null): SessionRuntimeSnapshot | null {
    this.repo.setSessionCustomTitle(sessionId, title);
    if (this.socket) {
      void this.call<SessionRuntimeSnapshot | null>("setManualTitle", { sessionId, title })
        .then((snap) => {
          if (snap) this.snapshots.set(sessionId, snap);
        })
        .catch(() => undefined);
    }
    return this.getRuntimeView(sessionId);
  }

  ensureInitialAutoTitle(sessionId: string, promptText: string): void {
    if (this.socket) {
      void this.call("ensureInitialAutoTitle", { sessionId, promptText }).catch(() => undefined);
    }
  }

  projectConfig(sessionId: string, change?: ProjectConfigChange): Promise<ProjectConfigResult> {
    return this.call<ProjectConfigResult>("projectConfig", { sessionId, change });
  }

  async refreshQuota(sessionId: string): Promise<QuotaInfoDto | null> {
    return this.call<QuotaInfoDto | null>("refreshQuota", { sessionId });
  }

  async authenticate(sessionId: string, methodId: string): Promise<DomainResult<void>> {
    return this.call<DomainResult<void>>("authenticate", { sessionId, methodId });
  }

  async logout(sessionId: string): Promise<DomainResult<void>> {
    const res = await this.call<DomainResult<void>>("logout", { sessionId });
    if (res.ok) {
      const latest = await this.call<SessionRuntimeSnapshot | null>("getRuntimeView", {
        sessionId,
      }).catch(() => null);
      if (latest) this.snapshots.set(sessionId, latest);
    }
    return res;
  }

  async invalidateRuntimeAuth(runtimeId: string, options?: { reason?: string }): Promise<string[]> {
    try {
      const affected = await this.call<string[]>("invalidateRuntimeAuth", {
        runtimeId,
        options,
      });
      for (const sid of affected) {
        const latest = await this.call<SessionRuntimeSnapshot | null>("getRuntimeView", {
          sessionId: sid,
        }).catch(() => null);
        if (latest) this.snapshots.set(sid, latest);
        else this.snapshots.delete(sid);
      }
      return affected;
    } catch {
      for (const [sid, snap] of this.snapshots) {
        if (snap.record.runtimeId === runtimeId) {
          this.snapshots.delete(sid);
        }
      }
      return [];
    }
  }

  async reconnectSession(sessionId: string): Promise<DomainResult<SessionRuntimeSnapshot>> {
    return this.openRemoteSession("reconnectSession", sessionId);
  }

  async archiveSession(sessionId: string): Promise<void> {
    this.snapshots.delete(sessionId);
    if (this.socket) {
      await this.call("archiveSession", { sessionId }).catch(() => undefined);
    }
  }

  startHealthLoop(): void {
    // Health loop runs inside the worker process; gateway only maintains socket connectivity.
    if (!this.socket && !this.disposed) {
      void this.connect().catch(() => {
        if (!this.disposed) this.scheduleReconnect();
      });
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Abort local gateway permission UI trackers WITHOUT sending cancel to worker —
    // the worker keeps pending permissions alive until the restarted gateway re-attaches!
    for (const ac of this.permissionAborts.values()) {
      ac.abort();
    }
    this.permissionAborts.clear();
    this.turnSubs.clear();

    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error("Gateway shutting down"));
    }

    if (this.socket) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }
}
