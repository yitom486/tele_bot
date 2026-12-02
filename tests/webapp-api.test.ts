import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema } from "../src/config/schema";
import {
  BOOTSTRAP_TOOL_DETAIL_MAX_CHARS,
  INITIAL_BOOTSTRAP_TURN_LIMIT,
  compactTurnForBootstrap,
} from "../src/application/session-service";
import { readWorkspaceFile } from "../src/webapp/workspace-fs";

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

    const botToken = "999999:test-webapp-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [42] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
      notifications: { webhook: { enabled: false, secret: "super-secret" } },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const bot = new Bot(botToken);
    bot.api.config.use(async (_prev, method, payload) => {
      return { ok: true, result: method === "getChat" ? { id: 42, type: "private" } : { message_id: 1, ...((payload as object) ?? {}) } } as any;
    });

    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
      distDir: dist,
    });

    const session = container.repo.createSessionRecord({
      chatId: 42,
      threadId: 101,
      runtimeId: "antigravity-cli",
      workspaceRoot: ws,
      title: "[Antigravity · repo]",
    });
    const turn = container.repo.saveTurnRecord({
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

    const emitted: unknown[] = [];
    container.eventBus.on((ev) => emitted.push(ev));
    const port = container.startHttpOnly();

    try {
      const base = `http://127.0.0.1:${port}`;

      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        ok: true,
        service: "tele_bot_webapp",
        hasDist: true,
        draining: false,
        activeTurns: 0,
      });

      const unauth = await fetch(`${base}/api/bootstrap`);
      expect(unauth.status).toBe(401);

      const authHeaders = { "x-telegram-init-data": signInitData(botToken, 42) };
      const jsonHeaders = { ...authHeaders, "content-type": "application/json" };

      const boot = await fetch(`${base}/api/bootstrap?sessionId=${session.id}`, {
        headers: { ...authHeaders, "accept-encoding": "gzip" },
      });
      expect(boot.status).toBe(200);
      const bootJson = (await boot.json()) as {
        sessions: Array<{ id: string }>;
        initialSessionId?: string | null;
        initialSessionState?: { record: { id: string } } | null;
        initialTurns?: Array<{ id: string }>;
      };
      expect(bootJson.sessions[0].id).toBe(session.id);
      expect(bootJson.initialSessionId).toBe(session.id);
      expect(bootJson.initialSessionState?.record.id).toBe(session.id);
      expect(bootJson.initialTurns?.[0]?.id).toBe(turn.id);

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
      expect(
        emitted.some(
          (e: any) => e.type === "session.updated" && e.sessionId === session.id,
        ),
      ).toBe(true);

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
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("browses allowed workspace directories safely, filters symlink escapes, and persists pinned/recent workspaces in SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-ws-browse-"));
    const rootDir = join(dir, "home");
    const outsideDir = join(dir, "outside");
    const projA = join(rootDir, "projects", "alpha-app");
    const projB = join(rootDir, "projects", "beta-lib");
    const hiddenDir = join(rootDir, ".secret");
    mkdirSync(join(projA, ".git"), { recursive: true });
    mkdirSync(projB, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(rootDir, "escape-link"));

    const botToken = "888888:test-browse-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [77] },
      workspaces: {
        defaultWorkspace: projA,
        allowedRoots: [rootDir],
        allowCustomPaths: true,
      },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const bot = new Bot(botToken);
    const container = createAppContainer({
      config,
      bot,
      dbPath: ":memory:",
      distDir: dir,
    });
    container.httpServer.start();
    const base = `http://127.0.0.1:${container.httpServer.port}`;
    const initData = signInitData(botToken, 77);
    const authHeaders = { "x-telegram-init-data": initData };
    const jsonHeaders = { ...authHeaders, "content-type": "application/json" };

    try {
      // 1. Browse root -> omits hidden dirs & escaping symlinks, parentPath is null at root boundary
      const rootRes = await fetch(`${base}/api/workspaces/browse`, { headers: authHeaders });
      expect(rootRes.status).toBe(200);
      const rootJson = (await rootRes.json()) as {
        currentPath: string;
        parentPath: string | null;
        entries: Array<{ name: string; path: string; isGitRepo?: boolean }>;
      };
      expect(rootJson.currentPath).toBe(realpathSync(rootDir));
      expect(rootJson.parentPath).toBeNull();
      expect(rootJson.entries.map((e) => e.name)).toEqual(["projects"]);

      // 2. Drill down into projects -> detects git repo and allows navigating up to parentPath
      const subRes = await fetch(
        `${base}/api/workspaces/browse?path=${encodeURIComponent(join(rootDir, "projects"))}`,
        { headers: authHeaders },
      );
      expect(subRes.status).toBe(200);
      const subJson = (await subRes.json()) as {
        parentPath: string | null;
        entries: Array<{ name: string; path: string; isGitRepo?: boolean }>;
      };
      expect(subJson.parentPath).toBe(realpathSync(rootDir));
      expect(subJson.entries).toEqual([
        { name: "alpha-app", path: realpathSync(projA), isGitRepo: true },
        { name: "beta-lib", path: realpathSync(projB), isGitRepo: false },
      ]);

      // 3. Attempting to browse outside root or through escaping symlink returns 403
      const escRes = await fetch(
        `${base}/api/workspaces/browse?path=${encodeURIComponent(outsideDir)}`,
        { headers: authHeaders },
      );
      expect(escRes.status).toBe(403);

      const symEscRes = await fetch(
        `${base}/api/workspaces/browse?path=${encodeURIComponent(join(rootDir, "escape-link"))}`,
        { headers: authHeaders },
      );
      expect(symEscRes.status).toBe(403);

      // 4. Create a session in projB (populates recentWorkspaces) and pin projA -> bootstrap reflects both
      container.repo.createSessionRecord({
        chatId: 77,
        ownerUserId: 77,
        threadId: 0,
        runtimeId: "antigravity-cli",
        workspaceRoot: realpathSync(projB),
        title: "Beta Session",
      });

      const pinRes = await fetch(`${base}/api/workspaces/pins`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ path: realpathSync(projA), pinned: true }),
      });
      expect(pinRes.status).toBe(200);
      const pinJson = (await pinRes.json()) as {
        ok: boolean;
        pinnedWorkspaces: string[];
        recentWorkspaces: Array<{ path: string; label: string; pinned?: boolean }>;
      };
      expect(pinJson.ok).toBe(true);
      expect(pinJson.pinnedWorkspaces).toEqual([realpathSync(projA)]);
      expect(pinJson.recentWorkspaces.map((w) => w.path)).toEqual([
        realpathSync(projA),
        realpathSync(projB),
      ]);
      expect(pinJson.recentWorkspaces[0].pinned).toBe(true);

      // Verify /api/bootstrap exposes pinned + recent workspaces
      const bootRes = await fetch(`${base}/api/bootstrap`, { headers: authHeaders });
      expect(bootRes.status).toBe(200);
      const bootJson = (await bootRes.json()) as {
        workspaces: {
          pinnedWorkspaces?: string[];
          recentWorkspaces?: Array<{ path: string; pinned?: boolean }>;
        };
      };
      expect(bootJson.workspaces.pinnedWorkspaces).toEqual([realpathSync(projA)]);
      expect(bootJson.workspaces.recentWorkspaces?.map((w) => w.path)).toEqual([
        realpathSync(projA),
        realpathSync(projB),
      ]);

      // Unpin projA -> only recent projB remains
      const unpinRes = await fetch(`${base}/api/workspaces/pins`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ path: realpathSync(projA), pinned: false }),
      });
      expect(unpinRes.status).toBe(200);
      const unpinJson = (await unpinRes.json()) as { pinnedWorkspaces: string[] };
      expect(unpinJson.pinnedWorkspaces).toEqual([]);
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces fail-closed webhook without secret, bounded file reads, and 413 attachment bodyLimit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-hardening-"));
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    const bigText = "A".repeat(300 * 1024);
    writeFileSync(join(ws, "big.txt"), bigText);

    const limited = await readWorkspaceFile(ws, "big.txt", 256 * 1024);
    expect(limited.truncated).toBe(true);
    expect(limited.isBinary).toBe(false);
    expect(limited.size).toBe(300 * 1024);
    expect(Buffer.byteLength(limited.content, "utf8")).toBe(256 * 1024);

    const botToken = "777777:test-hardening-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [55] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
      notifications: { webhook: { enabled: false } },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const bot = new Bot(botToken);
    const container = createAppContainer({
      config,
      bot,
      dbPath: ":memory:",
      distDir: dir,
    });
    const session = container.repo.createSessionRecord({
      chatId: 55,
      ownerUserId: 55,
      threadId: 0,
      runtimeId: "antigravity-cli",
      workspaceRoot: ws,
      title: "Hardening",
    });
    const port = container.startHttpOnly();

    try {
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = { "x-telegram-init-data": signInitData(botToken, 55) };

      // 1. /webhook/notify without configured secret fails closed with 401 (both missing and guessed headers)
      const whRes = await fetch(`${base}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: session.id, message: "ping" }),
      });
      expect(whRes.status).toBe(401);

      const whGuessed = await fetch(`${base}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "anything" },
        body: JSON.stringify({ sessionId: session.id, message: "ping" }),
      });
      expect(whGuessed.status).toBe(401);

      // 2. Oversized attachment upload body (> 27 MB) is rejected upfront with 413
      const oversized = new Uint8Array(28 * 1024 * 1024);
      const upRes = await fetch(`${base}/api/sessions/${session.id}/attachments`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/octet-stream",
        },
        body: oversized,
      });
      expect(upRes.status).toBe(413);
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses to browse when configured allowedRoots are all invalid, while empty allowedRoots still browses HOME", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-ws-roots-"));
    const ws = join(dir, "repo");
    mkdirSync(ws);
    const botToken = "222222:test-roots";
    const ownerId = 42;

    const missingCfg = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [ownerId] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [join(dir, "does-not-exist")], allowCustomPaths: true },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    missingCfg.webapp.port = 0;
    const bot = new Bot(botToken);
    bot.api.config.use(async () => ({ ok: true, result: { message_id: 1 } }) as any);
    const missingContainer = createAppContainer({
      config: missingCfg,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
    });
    const missingPort = missingContainer.startHttpOnly();
    const authHeaders = { "x-telegram-init-data": signInitData(botToken, ownerId) };
    try {
      const res = await fetch(`http://127.0.0.1:${missingPort}/api/workspaces/browse`, { headers: authHeaders });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/allowedRoots are missing or invalid/);
    } finally {
      await missingContainer.dispose();
    }

    const homeCfg = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [ownerId] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [], allowCustomPaths: true },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    homeCfg.webapp.port = 0;
    const homeContainer = createAppContainer({
      config: homeCfg,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
    });
    const homePort = homeContainer.startHttpOnly();
    try {
      const res = await fetch(`http://127.0.0.1:${homePort}/api/workspaces/browse`, { headers: authHeaders });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { currentPath: string; homePath: string };
      const realHome = realpathSync(homedir());
      expect(body.currentPath).toBe(realHome);
      expect(body.homePath).toBe(realHome);

      const bootstrapRes = await fetch(`http://127.0.0.1:${homePort}/api/bootstrap`, { headers: authHeaders });
      expect(bootstrapRes.status).toBe(200);
      const bootstrapBody = (await bootstrapRes.json()) as {
        workspaces: { homePath?: string; defaultBrowsePath?: string };
      };
      const defaultBrowsePath = bootstrapBody.workspaces.defaultBrowsePath;
      expect(defaultBrowsePath).toBeTruthy();
      expect(
        defaultBrowsePath === realHome || defaultBrowsePath!.startsWith(`${realHome}/`),
      ).toBe(true);

      const browseDefaultRes = await fetch(
        `http://127.0.0.1:${homePort}/api/workspaces/browse?path=${encodeURIComponent(defaultBrowsePath!)}`,
        { headers: authHeaders },
      );
      expect(browseDefaultRes.status).toBe(200);
    } finally {
      await homeContainer.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compactTurnForBootstrap truncates oversized tool details while preserving structure", () => {
    const hugeDetail = "x".repeat(BOOTSTRAP_TOOL_DETAIL_MAX_CHARS + 500);
    const turn = compactTurnForBootstrap({
      id: "turn-1",
      sessionId: "sess-1",
      userPrompt: "check files",
      answerMarkdown: "done",
      thoughtText: "thinking",
      toolsJson: JSON.stringify([
        { id: "t1", title: "small", status: "completed", detail: "short" },
        { id: "t2", title: "huge", status: "completed", detail: hugeDetail },
      ]),
      planJson: "[]",
      modelLabel: "m",
      thinkingLabel: "t",
      modeLabel: "code",
      phase: "done",
      elapsedSec: 1,
      errorMessage: null,
      createdAt: 1000,
    });
    expect(turn.answerMarkdown).toBe("done");
    expect(turn.thoughtText).toBe("thinking");
    const parsed = JSON.parse(turn.toolsJson) as Array<{ id: string; detail?: string }>;
    expect(parsed[0]?.detail).toBe("short");
    expect(parsed[1]?.detail?.startsWith("x".repeat(BOOTSTRAP_TOOL_DETAIL_MAX_CHARS))).toBe(true);
    expect(parsed[1]?.detail?.length).toBeLessThan(hugeDetail.length);
  });

  test("/api/bootstrap limits initialTurns to 8, sets initialHasMoreTurns, and includes queue/permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-boot-slim-"));
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const botToken = "123456:TEST_TOKEN";
    const ownerId = 42;
    const authHeaders = { "x-telegram-init-data": signInitData(botToken, ownerId) };
    const bot = new Bot(botToken);
    const cfg = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [ownerId] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws], allowCustomPaths: true },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    cfg.webapp.port = 0;
    const container = createAppContainer({
      config: cfg,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
    });
    const session = container.repo.createSessionRecord({
      chatId: ownerId,
      ownerUserId: ownerId,
      threadId: 101,
      runtimeId: "opencode",
      workspaceRoot: ws,
      title: "Slim Test",
    });
    for (let i = 1; i <= INITIAL_BOOTSTRAP_TURN_LIMIT + 3; i += 1) {
      container.repo.saveTurnRecord({
        sessionId: session.id,
        userPrompt: `prompt ${i}`,
        answerMarkdown: `answer ${i}`,
        thoughtText: "",
        tools: [],
        plan: [],
        modelLabel: "m",
        thinkingLabel: "t",
        modeLabel: "code",
        phase: "done",
        elapsedSec: 1,
      });
    }
    const port = container.startHttpOnly();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/bootstrap?sessionId=${session.id}`, {
        headers: authHeaders,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        initialSessionId: string;
        initialTurns: Array<{ id: string }>;
        initialHasMoreTurns: boolean;
        initialQueuedPrompts: unknown[];
        initialPendingPermissions: unknown[];
      };
      expect(body.initialSessionId).toBe(session.id);
      expect(body.initialTurns).toHaveLength(INITIAL_BOOTSTRAP_TURN_LIMIT);
      expect(body.initialHasMoreTurns).toBe(true);
      expect(Array.isArray(body.initialQueuedPrompts)).toBe(true);
      expect(Array.isArray(body.initialPendingPermissions)).toBe(true);
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
