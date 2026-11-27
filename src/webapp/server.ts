import { existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { checkRuntimeAvailability, listAllRuntimeEntries } from "../acp/runtime-catalog";
import type { SessionManager } from "../acp/session-manager";
import { validateWorkspacePath } from "../config/loader";
import type { AppConfig, ApprovalMode, CodeModeSetting } from "../config/schema";
import type { BotRepository } from "../storage/repository";
import type { BotControllerActions } from "../telegram/commands/router";
import type { PanelManager } from "../telegram/status-card";
import type { ActiveTurnRegistry, StreamLiveDeltaPayload } from "../telegram/stream-session";
import { authorizeWebAppRequest } from "./auth";
import { getWorkspaceGitDiff, listWorkspaceDir, readWorkspaceFile } from "./workspace-fs";

export type WebAppRealtimeEvent =
  | { type: "session_updated"; sessionId?: string }
  | { type: "quota_updated"; sessionId: string }
  | { type: "turn_delta"; payload: StreamLiveDeltaPayload }
  | { type: "turn_finished"; turnId: string; sessionId: string };

interface WsClientData {
  userId: number;
}

export interface WebAppServerDeps {
  config: AppConfig;
  repo: BotRepository;
  sessionManager: SessionManager;
  panelManager: PanelManager;
  turnRegistry: ActiveTurnRegistry;
  actions?: BotControllerActions;
  distDir?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

export class WebAppServer {
  private server: ReturnType<typeof Bun.serve<WsClientData>> | null = null;
  private readonly wsClients = new Set<ServerWebSocket<WsClientData>>();
  private readonly distDir: string;

  constructor(private readonly deps: WebAppServerDeps) {
    this.distDir = deps.distDir ?? resolve(process.cwd(), "webapp", "dist");
  }

  get port(): number | undefined {
    return this.server?.port;
  }

  start(): void {
    const cfg = this.deps.config.webapp;
    if (!cfg.enabled || this.server) return;

    this.server = Bun.serve<WsClientData>({
      hostname: cfg.host,
      port: cfg.port,
      fetch: (req, server) => this.handleRequest(req, server),
      websocket: {
        open: (ws) => {
          this.wsClients.add(ws);
          ws.send(JSON.stringify({ type: "hello", ok: true }));
        },
        message: () => undefined,
        close: (ws) => {
          this.wsClients.delete(ws);
        },
      },
    });
  }

  stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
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

  private enrichSessionList(userId: number) {
    const activeId = this.deps.repo.getUserPrefs(userId)?.activeSessionId ?? null;
    const sessions = this.deps.repo.listSessions({ limit: 50 });
    return sessions.map((s) => {
      const view = this.deps.sessionManager.getRuntimeView(s.id);
      return {
        ...s,
        displayTitle: s.customTitle || s.agentTitle || s.title,
        isActiveDefault: s.id === activeId,
        runtimeName: view?.runtimeName ?? s.runtimeId,
        connectionStatus: view?.connectionStatus ?? "idle",
        isTurnRunning: view?.isTurnRunning ?? false,
        modelLabel: view?.meta.modelLabel ?? "—",
        thinkingLabel: view?.meta.thinkingLabel ?? "—",
        modeLabel: view?.meta.modeLabel ?? "—",
        contextUsage: view?.contextUsage ?? null,
        quota: view?.quota ?? null,
      };
    });
  }

  private async handleRequest(
    req: Request,
    server: ReturnType<typeof Bun.serve<WsClientData>>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path === "/health") {
      return Response.json({
        ok: true,
        service: "tele_bot_webapp",
        hasDist: existsSync(join(this.distDir, "index.html")),
      });
    }

    if (path === "/ws") {
      const auth = authorizeWebAppRequest(req, this.deps.config);
      if (!auth.ok) {
        return Response.json({ ok: false, error: auth.error }, { status: auth.status });
      }
      const upgraded = server.upgrade(req, { data: { userId: auth.user.id } });
      if (upgraded) return undefined;
      return Response.json({ ok: false, error: "WebSocket upgrade failed" }, { status: 400 });
    }

    if (path.startsWith("/api/")) {
      const auth = authorizeWebAppRequest(req, this.deps.config);
      if (!auth.ok) {
        return Response.json({ ok: false, error: auth.error }, { status: auth.status });
      }
      return this.handleApi(req, url, auth.user);
    }

    return this.serveStatic(path);
  }

  private async handleApi(
    req: Request,
    url: URL,
    user: { id: number; first_name?: string; username?: string },
  ): Promise<Response> {
    const path = url.pathname;
    const method = req.method;

    try {
      if (method === "GET" && path === "/api/bootstrap") {
        const runtimes = listAllRuntimeEntries(this.deps.config).map((e) => {
          const av = checkRuntimeAvailability(e.info.id, this.deps.config);
          return {
            id: e.info.id,
            name: e.info.name,
            description: e.info.description,
            enabled: e.enabled,
            isDefault: e.isDefault,
            commandFound: av?.commandFound ?? false,
            authReady: av?.authReady ?? false,
          };
        });
        return Response.json({
          user,
          workspaces: {
            defaultWorkspace: this.deps.config.workspaces.defaultWorkspace,
            presets: this.deps.config.workspaces.presets,
            allowCustomPaths: this.deps.config.workspaces.allowCustomPaths,
          },
          runtimes,
          sessions: this.enrichSessionList(user.id),
        });
      }

      if (method === "GET" && path === "/api/sessions") {
        return Response.json({ sessions: this.enrichSessionList(user.id) });
      }

      if (method === "POST" && path === "/api/sessions") {
        const body = (await req.json()) as {
          runtimeId?: string;
          workspacePath?: string;
          chatId?: number;
        };
        const runtimeId = body.runtimeId?.trim() || this.deps.config.runtimes.defaultRuntime;
        const wsPath = body.workspacePath?.trim() || this.deps.config.workspaces.defaultWorkspace;
        const latestSession = this.deps.repo.listSessions({ limit: 1 })[0];
        const chatId = typeof body.chatId === "number" ? body.chatId : latestSession?.chatId ?? user.id;

        const wsCheck = validateWorkspacePath(wsPath, this.deps.config);
        if (!wsCheck.ok) {
          return Response.json({ ok: false, error: wsCheck.reason }, { status: 400 });
        }

        if (this.deps.actions) {
          const created = await this.deps.actions.createIsolatedSessionFlow({
            chatId,
            userId: user.id,
            currentThreadId: 0,
            isPrivateChat: true,
            runtimeId,
            workspacePath: wsCheck.path,
          });
          if (!created) {
            return Response.json({ ok: false, error: "Failed to create session" }, { status: 400 });
          }
          this.broadcast({ type: "session_updated", sessionId: created.id });
          return Response.json({ ok: true, session: created });
        }

        const record = this.deps.repo.createSessionRecord({
          chatId,
          threadId: 0,
          runtimeId,
          workspaceRoot: wsCheck.path,
          title: `[${runtimeId}]`,
          approvalMode: this.deps.config.session.defaultApprovalMode,
          showThinking: this.deps.config.session.showThinkingDefault,
          showTools: this.deps.config.session.showToolsDefault,
        });
        this.broadcast({ type: "session_updated", sessionId: record.id });
        return Response.json({ ok: true, session: record });
      }

      const turnMatch = path.match(/^\/api\/turns\/([^/]+)$/);
      if (method === "GET" && turnMatch) {
        const turnId = decodeURIComponent(turnMatch[1]);
        const turn = this.deps.repo.getTurnById(turnId);
        if (!turn) {
          return Response.json({ ok: false, error: "Turn not found" }, { status: 404 });
        }
        const view = this.deps.sessionManager.getRuntimeView(turn.sessionId);
        return Response.json({ turn, session: view });
      }

      const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const sub = sessionMatch[2] ?? "";
        const session = this.deps.repo.getSessionById(sessionId);
        if (!session || session.archived) {
          return Response.json({ ok: false, error: "Session not found" }, { status: 404 });
        }

        if (method === "PATCH" && sub === "") {
          const body = (await req.json()) as {
            customTitle?: string | null;
            setActive?: boolean;
          };
          if (body.customTitle !== undefined) {
            this.deps.sessionManager.setManualTitle(sessionId, body.customTitle);
            await this.deps.panelManager.refreshControlPanel(sessionId);
          }
          if (body.setActive) {
            this.deps.repo.upsertUserPrefs({ userId: user.id, activeSessionId: sessionId });
          }
          this.broadcast({ type: "session_updated", sessionId });
          return Response.json({ ok: true, view: this.deps.sessionManager.getRuntimeView(sessionId) });
        }

        if (method === "DELETE" && sub === "") {
          await this.deps.sessionManager.archiveSession(sessionId);
          this.broadcast({ type: "session_updated", sessionId });
          return Response.json({ ok: true });
        }

        if (method === "GET" && sub === "state") {
          if (url.searchParams.get("connect") === "1") {
            await this.deps.sessionManager.openOrRestoreSession(sessionId);
          }
          return Response.json({ view: this.deps.sessionManager.getRuntimeView(sessionId) });
        }

        if (method === "POST" && sub === "config") {
          const body = (await req.json()) as {
            configId?: string;
            value?: string | boolean;
            approvalMode?: ApprovalMode;
            showThinking?: boolean;
            showTools?: boolean;
            codeMode?: CodeModeSetting;
          };

          if (body.configId !== undefined && body.value !== undefined) {
            const res = await this.deps.sessionManager.setConfigOption(
              sessionId,
              body.configId,
              body.value,
            );
            if (!res.ok) {
              return Response.json({ ok: false, error: res.error.message }, { status: 400 });
            }
          }
          if (body.approvalMode) {
            this.deps.sessionManager.setApprovalMode(sessionId, body.approvalMode);
          }
          if (
            body.showThinking !== undefined ||
            body.showTools !== undefined ||
            body.codeMode !== undefined
          ) {
            this.deps.sessionManager.setDisplayPreferences(sessionId, {
              showThinking: body.showThinking,
              showTools: body.showTools,
              codeMode: body.codeMode,
            });
          }

          await this.deps.panelManager.refreshControlPanel(sessionId);
          this.broadcast({ type: "session_updated", sessionId });
          return Response.json({ ok: true, view: this.deps.sessionManager.getRuntimeView(sessionId) });
        }

        if (method === "POST" && sub === "quota/refresh") {
          await this.deps.sessionManager.openOrRestoreSession(sessionId);
          await this.deps.sessionManager.refreshQuota(sessionId);
          await this.deps.panelManager.refreshControlPanel(sessionId);
          this.broadcast({ type: "quota_updated", sessionId });
          return Response.json({ ok: true, view: this.deps.sessionManager.getRuntimeView(sessionId) });
        }

        if (method === "POST" && sub === "reconnect") {
          await this.deps.sessionManager.reconnectSession(sessionId);
          await this.deps.panelManager.refreshControlPanel(sessionId);
          this.broadcast({ type: "session_updated", sessionId });
          return Response.json({ ok: true, view: this.deps.sessionManager.getRuntimeView(sessionId) });
        }

        if (method === "POST" && sub === "stop") {
          const active = this.deps.turnRegistry.findBySession(sessionId);
          if (active) await active.cancel();
          else await this.deps.sessionManager.cancelTurn(sessionId);
          return Response.json({ ok: true });
        }

        if (method === "POST" && sub === "prompt") {
          const body = (await req.json()) as { prompt?: string };
          const promptText = body.prompt?.trim();
          if (!promptText) {
            return Response.json({ ok: false, error: "Prompt is required" }, { status: 400 });
          }
          if (!this.deps.actions) {
            return Response.json({ ok: false, error: "Bot actions unavailable" }, { status: 503 });
          }
          this.deps.repo.upsertUserPrefs({ userId: user.id, activeSessionId: sessionId });
          void this.deps.actions.executeAgentTurn(
            session.chatId,
            session.threadId,
            session.id,
            promptText,
          );
          return Response.json({ ok: true, accepted: true }, { status: 202 });
        }

        if (method === "GET" && sub === "turns") {
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30)));
          const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
          const turns = this.deps.repo.listTurnsBySession(sessionId, limit, offset);
          return Response.json({ turns });
        }

        if (method === "GET" && sub === "files") {
          const rel = url.searchParams.get("path") ?? "";
          const listing = await listWorkspaceDir(session.workspaceRoot, rel);
          return Response.json(listing);
        }

        if (method === "GET" && sub === "file") {
          const rel = url.searchParams.get("path") ?? "";
          const file = await readWorkspaceFile(session.workspaceRoot, rel);
          return Response.json(file);
        }

        if (method === "GET" && sub === "git-diff") {
          const diff = await getWorkspaceGitDiff(session.workspaceRoot);
          return Response.json(diff);
        }
      }

      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isForbidden = /escapes workspace root/i.test(msg);
      return Response.json({ ok: false, error: msg }, { status: isForbidden ? 403 : 400 });
    }
  }

  private async serveStatic(reqPath: string): Promise<Response> {
    const indexHtml = join(this.distDir, "index.html");
    if (!existsSync(indexHtml)) {
      return new Response(
        `<!doctype html><html><body style="font-family:sans-serif;padding:24px;background:#17212b;color:#fff">
        <h2>tele_bot Mini App 前端尚未构建</h2>
        <p>请先运行：<code>bun run web:install &amp;&amp; bun run web:build</code></p>
        </body></html>`,
        { status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }

    const cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const candidate = resolve(this.distDir, cleanRel);
    const rootWithSep = this.distDir.endsWith("/") ? this.distDir : `${this.distDir}/`;
    const isInside = candidate === this.distDir || candidate.startsWith(rootWithSep);

    if (isInside && existsSync(candidate)) {
      const ext = extname(candidate).toLowerCase();
      if (ext) {
        return new Response(Bun.file(candidate), {
          headers: {
            "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
            "cache-control": cleanRel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
          },
        });
      }
    }

    return new Response(Bun.file(indexHtml), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    });
  }
}
