import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, RawApi } from "grammy";
import { SessionManager } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import { PanelManager } from "../src/telegram/status-card";
import { ActiveTurnRegistry } from "../src/telegram/stream-session";
import { WebAppServer } from "../src/webapp/server";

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

describe("WebAppServer HTTP endpoints", () => {
  test("serves health, auth-guarded bootstrap, turns, and workspace files", async () => {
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

    const server = new WebAppServer({
      config,
      repo,
      sessionManager: sm,
      panelManager,
      turnRegistry,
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

      const headers = { "x-telegram-init-data": signInitData(botToken, 42) };
      const boot = await fetch(`${base}/api/bootstrap`, { headers });
      expect(boot.status).toBe(200);
      const bootJson = (await boot.json()) as { sessions: Array<{ id: string }> };
      expect(bootJson.sessions[0].id).toBe(session.id);

      const turnsRes = await fetch(`${base}/api/sessions/${session.id}/turns`, { headers });
      expect(turnsRes.status).toBe(200);
      const turnsJson = (await turnsRes.json()) as { turns: Array<{ id: string }> };
      expect(turnsJson.turns[0].id).toBe(turn.id);

      const turnDetailRes = await fetch(`${base}/api/turns/${turn.id}`, { headers });
      expect(turnDetailRes.status).toBe(200);

      const filesRes = await fetch(`${base}/api/sessions/${session.id}/files`, { headers });
      expect(filesRes.status).toBe(200);
      const filesJson = (await filesRes.json()) as { entries: Array<{ name: string }> };
      expect(filesJson.entries.some((e) => e.name === "README.md")).toBe(true);

      const traversalRes = await fetch(
        `${base}/api/sessions/${session.id}/file?path=../../etc/passwd`,
        { headers },
      );
      expect(traversalRes.status).toBe(403);
    } finally {
      server.stop();
      await sm.disposeAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
