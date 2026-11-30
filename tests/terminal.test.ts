import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { buildSanitizedTerminalEnv } from "../src/adapters/bun-terminal.adapter";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema } from "../src/config/schema";
import type { TerminalServerMessage } from "../src/shared/contracts";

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

describe("Workspace PTY Terminal (/ws/terminal)", () => {
  test("spawns isolated PTY in session workspace, streams output, restarts cleanly, and enforces user ownership", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-terminal-"));
    const ws = realpathSync(join(dir));
    const repoDir = join(ws, "workspace-a");
    const dist = join(ws, "dist");
    mkdirSync(repoDir);
    mkdirSync(dist);
    writeFileSync(join(dist, "index.html"), "<html><body>MiniApp</body></html>");

    const ownerId = 1001;
    const otherUserId = 2002;
    const botToken = "666666:test-terminal-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [ownerId, otherUserId], renderMermaidDiagrams: false },
      workspaces: { defaultWorkspace: repoDir, allowedRoots: [repoDir] },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "", enableTerminal: true },
    });
    config.webapp.port = 0;

    const bot = new Bot(botToken);
    bot.api.config.use(async () => ({ ok: true, result: { message_id: 1 } }) as any);

    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
      distDir: dist,
    });

    const session = container.repo.createSessionRecord({
      chatId: ownerId,
      ownerUserId: ownerId,
      threadId: 12,
      runtimeId: "antigravity-cli",
      workspaceRoot: repoDir,
      title: "[Antigravity · workspace-a]",
    });

    const port = container.startHttpOnly();
    const httpBase = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;
    const ownerInit = encodeURIComponent(signInitData(botToken, ownerId));
    const otherInit = encodeURIComponent(signInitData(botToken, otherUserId));

    try {
      // 1. Cross-user HTTP upgrade attempt must be rejected with 403
      const forbiddenUpgrade = await fetch(
        `${httpBase}/ws/terminal?sessionId=${session.id}&initData=${otherInit}`,
      );
      expect(forbiddenUpgrade.status).toBe(403);

      // 2. Owner connects via WebSocket, receives `ready`, runs a command in repoDir, and sees output
      const messages: TerminalServerMessage[] = [];
      let allOutput = "";

      const wsClient = await new Promise<WebSocket>((resolve, reject) => {
        const client = new WebSocket(
          `${wsBase}/ws/terminal?sessionId=${session.id}&initData=${ownerInit}&cols=100&rows=30`,
        );
        const t = setTimeout(() => reject(new Error("WS terminal connect timeout")), 4000);
        client.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as TerminalServerMessage;
          messages.push(parsed);
          if (parsed.type === "output") {
            allOutput += parsed.data;
          }
          if (parsed.type === "ready") {
            clearTimeout(t);
            resolve(client);
          }
        };
        client.onerror = () => {
          clearTimeout(t);
          reject(new Error("WS terminal error"));
        };
      });

      const readyMsg = messages.find((m) => m.type === "ready");
      expect(readyMsg?.type).toBe("ready");
      if (readyMsg?.type === "ready") {
        expect(readyMsg.cwd).toBe(repoDir);
      }

      wsClient.send(JSON.stringify({ type: "input", data: "echo PTY_OK_TOKEN && pwd\n" }));

      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (allOutput.includes("PTY_OK_TOKEN") && allOutput.includes("workspace-a")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(allOutput).toContain("PTY_OK_TOKEN");
      expect(allOutput).toContain("workspace-a");

      // Test restart
      const readyCountBefore = messages.filter((m) => m.type === "ready").length;
      wsClient.send(JSON.stringify({ type: "restart" }));
      const restartDeadline = Date.now() + 3000;
      while (Date.now() < restartDeadline) {
        if (messages.filter((m) => m.type === "ready").length > readyCountBefore) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(messages.filter((m) => m.type === "ready").length).toBeGreaterThan(readyCountBefore);

      wsClient.close();

      // 3. Disabled config returns 503 before upgrade
      container.config.webapp.enableTerminal = false;
      const disabledRes = await fetch(
        `${httpBase}/ws/terminal?sessionId=${session.id}&initData=${ownerInit}`,
      );
      expect(disabledRes.status).toBe(503);
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sanitized PTY env drops gateway secrets and keeps runtime API keys", () => {
    const sanitized = buildSanitizedTerminalEnv({
      PATH: "/usr/bin",
      SHELL: "/bin/bash",
      TELEGRAM_BOT_TOKEN: "bot-secret",
      TELE_BOT_WEBHOOK_SECRET: "hook-secret",
      TUNNEL_TOKEN: "tunnel-secret",
      TELE_BOT_WEBAPP_URL: "https://agent.example.com",
      OPENAI_API_KEY: "openai-keep",
      ANTHROPIC_API_KEY: "anthropic-keep",
      CURSOR_API_KEY: "cursor-keep",
    });
    expect(sanitized.TERM).toBe("xterm-256color");
    expect(sanitized.COLORTERM).toBe("truecolor");
    expect(sanitized.OPENAI_API_KEY).toBe("openai-keep");
    expect(sanitized.ANTHROPIC_API_KEY).toBe("anthropic-keep");
    expect(sanitized.CURSOR_API_KEY).toBe("cursor-keep");
    expect(sanitized).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
    expect(sanitized).not.toHaveProperty("TELE_BOT_WEBHOOK_SECRET");
    expect(sanitized).not.toHaveProperty("TUNNEL_TOKEN");
    expect(sanitized).not.toHaveProperty("TELE_BOT_WEBAPP_URL");
  });
});
