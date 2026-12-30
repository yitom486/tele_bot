import { LocalTelemetry } from "../adapters/otel-telemetry.adapter";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Socket, SocketListener } from "bun";
import type { Database } from "bun:sqlite";
import { SessionManager, type AcpClientFactory, type QuotaProbe, type PermissionPromptRequest } from "../acp/session-manager";
import { CodemodeMcpProvider } from "../adapters/codemode-mcp.adapter";
import { OperationsMcpProvider } from "../adapters/operations-mcp.adapter";
import { diagnoseOperations } from "../application/operations";
import { OperationsStore } from "../storage/operations";
import { FileDeliveryMcpProvider } from "../adapters/file-delivery-mcp.adapter";
import { createSqliteRepository } from "../adapters/sqlite-repository.adapter";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  DomainResult,
  PermissionDecisionOutcome,
  PromptAudioInput,
  PromptImageInput,
  SessionRuntimeSnapshot,
} from "../domain/models";
import type {
  McpProviderPort,
  RecoverableTurnChannelMeta,
  RecoverableWorkerTurn,
} from "../ports/outbound";
import type { ReviewTargetDto, TurnAttachmentDto } from "../shared/contracts";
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
  type WorkerRpcRequest,
  type WorkerStartTurnParams,
  type WorkerTurnEventFrame,
  type WorkerWireMessage,
} from "./protocol";

interface ClientSocketState {
  id: string;
  decoder: NdjsonDecoder;
  writeQueue: SocketWriteQueue;
  subscribedTurns: Set<string>;
}

interface WorkerTurnJournal {
  turnId: string;
  sessionId: string;
  userPrompt: string;
  attachments?: TurnAttachmentDto[];
  startedAt: number;
  channelMeta?: RecoverableTurnChannelMeta;
  status: "running" | "finished";
  seq: number;
  events: WorkerTurnEventFrame[];
  finishSeq?: number;
  finishResult?: DomainResult<unknown>;
  finishedAt?: number;
  acked: boolean;
}

interface PendingPermissionEntry {
  dto: WorkerPendingPermissionDto;
  resolve: (outcome: PermissionDecisionOutcome) => void;
  cleanup: () => void;
}

interface PendingFileDeliveryEntry {
  resolve: (result: WorkerFileDeliveryResult) => void;
  cleanup: () => void;
}

const FINISHED_TURN_TTL_MS = 30 * 60_000;
const FILE_DELIVERY_TIMEOUT_MS = 30_000;
const MAX_BUFFERED_EVENTS_PER_TURN = 20_000;

export interface AcpWorkerServerOptions {
  config: AppConfig;
  socketPath?: string;
  dbPath?: string;
  acpClientFactory?: AcpClientFactory;
  quotaProbe?: QuotaProbe;
  mcpProviders?: McpProviderPort[];
}

/**
 * Standalone durable ACP host daemon listening on a local Unix Domain Socket.
 *
 * Key durability invariants:
 * - Dropping or restarting the gateway socket NEVER cancels running ACP turns or aborts pending permissions.
 * - Every turn event gets a monotonic `seq` buffered until the gateway explicitly ACKs final SQLite persistence.
 * - Gateways reconnecting mid-turn call `hello` + `subscribeTurn(turnId, afterSeq)` to replay missed events
 *   and seamlessly resume live streaming without interrupting child ACP processes.
 */
export class AcpWorkerServer {
  private readonly telemetry: LocalTelemetry;
  readonly socketPath: string;
  readonly startedAt = Date.now();
  readonly db: Database;
  readonly sessionManager: SessionManager;

  private readonly mcpProviders: McpProviderPort[];
  private listener: SocketListener<ClientSocketState> | null = null;
  private readonly clients = new Set<Socket<ClientSocketState>>();
  private readonly turns = new Map<string, WorkerTurnJournal>();
  private readonly activeTurnBySession = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly pendingFileDeliveries = new Map<string, PendingFileDeliveryEntry>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly options: AcpWorkerServerOptions) {
    const { config } = options;
    this.socketPath =
      options.socketPath ??
      config.runtimeHost.socketPath ??
      join(config.session.dataDir, "acp-worker.sock");

    const dbPath = options.dbPath ?? join(config.session.dataDir, "tele_bot.sqlite");
    const { db, repository } = createSqliteRepository(dbPath);
    this.db = db;
    this.telemetry = new LocalTelemetry(db, undefined, Boolean(config.operations?.principals.length));

    this.mcpProviders = [
      new CodemodeMcpProvider(config, { traceMcp: this.telemetry.traceMcp }),
      new FileDeliveryMcpProvider({
        config,
        supportsSession: (session) => session.channel === "telegram",
        deliverFile: (req) => this.handleFileDeliveryRequest(req),
      }),
      ...(options.mcpProviders ?? []),
      new OperationsMcpProvider(config, repository, (minutes) => {
        if (!config.operations) throw new Error("Operations disabled");
        return diagnoseOperations(config.operations, new OperationsStore(db), minutes);
      }),
    ];

    this.sessionManager = new SessionManager(
      config,
      repository,
      {
        onPermissionPrompt: (req) => this.handlePermissionPrompt(req),
        onAsyncAlert: (alert) => {
          this.broadcast({
            type: "evt",
            event: "async_alert",
            payload: alert,
          });
        },
        onConfigOrMetaChanged: (sessionId) => {
          const snapshot = this.sessionManager.getRuntimeView(sessionId);
          this.broadcast({
            type: "evt",
            event: "config_or_meta_changed",
            payload: { sessionId, snapshot },
          });
        },
      },
      options.acpClientFactory,
      this.mcpProviders,
      options.quotaProbe,
      this.telemetry.traceMcp,
    );
  }

  async start(): Promise<void> {
    if (this.listener) return;
    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // ignore stale socket unlink race
      }
    }

    this.sessionManager.startHealthLoop();

    this.listener = Bun.listen<ClientSocketState>({
      unix: this.socketPath,
      socket: {
        open: (socket) => {
          socket.data = {
            id: crypto.randomUUID(),
            decoder: new NdjsonDecoder(),
            writeQueue: new SocketWriteQueue(),
            subscribedTurns: new Set(),
          };
          this.clients.add(socket);
        },
        data: (socket, data) => {
          const messages = socket.data.decoder.push(data);
          for (const msg of messages) {
            if (msg.type === "req") {
              void this.handleRequest(socket, msg);
            }
          }
        },
        drain: (socket) => {
          try {
            socket.data?.writeQueue.drain(socket);
          } catch {
            // socket closing
          }
        },
        close: (socket) => {
          socket.data?.writeQueue.clear();
          this.clients.delete(socket);
        },
        error: (socket, err) => {
          console.warn("[acp-worker] client socket error:", err.message);
          socket.data?.writeQueue.clear();
          this.clients.delete(socket);
        },
      },
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // ignore chmod errors on platforms without POSIX permissions
    }

    this.pruneTimer = setInterval(() => this.pruneExpiredTurns(), 60_000);
    this.pruneTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    // Resolve any hanging permission prompts as cancelled so SessionManager can shut down cleanly
    for (const [reqId, entry] of this.pendingPermissions) {
      this.pendingPermissions.delete(reqId);
      entry.cleanup();
      entry.resolve({ outcome: "cancelled" });
    }
    for (const [reqId, entry] of this.pendingFileDeliveries) {
      this.pendingFileDeliveries.delete(reqId);
      entry.cleanup();
      entry.resolve({ ok: false, error: "ACP worker shutting down" });
    }

    for (const socket of this.clients) {
      try {
        socket.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.listener) {
      this.listener.stop(true);
      this.listener = null;
    }

    await this.sessionManager.disposeAll();
    await Promise.allSettled(this.mcpProviders.map((p) => p.disposeAll?.()));
    await this.telemetry.shutdown();
    this.db.close();

    if (existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
  }

  getActiveTurnCount(): number {
    let count = 0;
    for (const turn of this.turns.values()) {
      if (turn.status === "running") count += 1;
    }
    return count;
  }

  private send(socket: Socket<ClientSocketState>, msg: WorkerWireMessage): void {
    try {
      socket.data.writeQueue.enqueue(socket, encodeWireMessage(msg));
    } catch {
      // socket already closing; watcher disconnect never affects running turns
    }
  }

  private broadcast(evt: WorkerPushEvent): void {
    if (this.clients.size === 0) return;
    const wire = Buffer.from(encodeWireMessage(evt), "utf8");
    for (const socket of this.clients) {
      try {
        socket.data.writeQueue.enqueue(socket, wire);
      } catch {
        // ignore
      }
    }
  }

  private broadcastToTurnSubscribers(turnId: string, evt: WorkerPushEvent): void {
    if (this.clients.size === 0) return;
    const wire = Buffer.from(encodeWireMessage(evt), "utf8");
    for (const socket of this.clients) {
      if (!socket.data?.subscribedTurns.has(turnId)) continue;
      try {
        socket.data.writeQueue.enqueue(socket, wire);
      } catch {
        // ignore
      }
    }
  }

  private emitSnapshotUpdate(sessionId: string, snapshot: SessionRuntimeSnapshot | null): void {
    if (!snapshot) return;
    this.broadcast({
      type: "evt",
      event: "snapshot_updated",
      payload: { sessionId, snapshot },
    });
  }

  private handlePermissionPrompt(req: PermissionPromptRequest): Promise<PermissionDecisionOutcome> {
    const requestId = crypto.randomUUID();
    const dto: WorkerPendingPermissionDto = {
      requestId,
      sessionId: req.sessionId,
      toolCall: req.toolCall,
      params: req.params,
      requestKind: req.requestKind,
      nonAutoApprovable: req.nonAutoApprovable,
      securityWarning: req.securityWarning,
    };

    return new Promise<PermissionDecisionOutcome>((resolve) => {
      const onAbort = () => {
        if (!this.pendingPermissions.has(requestId)) return;
        this.pendingPermissions.delete(requestId);
        this.broadcast({
          type: "evt",
          event: "permission_cancelled",
          payload: { requestId, sessionId: req.sessionId },
        });
        resolve({ outcome: "cancelled" });
      };

      if (req.signal.aborted) {
        resolve({ outcome: "cancelled" });
        return;
      }

      req.signal.addEventListener("abort", onAbort, { once: true });
      this.pendingPermissions.set(requestId, {
        dto,
        resolve,
        cleanup: () => req.signal.removeEventListener("abort", onAbort),
      });

      this.broadcast({
        type: "evt",
        event: "permission_prompt",
        payload: dto,
      });
    });
  }

  private handleFileDeliveryRequest(req: {
    sessionId: string;
    relPath: string;
    fileName: string;
    mimeType: string;
    size: number;
    caption?: string;
    signal?: AbortSignal;
  }): Promise<WorkerFileDeliveryResult> {
    if (this.clients.size === 0) {
      return Promise.resolve({ ok: false, error: "网关未连接，暂时无法发送文件至聊天" });
    }
    if (req.signal?.aborted) {
      return Promise.resolve({ ok: false, error: "文件发送请求已取消" });
    }

    const requestId = crypto.randomUUID();
    const dto: WorkerFileDeliveryRequestDto = {
      requestId,
      sessionId: req.sessionId,
      relPath: req.relPath,
      fileName: req.fileName,
      mimeType: req.mimeType,
      size: req.size,
      ...(req.caption ? { caption: req.caption } : {}),
    };

    return new Promise<WorkerFileDeliveryResult>((resolve) => {
      const finish = (outcome: WorkerFileDeliveryResult) => {
        const entry = this.pendingFileDeliveries.get(requestId);
        if (!entry) return;
        this.pendingFileDeliveries.delete(requestId);
        entry.cleanup();
        resolve(outcome);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: "等待网关发送文件超时" });
      }, FILE_DELIVERY_TIMEOUT_MS);
      timer.unref?.();

      const onAbort = () => {
        finish({ ok: false, error: "文件发送请求已取消" });
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingFileDeliveries.set(requestId, {
        resolve,
        cleanup: () => {
          clearTimeout(timer);
          req.signal?.removeEventListener("abort", onAbort);
        },
      });

      this.broadcast({
        type: "evt",
        event: "file_delivery_requested",
        payload: dto,
      });
    });
  }

  private toRecoverableTurn(turn: WorkerTurnJournal): RecoverableWorkerTurn {
    return {
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      userPrompt: turn.userPrompt,
      attachments: turn.attachments,
      startedAt: turn.startedAt,
      status: turn.status,
      lastSeq: turn.seq,
      channelMeta: turn.channelMeta,
    };
  }

  private listAllSnapshots(): SessionRuntimeSnapshot[] {
    const snapshots: SessionRuntimeSnapshot[] = [];
    const seen = new Set<string>();
    for (const snap of this.sessionManager.listManagedSnapshots()) {
      seen.add(snap.record.id);
      snapshots.push(snap);
    }
    for (const turn of this.turns.values()) {
      if (seen.has(turn.sessionId)) continue;
      seen.add(turn.sessionId);
      const view = this.sessionManager.getRuntimeView(turn.sessionId);
      if (view) snapshots.push(view);
    }
    return snapshots;
  }

  private buildHelloResponse(): WorkerHelloResponse {
    const activeTurns: RecoverableWorkerTurn[] = [];
    for (const turn of this.turns.values()) {
      if (!turn.acked) {
        activeTurns.push(this.toRecoverableTurn(turn));
      }
    }
    const pendingPermissions = [...this.pendingPermissions.values()].map((e) => e.dto);
    return {
      protocolVersion: WORKER_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      snapshots: this.listAllSnapshots(),
      activeTurns,
      pendingPermissions,
    };
  }

  private appendTurnEvent(turn: WorkerTurnJournal, frame: Omit<WorkerTurnEventFrame, "seq">): void {
    turn.seq += 1;
    const numbered = { ...frame, seq: turn.seq } as WorkerTurnEventFrame;

    // Coalesce consecutive tiny deltas if buffer approaches memory cap
    const prev = turn.events[turn.events.length - 1];
    if (
      turn.events.length >= MAX_BUFFERED_EVENTS_PER_TURN &&
      prev &&
      prev.kind === "agent_event" &&
      numbered.kind === "agent_event" &&
      prev.data.type === numbered.data.type &&
      (prev.data.type === "message_delta" || prev.data.type === "thought_delta")
    ) {
      prev.data = {
        ...prev.data,
        text: prev.data.text + (numbered.data as { text: string }).text,
      } as typeof prev.data;
      prev.seq = numbered.seq;
    } else {
      turn.events.push(numbered);
    }

    this.broadcastToTurnSubscribers(turn.turnId, {
      type: "evt",
      event: "turn_event",
      payload: {
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        frame: numbered,
      },
    });
  }

  private async startDetachedTurn(
    socket: Socket<ClientSocketState>,
    params: WorkerStartTurnParams,
  ): Promise<DomainResult<void>> {
    const existingId = this.activeTurnBySession.get(params.sessionId);
    if (existingId) {
      const existing = this.turns.get(existingId);
      if (existing && existing.status === "running") {
        if (existing.turnId === params.turnId) {
          socket.data.subscribedTurns.add(params.turnId);
          return { ok: true, value: undefined };
        }
        return {
          ok: false,
          error: { code: "BUSY", message: "Session already has an active turn in worker" },
        };
      }
    }

    const journal: WorkerTurnJournal = {
      turnId: params.turnId,
      sessionId: params.sessionId,
      userPrompt: params.userPrompt,
      attachments: params.attachments,
      startedAt: params.startedAt,
      channelMeta: params.channelMeta,
      status: "running",
      seq: 0,
      events: [],
      acked: false,
    };
    this.turns.set(params.turnId, journal);
    this.activeTurnBySession.set(params.sessionId, params.turnId);
    socket.data.subscribedTurns.add(params.turnId);

    // Run ACP prompt completely detached from the gateway socket lifecycle.
    const promptOpts =
      params.images?.length || params.audios?.length || params.audioFallbackText
        ? {
            ...(params.images?.length ? { images: params.images } : {}),
            ...(params.audios?.length ? { audios: params.audios } : {}),
            ...(params.audioFallbackText ? { audioFallbackText: params.audioFallbackText } : {}),
          }
        : undefined;
    const trace = this.telemetry.worker(params.sessionId, params.traceparent);
    trace?.startAgent();
    void this.sessionManager
      .sendPrompt(
        params.sessionId,
        params.prompt,
        promptOpts,
        {
          onEvent: (event) => {
            trace?.observe(event);
            this.appendTurnEvent(journal, { kind: "agent_event", data: event });
          },
          onAutoApproved: (info) => {
            this.appendTurnEvent(journal, { kind: "auto_approved", data: info });
          },
        },
      )
      .then((result) => {
        trace?.finish(result.ok ? "ok" : result.error.code === "CANCELLED" ? "stopped" : "error");
        journal.status = "finished";
        journal.finishedAt = Date.now();
        journal.seq += 1;
        journal.finishSeq = journal.seq;
        journal.finishResult = result;
        if (this.activeTurnBySession.get(params.sessionId) === params.turnId) {
          this.activeTurnBySession.delete(params.sessionId);
        }
        this.emitSnapshotUpdate(
          params.sessionId,
          this.sessionManager.getRuntimeView(params.sessionId),
        );
        this.broadcastToTurnSubscribers(params.turnId, {
          type: "evt",
          event: "turn_finished",
          payload: {
            turnId: params.turnId,
            sessionId: params.sessionId,
            seq: journal.finishSeq,
            result,
          },
        });
      })
      .catch((err) => {
        trace?.finish("error");
        const result: DomainResult<unknown> = {
          ok: false,
          error: {
            code: "WORKER_TURN_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        };
        journal.status = "finished";
        journal.finishedAt = Date.now();
        journal.seq += 1;
        journal.finishSeq = journal.seq;
        journal.finishResult = result;
        if (this.activeTurnBySession.get(params.sessionId) === params.turnId) {
          this.activeTurnBySession.delete(params.sessionId);
        }
        this.broadcastToTurnSubscribers(params.turnId, {
          type: "evt",
          event: "turn_finished",
          payload: {
            turnId: params.turnId,
            sessionId: params.sessionId,
            seq: journal.finishSeq,
            result,
          },
        });
      });

    return { ok: true, value: undefined };
  }

  private subscribeTurn(
    socket: Socket<ClientSocketState>,
    turnId: string,
    afterSeq: number,
  ): {
    found: boolean;
    turn?: RecoverableWorkerTurn;
    events: WorkerTurnEventFrame[];
    finished?: { seq: number; result: DomainResult<unknown> };
  } {
    const journal = this.turns.get(turnId);
    if (!journal) {
      return { found: false, events: [] };
    }
    socket.data.subscribedTurns.add(turnId);
    const events = journal.events.filter((e) => e.seq > afterSeq);
    const finished =
      journal.status === "finished" && journal.finishResult && journal.finishSeq !== undefined
        ? { seq: journal.finishSeq, result: journal.finishResult }
        : undefined;
    return {
      found: true,
      turn: this.toRecoverableTurn(journal),
      events,
      finished,
    };
  }

  private pruneExpiredTurns(): void {
    const now = Date.now();
    for (const [turnId, turn] of this.turns) {
      if (turn.acked) {
        this.turns.delete(turnId);
        continue;
      }
      if (
        turn.status === "finished" &&
        turn.finishedAt &&
        now - turn.finishedAt > FINISHED_TURN_TTL_MS
      ) {
        this.turns.delete(turnId);
      }
    }
  }

  private async handleRequest(
    socket: Socket<ClientSocketState>,
    req: WorkerRpcRequest,
  ): Promise<void> {
    const p = (req.params ?? {}) as Record<string, any>;
    try {
      let result: unknown;
      switch (req.method) {
        case "hello":
          result = this.buildHelloResponse();
          break;
        case "listRecoverableTurns": {
          const items: RecoverableWorkerTurn[] = [];
          for (const turn of this.turns.values()) {
            if (!turn.acked) items.push(this.toRecoverableTurn(turn));
          }
          result = items;
          break;
        }
        case "listLocalSessions":
          result = await this.sessionManager.listLocalSessions({
            runtimeId: typeof p.runtimeId === "string" ? p.runtimeId : undefined,
            cwd: typeof p.cwd === "string" ? p.cwd : undefined,
            cwds: Array.isArray(p.cwds) ? (p.cwds as string[]) : undefined,
            limitPerRuntime:
              typeof p.limitPerRuntime === "number" ? p.limitPerRuntime : undefined,
            forceRefresh: Boolean(p.forceRefresh),
          });
          break;
        case "getRuntimeView":
          result = this.sessionManager.getRuntimeView(String(p.sessionId));
          break;
        case "openOrRestoreSession": {
          const sid = String(p.sessionId);
          const res = await this.sessionManager.openOrRestoreSession(sid);
          this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          result = res;
          break;
        }
        case "startTurn":
          result = await this.startDetachedTurn(socket, p as WorkerStartTurnParams);
          break;
        case "subscribeTurn":
          result = this.subscribeTurn(socket, String(p.turnId), Number(p.afterSeq ?? 0));
          break;
        case "unsubscribeTurn":
          socket.data.subscribedTurns.delete(String(p.turnId));
          result = { ok: true };
          break;
        case "ackTurn": {
          const turnId = String(p.turnId);
          const journal = this.turns.get(turnId);
          if (journal) {
            journal.acked = true;
            if (journal.status === "finished") {
              this.turns.delete(turnId);
            }
          }
          socket.data.subscribedTurns.delete(turnId);
          result = { ok: true };
          break;
        }
        case "steerPrompt": {
          const steerOpts =
            p.images || p.audios || p.audioFallbackText
              ? {
                  ...(p.images ? { images: p.images as PromptImageInput[] } : {}),
                  ...(p.audios ? { audios: p.audios as PromptAudioInput[] } : {}),
                  ...(typeof p.audioFallbackText === "string" && p.audioFallbackText
                    ? { audioFallbackText: p.audioFallbackText }
                    : {}),
                }
              : undefined;
          result = await this.sessionManager.steerPrompt(
            String(p.sessionId),
            String(p.prompt ?? ""),
            steerOpts,
          );
          break;
        }
        case "cancelTurn":
          result = await this.sessionManager.cancelTurn(String(p.sessionId));
          break;
        case "compactSession": {
          const sid = String(p.sessionId);
          result = await this.sessionManager.compactSession(
            sid,
            p.options as { instructions?: string } | undefined,
          );
          this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          break;
        }
        case "rewindSession":
          result = await this.sessionManager.rewindSession(
            String(p.sessionId),
            p.options as { numTurns?: number; dryRun?: boolean } | undefined,
          );
          break;
        case "forkSession":
          result = await this.sessionManager.forkSession(
            String(p.sessionId),
            p.options as {
              cwd?: string;
              upToMessageId?: string;
              lastTurnId?: string;
              beforeTurnId?: string;
            } | undefined,
          );
          break;
        case "getThreadGoal":
          result = await this.sessionManager.getThreadGoal(String(p.sessionId));
          break;
        case "setThreadGoal":
          result = await this.sessionManager.setThreadGoal(
            String(p.sessionId),
            p.options as { objective: string; status?: string; tokenBudget?: number | null },
          );
          break;
        case "clearThreadGoal":
          result = await this.sessionManager.clearThreadGoal(String(p.sessionId));
          break;
        case "startCodeReview":
          result = await this.sessionManager.startCodeReview(
            String(p.sessionId),
            p.target as ReviewTargetDto,
          );
          break;
        case "setConfigOption": {
          const res = await this.sessionManager.setConfigOption(
            String(p.sessionId),
            String(p.configId),
            String(p.value),
          );
          if (res.ok) this.emitSnapshotUpdate(String(p.sessionId), res.value);
          result = res;
          break;
        }
        case "setSessionMode": {
          const res = await this.sessionManager.setSessionMode(
            String(p.sessionId),
            String(p.modeId),
          );
          if (res.ok) this.emitSnapshotUpdate(String(p.sessionId), res.value);
          result = res;
          break;
        }
        case "setApprovalMode": {
          const snap = this.sessionManager.setApprovalMode(
            String(p.sessionId),
            p.mode as ApprovalMode,
          );
          this.emitSnapshotUpdate(String(p.sessionId), snap);
          result = snap;
          break;
        }
        case "setDisplayPreferences": {
          const snap = this.sessionManager.setDisplayPreferences(
            String(p.sessionId),
            p.prefs as { showThinking?: boolean; showTools?: boolean; codeMode?: CodeModeSetting },
          );
          this.emitSnapshotUpdate(String(p.sessionId), snap);
          result = snap;
          break;
        }
        case "setManualTitle": {
          const snap = this.sessionManager.setManualTitle(
            String(p.sessionId),
            (p.title as string | null) ?? null,
          );
          this.emitSnapshotUpdate(String(p.sessionId), snap);
          result = snap;
          break;
        }
        case "ensureInitialAutoTitle":
          this.sessionManager.ensureInitialAutoTitle(String(p.sessionId), String(p.promptText ?? ""));
          result = { ok: true };
          break;
        case "projectConfig": {
          const sid = String(p.sessionId);
          const change = p.change;
          if (change !== undefined && (!change || typeof change !== "object" ||
            !("id" in change) || typeof change.id !== "string" ||
            !("enabled" in change) || typeof change.enabled !== "boolean")) {
            throw new Error("Invalid project MCP selection");
          }
          result = await this.sessionManager.projectConfig(sid, change
            ? { id: change.id, enabled: change.enabled } : undefined);
          if (change) this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          break;
        }
        case "refreshQuota": {
          const quota = await this.sessionManager.refreshQuota(String(p.sessionId));
          this.emitSnapshotUpdate(
            String(p.sessionId),
            this.sessionManager.getRuntimeView(String(p.sessionId)),
          );
          result = quota;
          break;
        }
        case "authenticate":
          result = await this.sessionManager.authenticate(String(p.sessionId), String(p.methodId));
          break;
        case "logout": {
          const sid = String(p.sessionId);
          result = await this.sessionManager.logout(sid);
          this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          break;
        }
        case "invalidateRuntimeAuth": {
          const affected = await this.sessionManager.invalidateRuntimeAuth(
            String(p.runtimeId),
            p.options as { reason?: string } | undefined,
          );
          for (const sid of affected) {
            this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          }
          result = affected;
          break;
        }
        case "reconnectSession": {
          const sid = String(p.sessionId);
          const res = await this.sessionManager.reconnectSession(sid);
          this.emitSnapshotUpdate(sid, this.sessionManager.getRuntimeView(sid));
          result = res;
          break;
        }
        case "archiveSession":
          await this.sessionManager.archiveSession(String(p.sessionId));
          result = { ok: true };
          break;
        case "respondPermission": {
          const reqId = String(p.requestId);
          const entry = this.pendingPermissions.get(reqId);
          if (entry) {
            this.pendingPermissions.delete(reqId);
            entry.cleanup();
            entry.resolve(p.outcome as PermissionDecisionOutcome);
            result = { ok: true, resolved: true };
          } else {
            result = { ok: true, resolved: false };
          }
          break;
        }
        case "respondFileDelivery": {
          const reqId = String(p.requestId);
          const entry = this.pendingFileDeliveries.get(reqId);
          if (entry) {
            this.pendingFileDeliveries.delete(reqId);
            entry.cleanup();
            entry.resolve(p.outcome as WorkerFileDeliveryResult);
            result = { ok: true, resolved: true };
          } else {
            result = { ok: true, resolved: false };
          }
          break;
        }
        default:
          this.send(socket, {
            type: "res",
            id: req.id,
            ok: false,
            error: `Unknown worker method: ${req.method}`,
          });
          return;
      }

      this.send(socket, {
        type: "res",
        id: req.id,
        ok: true,
        result,
      });
    } catch (err) {
      this.send(socket, {
        type: "res",
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
