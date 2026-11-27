import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, RawApi } from "grammy";
import { SessionManager } from "../src/acp/session-manager";
import { AppEventBus, type AppEvent } from "../src/application/event-bus";
import { SessionService } from "../src/application/session-service";
import { TurnService } from "../src/application/turn-service";
import { AppConfigSchema } from "../src/config/schema";
import { NotificationBus } from "../src/notifications/event-bus";
import { AppHttpServer } from "../src/server/app";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import { PanelManager } from "../src/telegram/status-card";
import { ActiveTurnRegistry } from "../src/telegram/stream-session";

function signInitData(botToken: string, userId: number): string {
  const params = new URLSearchParams();
  params.set("auth_date", String(Math.floor(Date.now() / 1000)));
  params.set("user", JSON.stringify({ id: userId, first_name: "Owner" }));
  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
  const key = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", key).update(pairs.join("\n")).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

describe("Hono AppHttpServer endpoints", () => {
  test("serves health, auth-guarded APIs, Zod validation, mutations, eventBus, workspace files, and webhook secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-webapp-api-"));
    const ws = join(dir, "repo");
    const dist = join(dir, "dist");
    mkdirSync(ws);
    mkdirSync(dist);
    writeFileSync(join(ws, "README.md"), "# Hello Repo\n");
    writeFileSync(join(dist, "index.html"), "<html><body>Mock Mini App</body></html>");

    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const botToken = "999999:test-webapp-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [42] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
      notifications: { webhook: { enabled: false, secret: "super-secret" } },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const session = repo.createSessionRecord({
      chatId: 42,
      threadId: 101,
      runtimeId: "antigravity-cli",
      workspaceRoot: ws,
      title: "[Antigravity · repo]",
    });
    const turn = repo.saveTurnRecord({
      sessionId: session.id,
      userPrompt: "Analyze",
      answerMarkdown: "# Analysis\n\nLooks great.",
      thoughtText: "Checking...",
      tools: [{ id: "t1", title: "read_file", status: "completed" }],
      plan: [],
      modelLabel: "Gemini 4 Neon",
      thinkingLabel: "High",
      modeLabel: "Default",
      phase: "done",
      elapsedSec: 5,
    });

    const sm = new SessionManager(config, repo);
    const fakeApi = {} as Api<RawApi>;
    const panelManager = new PanelManager(fakeApi, config, repo, sm);
    const turnRegistry = new ActiveTurnRegistry();
    const eventBus = new AppEventBus();
    const emitted: AppEvent[] = [];
    eventBus.on((ev) => emitted.push(ev));

    const notificationBus = new NotificationBus(fakeApi, config, repo);
    const sessionService = new SessionService({
      config,
      repo,
      sessionManager: sm,
      panelManager,
      eventBus,
    });
    const turnService = new TurnService({
      botApi: fakeApi,
      config,
      repo,
      sessionManager: sm,
      panelManager,
      turnRegistry,
      eventBus,
    });

    const server = new AppHttpServer({
      config,
      repo,
      sessionService,
      turnService,
      eventBus,
      notificationBus,
      botApi: fakeApi,
      distDir: dist,
    });
    server.start();

    try {
      const base = `http://127.0.0.1:${server.port}`;

      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, service: "tele_bot_webapp", hasDist: true });

      const unauth = await fetch(`${base}/api/bootstrap`);
      expect(unauth.status).toBe(401);

      const authHeaders = { "x-telegram-init-data": signInitData(botToken, 42) };
      const jsonHeaders = { ...authHeaders, "content-type": "application/json" };

      const boot = await fetch(`${base}/api/bootstrap`, { headers: authHeaders });
      expect(boot.status).toBe(200);
      const bootJson = (await boot.json()) as { sessions: Array<{ id: string }> };
      expect(bootJson.sessions[0].id).toBe(session.id);

      const turnsRes = await fetch(`${base}/api/sessions/${session.id}/turns`, {
        headers: authHeaders,
      });
      expect(turnsRes.status).toBe(200);
      const turnsJson = (await turnsRes.json()) as { turns: Array<{ id: string }> };
      expect(turnsJson.turns[0].id).toBe(turn.id);

      const turnDetailRes = await fetch(`${base}/api/turns/${turn.id}`, { headers: authHeaders });
      expect(turnDetailRes.status).toBe(200);

      const filesRes = await fetch(`${base}/api/sessions/${session.id}/files`, {
        headers: authHeaders,
      });
      expect(filesRes.status).toBe(200);
      const filesJson = (await filesRes.json()) as { entries: Array<{ name: string }> };
      expect(filesJson.entries.some((e) => e.name === "README.md")).toBe(true);

      const traversalRes = await fetch(
        `${base}/api/sessions/${session.id}/file?path=../../etc/passwd`,
        { headers: authHeaders },
      );
      expect(traversalRes.status).toBe(403);

      // Zod validation rejects malformed PATCH & POST bodies with 400
      const invalidPatch = await fetch(`${base}/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ customTitle: 12345 }),
      });
      expect(invalidPatch.status).toBe(400);

      const invalidPrompt = await fetch(`${base}/api/sessions/${session.id}/prompt`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ prompt: "   " }),
      });
      expect(invalidPrompt.status).toBe(400);

      // PATCH /api/sessions/:id rename + AppEventBus emission
      const renameRes = await fetch(`${base}/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ customTitle: "Renamed By Test" }),
      });
      expect(renameRes.status).toBe(200);
      const renameJson = (await renameRes.json()) as {
        ok: boolean;
        view: { record: { customTitle: string | null } };
      };
      expect(renameJson.ok).toBe(true);
      expect(renameJson.view.record.customTitle).toBe("Renamed By Test");
      expect(emitted.some((e) => e.type === "session.updated" && e.sessionId === session.id)).toBe(
        true,
      );

      // POST /api/sessions/:id/config approvalMode update
      const configRes = await fetch(`${base}/api/sessions/${session.id}/config`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ approvalMode: "auto_readonly", showThinking: true }),
      });
      expect(configRes.status).toBe(200);
      const configJson = (await configRes.json()) as {
        ok: boolean;
        view: { record: { approvalMode: string; showThinking: boolean } };
      };
      expect(configJson.view.record.approvalMode).toBe("auto_readonly");
      expect(configJson.view.record.showThinking).toBe(true);

      // POST /webhook/notify secret enforcement
      const badWebhook = await fetch(`${base}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "wrong" },
        body: JSON.stringify({ sessionId: session.id, message: "hello" }),
      });
      expect(badWebhook.status).toBe(401);

      const badWebhookBody = await fetch(`${base}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "super-secret" },
        body: JSON.stringify({ message: "missing target" }),
      });
      expect(badWebhookBody.status).toBe(400);

      const okWebhook = await fetch(`${base}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "super-secret" },
        body: JSON.stringify({ sessionId: session.id, title: "CI", message: "All green" }),
      });
      expect(okWebhook.status).toBe(200);

      // DELETE /api/sessions/:id archives session -> subsequent GET state returns 404
      const delRes = await fetch(`${base}/api/sessions/${session.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);

      const afterArchive = await fetch(`${base}/api/sessions/${session.id}/state`, {
        headers: authHeaders,
      });
      expect(afterArchive.status).toBe(404);
    } finally {
      server.stop();
      eventBus.clear();
      await sm.disposeAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
