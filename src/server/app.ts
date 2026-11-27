import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import type { Api, RawApi } from "grammy";
import { Hono } from "hono";
import type { AppEvent, AppEventBus } from "../application/event-bus";
import type { SessionService } from "../application/session-service";
import type { TurnService } from "../application/turn-service";
import type { AppConfig } from "../config/schema";
import type { NotificationBus } from "../notifications/event-bus";
import type { LiveStreamDeltaDto, WebAppRealtimeEvent } from "../shared/contracts";
import type { BotRepository } from "../storage/repository";
import { authorizeWebAppRequest } from "../webapp/auth";
import { type AppHonoEnv, createTelegramAuthMiddleware } from "./middleware/auth";
import { createBootstrapRoutes } from "./routes/bootstrap";
import { createSessionRoutes } from "./routes/sessions";
import { createStaticRoutes } from "./routes/static";
import { createTurnRoutes } from "./routes/turns";
import { createWebhookRoutes } from "./routes/webhook";
import { createWorkspaceRoutes } from "./routes/workspace";
import { HttpRequestError } from "./validation";

interface WsClientData {
  userId: number;
}

export interface AppHttpServerDeps {
  config: AppConfig;
  repo: BotRepository;
  sessionService: SessionService;
  turnService: TurnService;
  eventBus: AppEventBus;
  notificationBus?: NotificationBus;
  botApi?: Api<RawApi>;
  distDir?: string;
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
      return { type: "turn_finished", turnId: event.turnId, sessionId: event.sessionId };
  }
}

export function createHttpApp(deps: AppHttpServerDeps): Hono<AppHonoEnv> {
  const distDir = deps.distDir ?? resolve(process.cwd(), "webapp", "dist");
  const app = new Hono<AppHonoEnv>();

  app.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
  });

  app.onError((err, c) => {
    if (err instanceof HttpRequestError) {
      return c.json({ ok: false, error: err.message }, err.status);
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
    });
  });

  app.route(
    "/webhook",
    createWebhookRoutes({
      config: deps.config,
      notificationBus: deps.notificationBus,
      botApi: deps.botApi,
    }),
  );

  app.use("/api/*", createTelegramAuthMiddleware(deps.config));
  app.route("/api", createBootstrapRoutes(deps.sessionService));
  app.route(
    "/api",
    createSessionRoutes({
      config: deps.config,
      repo: deps.repo,
      sessionService: deps.sessionService,
      turnService: deps.turnService,
    }),
  );
  app.route("/api", createTurnRoutes(deps.repo, deps.turnService));
  app.route("/api", createWorkspaceRoutes(deps.repo));
  app.route("/", createStaticRoutes(distDir));

  return app;
}

/**
 * Single-process HTTP + WebSocket server backed by Hono and Bun.serve.
 */
export class AppHttpServer {
  readonly app: Hono<AppHonoEnv>;
  private server: ReturnType<typeof Bun.serve<WsClientData>> | null = null;
  private readonly wsClients = new Set<ServerWebSocket<WsClientData>>();
  private readonly activeStreams = new Map<string, LiveStreamDeltaDto>();
  private unsubscribeBus: (() => void) | null = null;

  constructor(private readonly deps: AppHttpServerDeps) {
    this.app = createHttpApp(deps);
  }

  get port(): number | undefined {
    return this.server?.port;
  }

  start(): void {
    const cfg = this.deps.config.webapp;
    if (!cfg.enabled || this.server) return;

    if (!this.unsubscribeBus) {
      this.unsubscribeBus = this.deps.eventBus.on((ev) => {
        if (ev.type === "turn.delta") {
          this.activeStreams.set(ev.payload.sessionId, ev.payload);
        } else if (ev.type === "turn.finished") {
          this.activeStreams.delete(ev.sessionId);
        }
        this.broadcast(mapAppEventToWs(ev));
      });
    }

    this.server = Bun.serve<WsClientData>({
      hostname: cfg.host,
      port: cfg.port,
      fetch: (req, server) => {
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          const auth = authorizeWebAppRequest(req, this.deps.config);
          if (!auth.ok) {
            return Response.json({ ok: false, error: auth.error }, { status: auth.status });
          }
          const upgraded = server.upgrade(req, { data: { userId: auth.user.id } });
          if (upgraded) return undefined;
          return Response.json({ ok: false, error: "WebSocket upgrade failed" }, { status: 400 });
        }
        return this.app.fetch(req);
      },
      websocket: {
        open: (ws) => {
          this.wsClients.add(ws);
          ws.send(
            JSON.stringify({
              type: "hello",
              ok: true,
              activeStreams: [...this.activeStreams.values()],
            } satisfies WebAppRealtimeEvent),
          );
        },
        message: () => undefined,
        close: (ws) => {
          this.wsClients.delete(ws);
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

  broadcast(event: WebAppRealtimeEvent): void {
    if (this.wsClients.size === 0) return;
    const raw = JSON.stringify(event);
    for (const ws of this.wsClients) {
      try {
        ws.send(raw);
      } catch {
        this.wsClients.delete(ws);
      }
    }
  }
}
