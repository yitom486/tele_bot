import { Hono } from "hono";
import { z } from "zod";
import type { SessionService } from "../../application/session-service";
import type { TurnService } from "../../application/turn-service";
import { type AppConfig, ApprovalModeSchema, CodeModeSchema } from "../../config/schema";
import type { BotRepository } from "../../storage/repository";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody, requireActiveSessionRecord } from "../validation";

const CreateSessionBodySchema = z.object({
  runtimeId: z.string().trim().min(1).optional(),
  workspacePath: z.string().trim().min(1).optional(),
  chatId: z.number().int().optional(),
});

const PatchSessionBodySchema = z.object({
  customTitle: z.string().nullable().optional(),
  setActive: z.boolean().optional(),
});

const UpdateConfigBodySchema = z.object({
  configId: z.string().min(1).optional(),
  value: z.union([z.string(), z.boolean()]).optional(),
  approvalMode: ApprovalModeSchema.optional(),
  showThinking: z.boolean().optional(),
  showTools: z.boolean().optional(),
  codeMode: CodeModeSchema.optional(),
});

const SendPromptBodySchema = z.object({
  prompt: z.string().trim().min(1, "Prompt is required"),
});

export interface SessionRoutesDeps {
  config: AppConfig;
  repo: BotRepository;
  sessionService: SessionService;
  turnService?: TurnService;
}

export function createSessionRoutes(deps: SessionRoutesDeps): Hono<AppHonoEnv> {
  const { config, repo, sessionService, turnService } = deps;
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions", (c) => {
    const user = c.get("user");
    return c.json({ sessions: sessionService.listEnrichedSessions(user.id) });
  });

  route.post("/sessions", async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, CreateSessionBodySchema);
    const runtimeId = body.runtimeId || config.runtimes.defaultRuntime;
    const workspacePath = body.workspacePath || config.workspaces.defaultWorkspace;
    const latestSession = repo.listSessions({ limit: 1 })[0];
    const chatId = body.chatId ?? latestSession?.chatId ?? user.id;

    const res = await sessionService.createIsolatedSession({
      chatId,
      userId: user.id,
      currentThreadId: 0,
      isPrivateChat: true,
      runtimeId,
      workspacePath,
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, session: res.record });
  });

  route.patch("/sessions/:id", async (c) => {
    const user = c.get("user");
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const body = await parseJsonBody(c, PatchSessionBodySchema);

    let view = await sessionService.getSessionState(session.id);
    if (body.customTitle !== undefined) {
      view = await sessionService.renameSession(session.id, body.customTitle);
    }
    if (body.setActive) {
      sessionService.setActiveSession(user.id, session.id);
    }
    return c.json({ ok: true, view });
  });

  route.delete("/sessions/:id", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    await sessionService.archiveSession(session.id);
    return c.json({ ok: true });
  });

  route.get("/sessions/:id/state", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const connect = c.req.query("connect") === "1";
    const view = await sessionService.getSessionState(session.id, { connect });
    return c.json({ view });
  });

  route.post("/sessions/:id/config", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const body = await parseJsonBody(c, UpdateConfigBodySchema);
    const res = await sessionService.updateConfig(session.id, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view });
  });

  route.post("/sessions/:id/quota/refresh", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const { view } = await sessionService.refreshQuota(session.id);
    return c.json({ ok: true, view });
  });

  route.post("/sessions/:id/reconnect", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const { view } = await sessionService.reconnectSession(session.id);
    return c.json({ ok: true, view });
  });

  route.post("/sessions/:id/stop", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    if (turnService) {
      await turnService.cancelTurn(session.id);
    }
    return c.json({ ok: true });
  });

  route.post("/sessions/:id/prompt", async (c) => {
    const user = c.get("user");
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const body = await parseJsonBody(c, SendPromptBodySchema);
    if (!turnService) {
      return c.json({ ok: false, error: "Turn service unavailable" }, 503);
    }
    sessionService.setActiveSession(user.id, session.id);
    void turnService.executeTurn({
      chatId: session.chatId,
      inboundThreadId: session.threadId,
      sessionId: session.id,
      promptText: body.prompt,
    });
    return c.json({ ok: true, accepted: true }, 202);
  });

  return route;
}
