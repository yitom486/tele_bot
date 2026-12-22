import { Hono } from "hono";
import { z } from "zod";
import { type AppConfig, ApprovalModeSchema, CodeModeSchema } from "../../config/schema";
import type { PermissionUseCases, SessionMetricsUseCases, SessionUseCases, TurnUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody, parseOptionalJsonBody, requireActiveSession } from "../validation";

const CreateSessionBodySchema = z.object({
  runtimeId: z.string().trim().min(1).optional(),
  workspacePath: z.string().trim().min(1).optional(),
  chatId: z.number().int().optional(),
  externalChatId: z.string().trim().min(1).optional(),
});

const ImportLocalSessionBodySchema = z.object({
  runtimeId: z.string().trim().min(1),
  acpSessionId: z.string().trim().min(1).max(256),
  workspacePath: z.string().trim().min(1),
  title: z.string().trim().max(200).nullable().optional(),
  chatId: z.number().int().optional(),
  externalChatId: z.string().trim().min(1).optional(),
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

const SendPromptBodySchema = z
  .object({
    prompt: z.string().optional().default(""),
    attachmentIds: z.array(z.string().trim().min(1)).max(10).optional(),
    audioFallbackText: z.string().trim().max(20_000).optional(),
    requestId: z.string().trim().min(1).max(128).optional(),
    whenBusy: z.enum(["follow_up", "steer", "reject"]).optional(),
  })
  .refine(
    (v) =>
      Boolean(v.prompt.trim()) ||
      (v.attachmentIds?.length ?? 0) > 0 ||
      Boolean(v.audioFallbackText?.trim()),
    { message: "Prompt or at least one attachment is required", path: ["prompt"] },
  );

const TranscribeAudioBodySchema = z.object({
  attachmentId: z.string().trim().min(1).max(200),
});

const CompactSessionBodySchema = z.object({
  instructions: z.string().trim().max(2000).optional(),
});

const RewindSessionBodySchema = z.object({
  numTurns: z.number().int().min(1).max(20).optional(),
  dryRun: z.boolean().optional(),
});

const ForkSessionBodySchema = z.object({
  title: z.string().trim().max(120).optional(),
  upToMessageId: z.string().trim().min(1).optional(),
  lastTurnId: z.string().trim().min(1).optional(),
  beforeTurnId: z.string().trim().min(1).optional(),
});

const ThreadGoalBodySchema = z
  .object({
    objective: z.string().trim().min(1).max(2000).optional(),
    clear: z.boolean().optional(),
    status: z.string().trim().min(1).max(40).optional(),
    tokenBudget: z.number().int().positive().nullable().optional(),
  })
  .refine((v) => v.clear === true || Boolean(v.objective), {
    message: "objective or clear=true is required",
  });

const ReviewTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch: z.string().trim().min(1).max(200) }),
  z.object({
    type: z.literal("commit"),
    sha: z.string().trim().min(4).max(64),
    title: z.string().trim().max(200).nullable().optional(),
  }),
  z.object({ type: z.literal("custom"), instructions: z.string().trim().min(1).max(2000) }),
]);

const StartReviewBodySchema = z.object({
  target: ReviewTargetSchema.optional(),
});

const StartRemoteAuthBodySchema = z.object({
  methodId: z.string().trim().min(1).max(120).optional(),
  logoutFirst: z.boolean().optional(),
});

const SubmitRemoteAuthCodeBodySchema = z.object({
  code: z.string().trim().min(1).max(4096),
});

const ElicitationFieldValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.array(z.string()),
]);

const RespondPermissionBodySchema = z
  .object({
    optionId: z.string().trim().min(1).optional(),
    cancel: z.boolean().optional(),
    answers: z.record(z.string().min(1), z.array(z.string()).min(1)).optional(),
    formContent: z.record(z.string().min(1), ElicitationFieldValueSchema).optional(),
  })
  .refine(
    (v) =>
      Boolean(v.cancel) ||
      Boolean(v.optionId) ||
      Boolean(v.answers && Object.keys(v.answers).length > 0),
    {
      message: "optionId, answers, or cancel=true is required",
    },
  );

export interface SessionRoutesDeps {
  config: AppConfig;
  sessionUseCases: SessionUseCases;
  sessionMetrics?: SessionMetricsUseCases;
  turnUseCases?: TurnUseCases;
  permissionUseCases?: PermissionUseCases;
}

export function createSessionRoutes(deps: SessionRoutesDeps): Hono<AppHonoEnv> {
  const { config, sessionUseCases, turnUseCases, permissionUseCases } = deps;
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions", (c) => {
    const user = c.get("user");
    return c.json({ sessions: sessionUseCases.listEnrichedSessions(user.principalId) });
  });

  route.get("/sessions/local", async (c) => {
    const user = c.get("user");
    const rawScope = c.req.query("scope");
    const scope = rawScope === "all" ? "all" : "workspace";
    const workspacePath = c.req.query("workspacePath")?.trim() || undefined;
    const runtimeId = c.req.query("runtimeId")?.trim() || undefined;
    const forceRefresh = c.req.query("refresh") === "1";
    const data = await sessionUseCases.listLocalSessions(user.principalId, {
      scope,
      workspacePath,
      runtimeId,
      forceRefresh,
    });
    return c.json(data);
  });

  route.post("/sessions/import", async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, ImportLocalSessionBodySchema);
    if (body.chatId !== undefined && body.chatId !== user.id) {
      return c.json({ ok: false, error: "Forbidden: cannot import session for another user chat" }, 403);
    }
    if (body.externalChatId !== undefined && body.externalChatId !== user.externalUserId) {
      return c.json({ ok: false, error: "Forbidden: cannot import session for another user chat" }, 403);
    }

    const latestChat = sessionUseCases.getLatestExternalChatId(user.principalId, user.channel);
    const externalChatId = body.externalChatId ?? latestChat?.externalChatId ?? user.externalUserId;
    const chatId = body.chatId ?? sessionUseCases.getLatestChatId(user.principalId) ?? user.id;

    const res = await sessionUseCases.importLocalSession({
      channel: user.channel,
      externalChatId,
      ownerPrincipalId: user.principalId,
      chatId,
      userId: user.id,
      currentThreadId: 0,
      isPrivateChat: true,
      allowMultipleInChat: user.channel !== "telegram",
      runtimeId: body.runtimeId,
      acpSessionId: body.acpSessionId,
      workspacePath: body.workspacePath,
      title: body.title ?? undefined,
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({
      ok: true,
      session: res.record,
      alreadyImported: res.alreadyImported,
    });
  });

  route.post("/sessions", async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, CreateSessionBodySchema);
    const runtimeId = body.runtimeId || config.runtimes.defaultRuntime;
    const workspacePath = body.workspacePath || config.workspaces.defaultWorkspace;
    if (body.chatId !== undefined && body.chatId !== user.id) {
      return c.json({ ok: false, error: "Forbidden: cannot create session for another user chat" }, 403);
    }
    if (body.externalChatId !== undefined && body.externalChatId !== user.externalUserId) {
      return c.json({ ok: false, error: "Forbidden: cannot create session for another user chat" }, 403);
    }

    const latestChat = sessionUseCases.getLatestExternalChatId(user.principalId, user.channel);
    const externalChatId = body.externalChatId ?? latestChat?.externalChatId ?? user.externalUserId;
    const chatId = body.chatId ?? sessionUseCases.getLatestChatId(user.principalId) ?? user.id;

    const res = await sessionUseCases.createIsolatedSession({
      channel: user.channel,
      externalChatId,
      ownerPrincipalId: user.principalId,
      chatId,
      userId: user.id,
      currentThreadId: 0,
      isPrivateChat: true,
      allowMultipleInChat: user.channel !== "telegram",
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
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, PatchSessionBodySchema);

    let view = await sessionUseCases.getSessionState(session.id);
    if (body.customTitle !== undefined) {
      view = await sessionUseCases.renameSession(session.id, body.customTitle);
    }
    if (body.setActive) {
      sessionUseCases.setActiveSession(user.principalId, session.id);
    }
    return c.json({ ok: true, view });
  });

  route.delete("/sessions/:id", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    await sessionUseCases.archiveSession(session.id);
    return c.json({ ok: true });
  });

  route.get("/sessions/:id/state", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const connect = c.req.query("connect") === "1";
    const view = await sessionUseCases.getSessionState(session.id, { connect });
    return c.json({ view });
  });

  route.post("/sessions/:id/config", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, UpdateConfigBodySchema);
    const res = await sessionUseCases.updateConfig(session.id, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view });
  });

  route.get("/sessions/:id/metrics", (c) => {
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), c.get("user").principalId);
    c.header("Cache-Control", "no-store");
    if (!deps.sessionMetrics) return c.json({ error: "Metrics unavailable" }, 503);
    return c.json(deps.sessionMetrics.read(session.id));
  });

  route.get("/sessions/:id/project-config", async (c) => {
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), c.get("user").principalId);
    c.header("Cache-Control", "no-store");
    const result = await sessionUseCases.projectConfig(session.id);
    return result.ok ? c.json(result.report) : c.json({ error: result.error }, 400);
  });

  route.post("/sessions/:id/project-config", async (c) => {
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), c.get("user").principalId);
    const change = await parseJsonBody(c, z.object({
      id: z.string().regex(/^[0-9a-f]{64}$/), enabled: z.boolean(),
    }).strict());
    const result = await sessionUseCases.projectConfig(session.id, change);
    return result.ok ? c.json(result.report) : c.json({ error: result.error }, 409);
  });

  route.post("/sessions/:id/quota/refresh", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const { view } = await sessionUseCases.refreshQuota(session.id);
    return c.json({ ok: true, view });
  });

  route.post("/sessions/:id/reconnect", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const { view } = await sessionUseCases.reconnectSession(session.id);
    return c.json({ ok: true, view });
  });

  route.post("/sessions/:id/compact", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseOptionalJsonBody(c, CompactSessionBodySchema);
    const res = await sessionUseCases.compactSession(session.id, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view });
  });

  route.post("/sessions/:id/rewind", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseOptionalJsonBody(c, RewindSessionBodySchema);
    const res = await sessionUseCases.rewindSession(session.id, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view, detail: res.detail });
  });

  route.post("/sessions/:id/fork", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseOptionalJsonBody(c, ForkSessionBodySchema);
    const res = await sessionUseCases.forkSession(session.id, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({
      ok: true,
      session: res.record,
      view: res.view,
      topicCreated: res.topicCreated,
      ...(res.openError ? { openError: res.openError } : {}),
    });
  });

  route.get("/sessions/:id/goal", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const res = await sessionUseCases.getThreadGoal(session.id);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, goal: res.goal, view: res.view });
  });

  route.post("/sessions/:id/goal", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, ThreadGoalBodySchema);
    if (body.clear) {
      const res = await sessionUseCases.clearThreadGoal(session.id);
      if (!res.ok) return c.json({ ok: false, error: res.error }, 400);
      return c.json({ ok: true, cleared: res.cleared, goal: null, view: res.view });
    }
    const res = await sessionUseCases.setThreadGoal(session.id, {
      objective: body.objective!,
      status: body.status,
      tokenBudget: body.tokenBudget,
    });
    if (!res.ok) return c.json({ ok: false, error: res.error }, 400);
    return c.json({ ok: true, goal: res.goal, view: res.view });
  });

  route.post("/sessions/:id/review", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseOptionalJsonBody(c, StartReviewBodySchema);
    const res = await sessionUseCases.startCodeReview(
      session.id,
      body.target ?? { type: "uncommittedChanges" },
    );
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view, detail: res.detail });
  });

  route.post("/sessions/:id/stop", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (turnUseCases) {
      await turnUseCases.cancelTurn(session.id);
    }
    return c.json({ ok: true });
  });

  route.post("/sessions/:id/transcribe", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, TranscribeAudioBodySchema);
    if (!turnUseCases?.transcribeSessionAudio) {
      return c.json({ ok: false, error: "Transcribe service unavailable" }, 503);
    }
    const res = await turnUseCases.transcribeSessionAudio({
      sessionId: session.id,
      attachmentId: body.attachmentId,
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, text: res.text });
  });

  route.post("/sessions/:id/prompt", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, SendPromptBodySchema);
    if (!turnUseCases) {
      return c.json({ ok: false, error: "Turn service unavailable" }, 503);
    }

    sessionUseCases.setActiveSession(user.principalId, session.id);
    const res = await turnUseCases.submitPrompt({
      channel: session.channel,
      externalChatId: session.externalChatId,
      inboundExternalThreadId: session.externalThreadId,
      chatId: session.chatId,
      inboundThreadId: session.threadId,
      sessionId: session.id,
      promptText: (body.prompt ?? "").trim(),
      attachmentIds: body.attachmentIds,
      audioFallbackText: body.audioFallbackText,
      requestId: body.requestId,
      whenBusy: body.whenBusy ?? "follow_up",
    });

    if (res.status === "rejected") {
      const statusCode =
        res.reason === "draining"
          ? 503
          : res.reason === "busy"
            ? 409
            : res.reason === "invalid_attachment"
              ? 400
              : 404;
      return c.json({ ok: false, error: res.message }, statusCode);
    }

    if (res.status === "steered") {
      return c.json(
        {
          ok: true,
          accepted: true,
          status: "steered" as const,
          queued: false,
          steeredInPlace: true,
          deduplicated: Boolean(res.deduplicated),
        },
        202,
      );
    }

    if (res.status === "queued") {
      return c.json(
        {
          ok: true,
          accepted: true,
          status: "queued" as const,
          queued: true,
          item: res.item,
          position: res.position,
          deduplicated: res.deduplicated,
          interruptedCurrent: Boolean(res.interruptedCurrent),
        },
        202,
      );
    }

    return c.json(
      {
        ok: true,
        accepted: true,
        status: "started" as const,
        queued: false,
        deduplicated: Boolean(res.deduplicated),
      },
      202,
    );
  });

  route.get("/sessions/:id/queue", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const items = turnUseCases?.listQueuedPrompts(session.id) ?? [];
    return c.json({ items });
  });

  route.delete("/sessions/:id/queue", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!turnUseCases) {
      return c.json({ ok: false, error: "Turn service unavailable" }, 503);
    }
    const cleared = turnUseCases.clearQueuedPrompts(session.id);
    const items = turnUseCases.listQueuedPrompts(session.id);
    return c.json({ ok: true, cleared, items });
  });

  route.delete("/sessions/:id/queue/:queueId", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!turnUseCases) {
      return c.json({ ok: false, error: "Turn service unavailable" }, 503);
    }
    const queueId = c.req.param("queueId");
    const deleted = turnUseCases.cancelQueuedPrompt(session.id, queueId);
    const items = turnUseCases.listQueuedPrompts(session.id);
    return c.json({ ok: true, deleted, items });
  });

  route.post("/sessions/:id/queue/:queueId/steer", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!turnUseCases) {
      return c.json({ ok: false, error: "Turn service unavailable" }, 503);
    }
    const queueId = c.req.param("queueId");
    const promoted = await turnUseCases.promoteQueuedPrompt(session.id, queueId);
    if (!promoted.ok) {
      return c.json({ ok: false, error: "Queued prompt not found" }, 404);
    }
    const items = turnUseCases.listQueuedPrompts(session.id);
    return c.json({ ok: true, item: promoted.item, items });
  });

  route.get("/sessions/:id/permissions", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const permissions = permissionUseCases?.listPendingForSession(session.id, user.principalId) ?? [];
    return c.json({ permissions });
  });

  route.post("/sessions/:id/permissions/:token", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const body = await parseJsonBody(c, RespondPermissionBodySchema);
    if (!permissionUseCases) {
      return c.json({ ok: false, error: "Permission service unavailable" }, 503);
    }
    const res = permissionUseCases.respondToPermission(
      session.id,
      c.req.param("token"),
      body,
      user.principalId,
    );
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }
    return c.json({ ok: true, statusText: res.statusText });
  });

  route.get("/sessions/:id/auth/flow", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const flow = sessionUseCases.getAuthFlow?.(session.id) ?? null;
    return c.json({ flow });
  });

  route.get("/sessions/:id/auth/status", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const status = (await sessionUseCases.checkRemoteAuthStatus?.(session.id)) ?? null;
    return c.json({ status });
  });

  route.post("/sessions/:id/auth/start", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!sessionUseCases.startRemoteAuth) {
      return c.json({ ok: false, error: "Remote auth unavailable" }, 503);
    }
    const body = await parseOptionalJsonBody(c, StartRemoteAuthBodySchema);
    const res = await sessionUseCases.startRemoteAuth(session.id, {
      methodId: body.methodId,
      logoutFirst: body.logoutFirst,
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, flow: res.flow });
  });

  route.post("/sessions/:id/auth/code", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!sessionUseCases.submitRemoteAuthCode) {
      return c.json({ ok: false, error: "Remote auth unavailable" }, 503);
    }
    const body = await parseJsonBody(c, SubmitRemoteAuthCodeBodySchema);
    const res = await sessionUseCases.submitRemoteAuthCode(session.id, body.code);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, flow: res.flow });
  });

  route.post("/sessions/:id/auth/cancel", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const cancelled = (await sessionUseCases.cancelRemoteAuth?.(session.id)) ?? false;
    return c.json({ ok: true, cancelled });
  });

  route.post("/sessions/:id/logout", async (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    if (!sessionUseCases.logoutSession) {
      return c.json({ ok: false, error: "Logout unavailable" }, 503);
    }
    const res = await sessionUseCases.logoutSession(session.id);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }
    return c.json({ ok: true, view: res.view });
  });

  return route;
}
