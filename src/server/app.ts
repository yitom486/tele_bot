import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { z } from "zod";
import { diagnosisMinutes } from "../shared/operations";
import { timingSafeEqualText } from "../config/secret-compare";
import type { AppConfig } from "../config/schema";
import {
  InvalidAllowedRootsError,
  SessionAccessDeniedError,
  SessionNotFoundError,
  type PrincipalId,
} from "../domain/models";
import type {
  MediaExportUseCases,
  NotificationUseCases,
  OperationsUseCases,
  PermissionUseCases,
  SessionUseCases,
  SessionMetricsUseCases,
  TerminalUseCases,
  TurnUseCases,
  WorkspaceUseCases,
} from "../ports/inbound";
import type {
  AppEvent,
  ChannelHttpMount,
  EventBusPort,
  WebAuthServicePort,
  WebRtcRelayPort,
} from "../ports/outbound";
import type {
  LiveStreamDeltaDto,
  TerminalClientMessage,
  TerminalServerMessage,
  WebAppRealtimeEvent,
  WebRoutingDto,
} from "../shared/contracts";
import { authorizeWebAppRequest } from "../webapp/auth";
import { type AppHonoEnv, createWebAuthMiddleware } from "./middleware/auth";
import { createBootstrapRoutes } from "./routes/bootstrap";
import { createDownloadRoutes, createExportRoutes } from "./routes/downloads";
import { createSessionRoutes } from "./routes/sessions";
import { createStaticRoutes } from "./routes/static";
import { createTurnRoutes } from "./routes/turns";
import { createWebhookRoutes } from "./routes/webhook";
import { createWorkspaceRoutes } from "./routes/workspace";
import { createPreviewRoutes } from "./routes/preview";
import { HttpRequestError, parseJsonBody } from "./validation";

type WsClientData = (
  | {
      kind: "events";
      principalId: PrincipalId;
      visible: boolean;
      activeSessionId: string | null;
    }
  | {
      kind: "terminal";
      principalId: PrincipalId;
      sessionId: string;
      clientId: string;
      cols: number;
      rows: number;
    }
) & { expiresAtSec?: number; expiryTimer?: ReturnType<typeof setTimeout> };

export interface AppHttpServerDeps {
  config: AppConfig;
  sessionUseCases: SessionUseCases;
  sessionMetrics?: SessionMetricsUseCases;
  operations?: OperationsUseCases;
  turnUseCases: TurnUseCases;
  workspaceUseCases: WorkspaceUseCases;
  permissionUseCases?: PermissionUseCases;
  notificationUseCases?: NotificationUseCases;
  mediaExportUseCases?: MediaExportUseCases;
  terminalUseCases?: TerminalUseCases;
  eventBus: EventBusPort;
  webAuth?: WebAuthServicePort;
  webrtcRelay?: WebRtcRelayPort;
  channelHttpMounts?: ChannelHttpMount[];
  distDir?: string;
}

const RtcOfferBodySchema = z.object({
  trickle: z.boolean().optional(),
  pcId: z.string().min(1).max(128).optional(),
  sdp: z.string().min(1),
  type: z.string().min(1),
});

const RtcGatherBodySchema = z.object({
  pcId: z.string().min(1).max(128),
  gatherId: z.string().min(1).max(128),
});

const RtcCandidateBodySchema = RtcGatherBodySchema.partial({ gatherId: true }).extend({
  candidate: z.record(z.unknown()),
});

function resolveWebAuthService(deps: AppHttpServerDeps): WebAuthServicePort {
  return (
    deps.webAuth ?? {
      authenticateRequest: (req) => authorizeWebAppRequest(req, deps.config),
    }
  );
}

function areToolTracesEqual(
  a?: LiveStreamDeltaDto["tools"],
  b?: LiveStreamDeltaDto["tools"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.startedAt !== y.startedAt ||
      x.durationMs !== y.durationMs ||
      x.concurrencyAtStart !== y.concurrencyAtStart ||
      x.approvalOnly !== y.approvalOnly ||
      x.title !== y.title ||
      x.kind !== y.kind ||
      x.approvalNote !== y.approvalNote ||
      x.detail !== y.detail ||
      x.command !== y.command ||
      x.exitCode !== y.exitCode ||
      x.filePath !== y.filePath ||
      x.diffPreview !== y.diffPreview ||
      Boolean(x.opsCard) !== Boolean(y.opsCard) ||
      (x.opsCard && y.opsCard && JSON.stringify(x.opsCard) !== JSON.stringify(y.opsCard)) ||
      x.subagentMeta?.agentId !== y.subagentMeta?.agentId ||
      x.subagentMeta?.state !== y.subagentMeta?.state ||
      x.subagentMeta?.childActivity !== y.subagentMeta?.childActivity ||
      x.subagentMeta?.tokens !== y.subagentMeta?.tokens
    ) {
      return false;
    }
  }
  return true;
}

function arePlansEqual(
  a?: LiveStreamDeltaDto["plan"],
  b?: LiveStreamDeltaDto["plan"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].content !== b[i].content ||
      a[i].status !== b[i].status ||
      a[i].priority !== b[i].priority
    ) {
      return false;
    }
  }
  return true;
}

function mapAppEventToWs(event: AppEvent): WebAppRealtimeEvent {
  switch (event.type) {
    case "session.updated":
      return { type: "session_updated", sessionId: event.sessionId };
    case "session.quota_updated":
      return { type: "quota_updated", sessionId: event.sessionId };
    case "turn.delta":
      return { type: "turn_delta", payload: event.payload };
    case "turn.finished":
      return {
        type: "turn_finished",
        turnId: event.turnId,
        sessionId: event.sessionId,
        ...(event.turn ? { turn: event.turn } : {}),
      };
    case "queue.updated":
      return {
        type: "queue_updated",
        sessionId: event.sessionId,
        items: event.items,
      };
    case "permission.requested":
      return { type: "permission_requested", payload: event.payload };
    case "permission.resolved":
      return {
        type: "permission_resolved",
        token: event.token,
        sessionId: event.sessionId,
        statusText: event.statusText,
      };
    case "auth.flow_updated":
      return {
        type: "auth_flow_updated",
        payload: event.payload,
      };
  }
}

const RESERVED_CHANNEL_MOUNT_PREFIXES = ["/api", "/health", "/webhook", "/dl", "/ws"] as const;

export function assertSafeChannelMountPath(basePath: string): string {
  const cleanBase = basePath.trim().replace(/\/+$/, "");
  if (!cleanBase || !cleanBase.startsWith("/") || cleanBase === "/") {
    throw new Error(`Invalid channel httpMount basePath "${basePath}": must start with "/" and cannot be root`);
  }
  for (const prefix of RESERVED_CHANNEL_MOUNT_PREFIXES) {
    if (cleanBase === prefix || cleanBase.startsWith(`${prefix}/`)) {
      throw new Error(`Channel httpMount basePath "${basePath}" conflicts with reserved route prefix "${prefix}"`);
    }
  }
  return cleanBase;
}

export function createHttpApp(deps: AppHttpServerDeps, instanceId = randomUUID()): Hono<AppHonoEnv> {
  const distDir = deps.distDir ?? resolve(process.cwd(), "webapp", "dist");
  const app = new Hono<AppHonoEnv>();
  const webAuth = resolveWebAuthService(deps);
  const { directOrigins, publicUrl, webrtc } = deps.config.webapp;

  const resolveRouting = (): WebRoutingDto | undefined => {
    const webrtcReady = Boolean(webrtc.enabled && deps.webrtcRelay?.isReady());
    if (!directOrigins && !webrtcReady) return undefined;
    return {
      instance: instanceId,
      origins: directOrigins ?? {},
      ...(webrtcReady && deps.webrtcRelay
        ? {
            webrtc: {
              enabled: true,
              iceServers: deps.webrtcRelay.getClientIceServers(),
              ...(webrtc.turn ? { turnEnabled: true } : {}),
            },
          }
        : {}),
    };
  };

  app.use("*", compress());

  app.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
  });

  app.onError((err, c) => {
    if (err instanceof HttpRequestError) {
      return c.json({ ok: false, error: err.message }, err.status);
    }
    if (err instanceof SessionNotFoundError) {
      return c.json({ ok: false, error: err.message }, 404);
    }
    if (err instanceof SessionAccessDeniedError) {
      return c.json({ ok: false, error: err.message }, 403);
    }
    if (err instanceof InvalidAllowedRootsError) {
      return c.json({ ok: false, error: err.message }, 503);
    }
    const msg = err instanceof Error ? err.message : String(err);
    const isForbidden = /escapes workspace root/i.test(msg);
    const status = isForbidden ? 403 : 400;
    return c.json({ ok: false, error: msg }, status);
  });

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      service: "tele_bot_webapp",
      hasDist: existsSync(join(distDir, "index.html")),
      draining: deps.turnUseCases.isDraining(),
      activeTurns: deps.turnUseCases.getActiveTurnCount(),
    });
  });

  app.route(
    "/webhook",
    createWebhookRoutes({
      config: deps.config,
      notificationUseCases: deps.notificationUseCases,
    }),
  );

  const seenMounts = new Set<string>();
  for (const mount of deps.channelHttpMounts ?? []) {
    const cleanBase = assertSafeChannelMountPath(mount.basePath);
    if (seenMounts.has(cleanBase)) {
      throw new Error(`Duplicate channel httpMount basePath "${cleanBase}"`);
    }
    seenMounts.add(cleanBase);
    app.all(cleanBase, (c) => mount.fetch(c.req.raw));
    app.all(`${cleanBase}/*`, (c) => mount.fetch(c.req.raw));
  }

  if (directOrigins && publicUrl) {
    const entry = new URL(publicUrl).origin;
    app.use("/api/*", async (c, next) => {
      const origin = c.req.header("Origin");
      if (origin && origin !== entry) return c.body(null, 403);
      c.header("Vary", "Origin", { append: true });
      if (origin === entry) {
        c.header("Access-Control-Allow-Origin", entry);
        if (c.req.method === "OPTIONS") {
          c.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE");
          c.header("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data, X-Telegram-Session");
          c.header("Access-Control-Max-Age", "600");
          if (c.req.header("Access-Control-Request-Private-Network") === "true") {
            c.header("Access-Control-Allow-Private-Network", "true");
          }
          return c.body(null, 204);
        }
      }
      await next();
    });
  }
  if (directOrigins || webrtc.enabled) {
    // No credentials or session information needed to detect a misrouted reverse proxy.
    app.get("/api/route-probe", (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ instance: instanceId });
    });
  }
  // A peer key can only read one aggregate snapshot. It never authenticates a WebApp user.
  app.get("/api/operations/sample", (c) => {
    c.header("Cache-Control", "private, no-store");
    const key = deps.config.operations?.readKey;
    if (!key || !deps.operations) return c.json({ error: "Disabled" }, 404);
    if (!timingSafeEqualText(c.req.header("Authorization") ?? "", "Bearer " + key)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const sample = deps.operations.local();
    return sample ? c.json(sample) : c.json({ error: "Not ready" }, 503);
  });
  const canViewOperations = (principal: string, bypass: boolean) =>
    Boolean(!bypass && deps.operations && deps.config.operations?.principals.includes(principal));
  const preview = createPreviewRoutes(deps.workspaceUseCases, publicUrl?.startsWith("https:") ?? false);
  app.route("/api/preview", preview.playback);
  app.route("/api/video", preview.playback);
  app.use("/api/*", createWebAuthMiddleware(webAuth));
  app.route("/api", preview.authorized);
  app.get("/api/operations/diagnosis", (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!deps.operations || !canViewOperations(c.get("user").principalId, c.get("isDevBypass"))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const minutes = diagnosisMinutes(c.req.query("minutes"));
    if (minutes === null) return c.json({ error: "Expected minutes from 1 to 60" }, 400);
    return c.json(deps.operations.diagnose(minutes));
  });
  app.get("/api/operations", async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!deps.operations || !canViewOperations(c.get("user").principalId, c.get("isDevBypass"))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    return c.json(await deps.operations.report());
  });
  app.route("/api", createBootstrapRoutes(deps.sessionUseCases, deps.permissionUseCases, resolveRouting, canViewOperations));
  app.post("/api/auth/renew", (c) => {
    c.header("Cache-Control", "private, no-store");
    const renewal = c.get("renewal");
    if (!renewal) return c.json({ ok: false, error: "请从 Telegram 机器人菜单打开工作台。" }, 403);
    return c.json(renewal);
  });
  // After authentication, log only fixed stages and numeric outcomes. Avoid
  // logging fast candidate polls, raw request paths, bodies or exception text.
  app.use("/api/rtc/*", async (c, next) => {
    const stage = c.req.path.slice("/api/rtc/".length);
    if (c.req.method !== "POST" || !["offer", "candidate", "candidates", "turn"].includes(stage)) return next();
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    if (stage === "offer" || ms >= 1000 || !c.res.ok) {
      console.info("[rtc.signal]", JSON.stringify({ stage, status: c.res.status, ms }));
    }
  });
  app.post("/api/rtc/turn", (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!webrtc.enabled || !webrtc.turn || !deps.webrtcRelay?.isReady()) {
      throw new HttpRequestError(404, "TURN is not enabled");
    }
    const issued = deps.webrtcRelay.issueTurnCredentials?.();
    if (!issued) throw new HttpRequestError(503, "TURN is unavailable");
    return c.json(issued);
  });
  app.post("/api/rtc/offer", async (c) => {
    if (!deps.config.webapp.webrtc.enabled || !deps.webrtcRelay?.isReady()) {
      throw new HttpRequestError(503, "WebRTC relay sidecar is unavailable");
    }
    const body = await parseJsonBody(c, RtcOfferBodySchema);
    const user = c.get("user");
    const ans = await deps.webrtcRelay.createAnswer({
      trickle: body.trickle,
      principalId: user.principalId,
      pcId: body.pcId,
      sdp: body.sdp,
      type: body.type,
      instance: instanceId,
    });
    c.header("Cache-Control", "no-store");
    return c.json(ans);
  });
  app.post("/api/rtc/candidates", async (c) => {
    if (!deps.config.webapp.webrtc.enabled || !deps.webrtcRelay?.isReady()) {
      throw new HttpRequestError(503, "WebRTC relay sidecar is unavailable");
    }
    const body = await parseJsonBody(c, RtcGatherBodySchema);
    const snapshot = await deps.webrtcRelay.readCandidates({ ...body, principalId: c.get("user").principalId });
    c.header("Cache-Control", "no-store");
    return c.json(snapshot);
  });
  app.post("/api/rtc/candidate", async (c) => {
    if (!deps.config.webapp.webrtc.enabled || !deps.webrtcRelay?.isReady()) {
      throw new HttpRequestError(503, "WebRTC relay sidecar is unavailable");
    }
    const body = await parseJsonBody(c, RtcCandidateBodySchema);
    const user = c.get("user");
    const res = await deps.webrtcRelay.addCandidate({
      principalId: user.principalId,
      ...body,
    });
    c.header("Cache-Control", "no-store");
    return c.json(res);
  });
  app.route(
    "/api",
    createSessionRoutes({
      sessionMetrics: deps.sessionMetrics,
      config: deps.config,
      sessionUseCases: deps.sessionUseCases,
      turnUseCases: deps.turnUseCases,
      permissionUseCases: deps.permissionUseCases,
    }),
  );
  app.route("/api", createTurnRoutes(deps.sessionUseCases, deps.turnUseCases));
  app.route("/api", createWorkspaceRoutes(deps.workspaceUseCases));
  if (deps.mediaExportUseCases) {
    app.route("/api", createExportRoutes(deps.mediaExportUseCases));
    app.route("/dl", createDownloadRoutes(deps.mediaExportUseCases, publicUrl ? new URL(publicUrl).origin : undefined));
  }
  app.route("/", createStaticRoutes(distDir));

  return app;
}

/**
 * Driving HTTP + WebSocket adapter backed by Hono and Bun.serve.
 */
export class AppHttpServer {
  readonly app: Hono<AppHonoEnv>;
  private readonly instanceId = randomUUID();
  private readonly webAuth: WebAuthServicePort;
  private server: ReturnType<typeof Bun.serve<WsClientData>> | null = null;
  private readonly wsClients = new Set<ServerWebSocket<WsClientData>>();
  private readonly activeStreams = new Map<
    string,
    { delta: LiveStreamDeltaDto; ownerPrincipalId: PrincipalId | null }
  >();
  private unsubscribeBus: (() => void) | null = null;

  constructor(private readonly deps: AppHttpServerDeps) {
    this.webAuth = resolveWebAuthService(deps);
    this.app = createHttpApp({ ...deps, webAuth: this.webAuth }, this.instanceId);
  }

  getInstanceId(): string {
    return this.instanceId;
  }

  get port(): number | undefined {
    return this.server?.port;
  }

  private resolveSessionOwner(sessionId?: string): PrincipalId | null {
    if (!sessionId) return null;
    return (
      this.deps.sessionUseCases.getSessionOwnerPrincipal(sessionId) ??
      this.activeStreams.get(sessionId)?.ownerPrincipalId ??
      null
    );
  }

  start(): void {
    const cfg = this.deps.config.webapp;
    if (!cfg.enabled || this.server) return;

    if (!this.unsubscribeBus) {
      this.unsubscribeBus = this.deps.eventBus.on((ev) => {
        const sessionId =
          ev.type === "turn.delta" ||
          ev.type === "permission.requested" ||
          ev.type === "auth.flow_updated"
            ? ev.payload.sessionId
            : ev.sessionId;
        const ownerPrincipalId = this.resolveSessionOwner(sessionId);

        if (ev.type === "turn.delta") {
          const prevEntry = this.activeStreams.get(ev.payload.sessionId);
          const hadActive = Boolean(prevEntry);
          const prevSegmentCount = prevEntry?.delta.segments?.length ?? 0;
          const {
            incremental: _ignoredInc,
            thoughtDelta,
            answerDelta,
            segmentDelta,
            ...fullSnapshot
          } = ev.payload;
          this.activeStreams.set(ev.payload.sessionId, {
            delta: fullSnapshot,
            ownerPrincipalId,
          });

          const canSendIncremental =
            hadActive &&
            (thoughtDelta !== undefined || answerDelta !== undefined) &&
            (!segmentDelta || segmentDelta.index <= prevSegmentCount);

          const includeTools =
            !canSendIncremental || !areToolTracesEqual(prevEntry?.delta.tools, ev.payload.tools);
          const includePlan =
            !canSendIncremental || !arePlansEqual(prevEntry?.delta.plan, ev.payload.plan);
          const includeLiveNotice =
            !canSendIncremental ||
            prevEntry?.delta.liveNotice?.text !== ev.payload.liveNotice?.text ||
            prevEntry?.delta.liveNotice?.level !== ev.payload.liveNotice?.level ||
            prevEntry?.delta.liveNotice?.resetsAt !== ev.payload.liveNotice?.resetsAt ||
            prevEntry?.delta.liveNotice?.attempt !== ev.payload.liveNotice?.attempt ||
            prevEntry?.delta.liveNotice?.willRetry !== ev.payload.liveNotice?.willRetry ||
            prevEntry?.delta.liveNotice?.retryAction !== ev.payload.liveNotice?.retryAction;
          const includeProposedPlan =
            !canSendIncremental || prevEntry?.delta.proposedPlan !== ev.payload.proposedPlan;

          const wirePayload: LiveStreamDeltaDto = canSendIncremental
            ? {
                ...(ev.payload.turnId ? { turnId: ev.payload.turnId } : {}),
                sessionId: ev.payload.sessionId,
                userPrompt: "",
                ...(segmentDelta ? { segmentDelta } : {}),
                startedAt: ev.payload.startedAt,
                phase: ev.payload.phase,
                elapsedSec: ev.payload.elapsedSec,
                thoughtLength: ev.payload.thoughtLength,
                thoughtText: "",
                thoughtDelta,
                toolCount: ev.payload.toolCount,
                ...(includeTools ? { tools: ev.payload.tools } : {}),
                ...(includePlan && ev.payload.plan ? { plan: ev.payload.plan } : {}),
                ...(includeLiveNotice && ev.payload.liveNotice
                  ? { liveNotice: ev.payload.liveNotice }
                  : {}),
                ...(includeProposedPlan && ev.payload.proposedPlan
                  ? { proposedPlan: ev.payload.proposedPlan }
                  : {}),
                answerLength: ev.payload.answerLength,
                answerMarkdown: "",
                answerDelta,
                answerPreview: "",
                incremental: true,
              }
            : fullSnapshot;

          this.broadcast({ type: "turn_delta", payload: wirePayload }, ownerPrincipalId);
          return;
        }

        if (ev.type === "turn.finished") {
          this.activeStreams.delete(ev.sessionId);
        }
        this.broadcast(mapAppEventToWs(ev), ownerPrincipalId);
      });
    }

    this.server = Bun.serve<WsClientData>({
      hostname: cfg.host,
      port: cfg.port,
      idleTimeout: 120,
      fetch: (req, server) => {
        const url = new URL(req.url);
        if (cfg.directOrigins && (url.pathname === "/ws" || url.pathname === "/ws/terminal")) {
          const origin = req.headers.get("Origin");
          if (origin && origin !== new URL(cfg.publicUrl).origin) return new Response(null, { status: 403 });
        }
        if (url.pathname === "/ws") {
          const auth = this.webAuth.authenticateRequest(req);
          if (!auth.ok) {
            return Response.json({ ok: false, error: auth.error }, { status: auth.status });
          }
          const upgraded = server.upgrade(req, {
            data: {
              kind: "events",
              principalId: auth.user.principalId,
              expiresAtSec: auth.expiresAtSec,
              visible: true,
              activeSessionId: null,
            },
          });
          if (upgraded) return undefined;
          return Response.json({ ok: false, error: "WebSocket upgrade failed" }, { status: 400 });
        }

        if (url.pathname === "/ws/terminal") {
          const auth = this.webAuth.authenticateRequest(req);
          if (!auth.ok) {
            return Response.json({ ok: false, error: auth.error }, { status: auth.status });
          }
          if (!this.deps.terminalUseCases) {
            return Response.json({ ok: false, error: "Terminal service unavailable" }, { status: 503 });
          }
          const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
          if (!sessionId) {
            return Response.json({ ok: false, error: "sessionId query parameter required" }, { status: 400 });
          }
          const check = this.deps.terminalUseCases.authorizeSessionTerminal(
            sessionId,
            auth.user.principalId,
          );
          if (!check.ok) {
            return Response.json({ ok: false, error: check.error }, { status: check.status });
          }
          const cols = Number(url.searchParams.get("cols") ?? 80);
          const rows = Number(url.searchParams.get("rows") ?? 24);
          const upgraded = server.upgrade(req, {
            data: {
              kind: "terminal",
              principalId: auth.user.principalId,
              expiresAtSec: auth.expiresAtSec,
              sessionId,
              clientId: randomUUID(),
              cols: Number.isFinite(cols) ? cols : 80,
              rows: Number.isFinite(rows) ? rows : 24,
            },
          });
          if (upgraded) return undefined;
          return Response.json({ ok: false, error: "WebSocket upgrade failed" }, { status: 400 });
        }

        return this.app.fetch(req);
      },
      websocket: {
        idleTimeout: 120,
        sendPings: true,
        open: (ws) => {
          // Reconnect with current credentials without stopping the PTY or Agent.
          if (ws.data.expiresAtSec !== undefined) {
            ws.data.expiryTimer = setTimeout(() => ws.close(4001, "正在更新登录状态"),
              Math.max(0, (ws.data.expiresAtSec + 1) * 1000 - Date.now()));
          }
          if (ws.data.kind === "events") {
            this.wsClients.add(ws);
            const visibleStreams = [...this.activeStreams.values()]
              .filter(
                (entry) =>
                  entry.ownerPrincipalId !== null &&
                  entry.ownerPrincipalId === ws.data.principalId,
              )
              .map(({ delta }) => ({
                ...delta,
                elapsedSec: delta.startedAt === undefined
                  ? delta.elapsedSec
                  : Math.max(delta.elapsedSec, Math.round((Date.now() - delta.startedAt) / 1000)),
              }));
            const pendingPermissions =
              this.deps.permissionUseCases?.listPendingForUser(ws.data.principalId) ?? [];
            const queuedPrompts = this.deps.turnUseCases.listAllQueuedPromptsForUser(
              ws.data.principalId,
            );
            ws.send(
              JSON.stringify({
                type: "hello",
                ok: true,
                activeStreams: visibleStreams,
                pendingPermissions,
                queuedPrompts,
              } satisfies WebAppRealtimeEvent),
            );
            return;
          }

          if (ws.data.kind === "terminal" && this.deps.terminalUseCases) {
            const { sessionId, principalId, clientId, cols, rows } = ws.data;
            const sendTerm = (msg: TerminalServerMessage) => {
              try {
                ws.send(JSON.stringify(msg));
              } catch {
                // ignore closed socket
              }
            };
            try {
              const attached = this.deps.terminalUseCases.attachClient({
                sessionId,
                userId: principalId,
                clientId,
                cols,
                rows,
                sink: {
                  onOutput: (data) => sendTerm({ type: "output", data }),
                  onExit: (code, signal) => sendTerm({ type: "exit", code, signal }),
                },
              });
              sendTerm({
                type: "ready",
                sessionId,
                cwd: attached.cwd,
                cols: attached.cols,
                rows: attached.rows,
              });
              if (attached.history) {
                sendTerm({ type: "output", data: attached.history });
              }
            } catch (err) {
              sendTerm({
                type: "error",
                message: err instanceof Error ? err.message : String(err),
              });
              ws.close(1011, "Terminal attach failed");
            }
          }
        },
        message: (ws, rawMsg) => {
          if (ws.data.kind === "events") {
            const text = String(rawMsg).trim();
            if (text === "ping" || text === '{"type":"ping"}') {
              try {
                ws.send(JSON.stringify({ type: "pong" } satisfies WebAppRealtimeEvent));
              } catch {
                this.wsClients.delete(ws);
              }
              return;
            }
            try {
              const parsed = JSON.parse(text) as {
                type?: string;
                visible?: unknown;
                activeSessionId?: unknown;
              };
              if (parsed?.type === "ping") {
                ws.send(JSON.stringify({ type: "pong" } satisfies WebAppRealtimeEvent));
              } else if (parsed?.type === "presence") {
                if (typeof parsed.visible === "boolean") {
                  ws.data.visible = parsed.visible;
                }
                if (typeof parsed.activeSessionId === "string" || parsed.activeSessionId === null) {
                  ws.data.activeSessionId = parsed.activeSessionId;
                }
              }
            } catch {
              // ignore non-JSON frames on events socket
            }
            return;
          }
          if (ws.data.kind !== "terminal" || !this.deps.terminalUseCases) return;
          try {
            const parsed = JSON.parse(String(rawMsg)) as TerminalClientMessage;
            if (parsed.type === "input" && typeof parsed.data === "string") {
              this.deps.terminalUseCases.writeInput(ws.data.sessionId, parsed.data);
            } else if (
              parsed.type === "resize" &&
              typeof parsed.cols === "number" &&
              typeof parsed.rows === "number"
            ) {
              this.deps.terminalUseCases.resize(ws.data.sessionId, parsed.cols, parsed.rows);
            } else if (parsed.type === "restart") {
              const res = this.deps.terminalUseCases.restart(ws.data.sessionId, ws.data.principalId);
              ws.send(
                JSON.stringify({
                  type: "ready",
                  sessionId: ws.data.sessionId,
                  cwd: res.cwd,
                  cols: res.cols,
                  rows: res.rows,
                } satisfies TerminalServerMessage),
              );
            }
          } catch (err) {
            try {
              ws.send(
                JSON.stringify({
                  type: "error",
                  message: err instanceof Error ? err.message : String(err),
                } satisfies TerminalServerMessage),
              );
            } catch {
              // ignore
            }
          }
        },
        close: (ws) => {
          clearTimeout(ws.data.expiryTimer);
          if (ws.data.kind === "events") {
            this.wsClients.delete(ws);
          } else if (ws.data.kind === "terminal" && this.deps.terminalUseCases) {
            this.deps.terminalUseCases.detachClient(ws.data.sessionId, ws.data.clientId);
          }
        },
      },
    });
  }

  stop(): void {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    this.activeStreams.clear();
    this.wsClients.clear();
  }

  isPrincipalActiveInWebApp(principalId: PrincipalId): boolean {
    if (!principalId || this.wsClients.size === 0) return false;
    for (const ws of this.wsClients) {
      if (ws.data.kind === "events" && ws.data.principalId === principalId && ws.data.visible) {
        return true;
      }
    }
    return false;
  }

  broadcast(event: WebAppRealtimeEvent, targetPrincipalId?: PrincipalId | null): void {
    if (targetPrincipalId === null || this.wsClients.size === 0) return;
    const raw = JSON.stringify(event);
    for (const ws of this.wsClients) {
      if (targetPrincipalId !== undefined && ws.data.principalId !== targetPrincipalId) {
        continue;
      }
      try {
        ws.send(raw);
      } catch {
        this.wsClients.delete(ws);
      }
    }
  }
}
