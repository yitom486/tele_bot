import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema } from "../src/config/schema";
import { assertSafeChannelMountPath, createHttpApp } from "../src/server/app";
import type {
  ChannelAlert,
  ChannelCapabilities,
  ChannelTarget,
  PermissionPromptPayload,
  SessionRecord,
  TurnRecord,
  TurnSnapshot,
} from "../src/domain/models";
import type {
  ChannelPluginPort,
  ChannelPresenterPort,
  CreateTurnDeliveryParams,
  TurnChannelDeliveryPort,
  WebAuthProviderPort,
} from "../src/ports/outbound";
import type {
  BootstrapResponseDto,
  MermaidExportResponseDto,
  PendingPermissionDto,
  SessionSummaryDto,
  WebAppRealtimeEvent,
} from "../src/shared/contracts";
import { FakeAcpController } from "./integration/harness";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF3kAAAAASUVORK5CYII=";

describe("Multi-channel decoupling (headless WeCom mock channel without Telegram)", () => {
  test("runs full lifecycle with telegram.enabled=false, string principals, custom HTTP callback mount, and strict user isolation", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "tele-bot-wecom-e2e-"));
    const wsA = join(rootDir, "ws-alpha");
    const wsB = join(rootDir, "ws-beta");
    const distDir = join(rootDir, "dist");
    mkdirSync(wsA);
    mkdirSync(wsB);
    mkdirSync(distDir);
    writeFileSync(join(wsA, "README.md"), "# WeCom Workspace Alpha\n");
    writeFileSync(join(wsB, "README.md"), "# WeCom Workspace Beta\n");
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>MiniApp</body></html>");

    const deliveredTurns: Array<{ target: ChannelTarget; snapshot: TurnSnapshot; savedTurn: TurnRecord | null }> = [];
    const deliveredDocs: Array<{ target: ChannelTarget; fileName: string; size: number }> = [];
    const directMessages: Array<{ target: ChannelTarget; title?: string; message: string }> = [];
    const permissionCards: Array<{ sessionId: string; prompt: PermissionPromptPayload; resolved?: string }> = [];
    const alerts: Array<{ sessionId: string; alert: ChannelAlert }> = [];
    let pluginStarted = false;
    let pluginStopped = false;

    const wecomPresenter: ChannelPresenterPort = {
      channelId: "wecom",
      capabilities: {
        supportsTopics: false,
        supportsControlPanel: false,
        supportsStreamingDrafts: false,
        supportsDocuments: true,
        supportsInteractivePermissions: true,
      } satisfies ChannelCapabilities,
      async sendNotice() {},
      createTurnDelivery(params: CreateTurnDeliveryParams): TurnChannelDeliveryPort {
        return {
          async onFinish({ snapshot, savedTurn }) {
            deliveredTurns.push({ target: params.target, snapshot, savedTurn });
          },
        };
      },
      async presentPermissionPrompt(session: SessionRecord, prompt: PermissionPromptPayload) {
        const entry: { sessionId: string; prompt: PermissionPromptPayload; resolved?: string } = {
          sessionId: session.id,
          prompt,
        };
        permissionCards.push(entry);
        return {
          onResolved(statusText: string) {
            entry.resolved = statusText;
          },
        };
      },
      async sendSessionAlert(session: SessionRecord, alert: ChannelAlert) {
        alerts.push({ sessionId: session.id, alert });
      },
      async sendDirectMessage(params) {
        directMessages.push(params);
      },
      async sendDocument(params) {
        deliveredDocs.push({
          target: params.target,
          fileName: params.fileName,
          size: params.data.byteLength,
        });
        return { ok: true };
      },
    };

    const wecomAuthProvider: WebAuthProviderPort = {
      name: "wecom",
      authenticate(req: Request) {
        const url = new URL(req.url);
        const token = req.headers.get("x-wecom-user")?.trim() || url.searchParams.get("wecomUser")?.trim();
        if (!token) return null;
        if (token !== "zhangsan" && token !== "lisi") {
          return { ok: false, status: 403, error: "User not allowed" };
        }
        return {
          ok: true,
          user: {
            principalId: `wecom:${token}`,
            channel: "wecom",
            externalUserId: token,
            id: 0,
            displayName: token,
          },
        };
      },
    };

    const wecomPlugin: ChannelPluginPort = {
      channelId: "wecom",
      presenter: wecomPresenter,
      webAuthProvider: wecomAuthProvider,
      httpMount: {
        basePath: "/channels/wecom",
        fetch: (req) => {
          const url = new URL(req.url);
          const echostr = url.searchParams.get("echostr") ?? "ok";
          return new Response(`wecom:${echostr}`, { status: 200 });
        },
      },
      async start() {
        pluginStarted = true;
      },
      async stop() {
        pluginStopped = true;
      },
    };

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      media: { renderMermaidDiagrams: true, mermaidTheme: "dark" },
      workspaces: {
        defaultWorkspace: wsA,
        presets: { alpha: wsA, beta: wsB },
        allowedRoots: [rootDir],
      },
      session: {
        defaultApprovalMode: "ask",
      },
      notifications: {
        webhook: { enabled: false, secret: "wecom-hook-secret" },
      },
      webapp: {
        enabled: true,
        host: "127.0.0.1",
        port: 8788,
        allowedPrincipals: ["wecom:zhangsan", "wecom:lisi"],
      },
    });
    config.webapp.port = 0;

    const acp = new FakeAcpController();
    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      channels: [wecomPlugin],
      acpClientFactory: acp.createFactory(),
      distDir,
    });

    expect(container.bot).toBeUndefined();
    const port = container.startHttpOnly();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrlBase = `ws://127.0.0.1:${port}`;

    const fetchAs = (user: string, path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("x-wecom-user", user);
      if (init?.body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      return fetch(`${baseUrl}${path}`, { ...init, headers });
    };

    const connectWs = async (user: string) => {
      const events: WebAppRealtimeEvent[] = [];
      const waiters: Array<{
        predicate: (ev: WebAppRealtimeEvent) => boolean;
        resolve: (ev: WebAppRealtimeEvent) => void;
      }> = [];
      const ws = new WebSocket(`${wsUrlBase}/ws?wecomUser=${encodeURIComponent(user)}`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS connect timeout")), 3000);
        ws.onmessage = (msg) => {
          const parsed = JSON.parse(String(msg.data)) as WebAppRealtimeEvent;
          events.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].predicate(parsed)) {
              const w = waiters[i];
              waiters.splice(i, 1);
              w.resolve(parsed);
            }
          }
          if (parsed.type === "hello") {
            clearTimeout(timer);
            resolve();
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WS error"));
        };
      });
      return {
        events,
        waitForEvent: (predicate: (ev: WebAppRealtimeEvent) => boolean, timeoutMs = 4000) => {
          const hit = events.find(predicate);
          if (hit) return Promise.resolve(hit);
          return new Promise<WebAppRealtimeEvent>((resolve, reject) => {
            const entry = { predicate, resolve };
            waiters.push(entry);
            setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              reject(new Error("Timed out waiting for WS event"));
            }, timeoutMs);
          });
        },
        close: () => ws.close(),
      };
    };

    try {
      // 1. Custom WeCom HTTP callback mount works on AppHttpServer
      const cbRes = await fetch(`${baseUrl}/channels/wecom/callback?echostr=hello_wecom`);
      expect(cbRes.status).toBe(200);
      expect(await cbRes.text()).toBe("wecom:hello_wecom");

      // 2. Non-topic channel (WeCom) can create multiple isolated sessions for the same string chat without archiving the first
      const s1Res = await container.sessionService.createIsolatedSession({
        channel: "wecom",
        externalChatId: "wrOgQhAA_room1",
        ownerPrincipalId: "wecom:zhangsan",
        isPrivateChat: false,
        allowMultipleInChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: wsA,
      });
      expect(s1Res.ok).toBe(true);
      if (!s1Res.ok) throw new Error(s1Res.error);

      const s2Res = await fetchAs("zhangsan", "/api/sessions", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "opencode", workspacePath: wsB }),
      });
      expect(s2Res.status).toBe(200);
      const { session: s2 } = (await s2Res.json()) as { session: SessionSummaryDto };

      const bootZ = (await (await fetchAs("zhangsan", "/api/bootstrap")).json()) as BootstrapResponseDto;
      expect(bootZ.user.principalId).toBe("wecom:zhangsan");
      expect(bootZ.user.channel).toBe("wecom");
      expect(bootZ.sessions).toHaveLength(2);
      expect(bootZ.sessions.every((s) => s.channel === "wecom")).toBe(true);

      // Other WeCom user sees 0 sessions and gets 403 on zhangsan's session
      const bootL = (await (await fetchAs("lisi", "/api/bootstrap")).json()) as BootstrapResponseDto;
      expect(bootL.sessions).toHaveLength(0);
      expect((await fetchAs("lisi", `/api/sessions/${s1Res.record.id}/state`)).status).toBe(403);

      // 3. Full ACP turn with ask-mode permission prompt, WS streaming, output image, and channel delivery
      const wsZ = await connectWs("zhangsan");
      const wsL = await connectWs("lisi");

      acp.nextScript = {
        thoughtText: "Inspecting WeCom workspace...",
        toolCall: {
          id: "tc-wecom-1",
          title: "run_checks",
          kind: "execute",
          requirePermission: true,
        },
        answerChunks: ["# Done\n\n", "Verified on WeCom channel."],
        outputImage: { mimeType: "image/png", data: TINY_PNG_BASE64 },
      };

      const promptRes = await fetchAs("zhangsan", `/api/sessions/${s1Res.record.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Check repo" }),
      });
      expect(promptRes.status).toBe(202);

      const permEv = (await wsZ.waitForEvent(
        (ev) => ev.type === "permission_requested",
      )) as { type: "permission_requested"; payload: PendingPermissionDto };
      expect(permissionCards).toHaveLength(1);
      expect(permissionCards[0].prompt.token).toBe(permEv.payload.token);

      // lisi cannot resolve zhangsan's permission
      expect(
        (
          await fetchAs(
            "lisi",
            `/api/sessions/${s1Res.record.id}/permissions/${permEv.payload.token}`,
            { method: "POST", body: JSON.stringify({ optionId: "allow_once" }) },
          )
        ).status,
      ).toBe(403);

      const approveRes = await fetchAs(
        "zhangsan",
        `/api/sessions/${s1Res.record.id}/permissions/${permEv.payload.token}`,
        { method: "POST", body: JSON.stringify({ optionId: "allow_once" }) },
      );
      expect(approveRes.status).toBe(200);
      const approveJson = (await approveRes.json()) as { ok: boolean; statusText: string };
      expect(approveJson.statusText).toBe("已选择：允许本次");

      await wsZ.waitForEvent((ev) => ev.type === "turn_finished");
      expect(permissionCards[0].resolved).toBe("允许本次");
      expect(wsL.events.filter((e) => e.type !== "hello")).toHaveLength(0);

      expect(deliveredTurns).toHaveLength(1);
      expect(deliveredTurns[0].target.channel).toBe("wecom");
      expect(deliveredTurns[0].target.chatId).toBe("wrOgQhAA_room1");
      expect(deliveredTurns[0].snapshot.answerMarkdown).toBe("# Done\n\nVerified on WeCom channel.");
      expect(deliveredTurns[0].snapshot.outputImages).toHaveLength(1);
      expect(deliveredTurns[0].savedTurn?.phase).toBe("done");

      // 4. Mermaid export with deliverToChat routes to WeCom sendDocument
      const expRes = await fetchAs("zhangsan", "/api/export/mermaid", {
        method: "POST",
        body: JSON.stringify({
          format: "mmd",
          source: "flowchart LR\n  A-->B",
          fileName: "wecom-arch",
          sessionId: s1Res.record.id,
          deliverToChat: true,
        }),
      });
      expect(expRes.status).toBe(200);
      const expJson = (await expRes.json()) as MermaidExportResponseDto;
      expect(expJson.sentToChat).toBe(true);
      expect(deliveredDocs).toHaveLength(1);
      expect(deliveredDocs[0].fileName).toBe("wecom-arch.mmd");
      expect(deliveredDocs[0].target.chatId).toBe("wrOgQhAA_room1");

      // 5. External webhook routes to WeCom string chatId & session alert
      const whDirect = await fetch(`${baseUrl}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "wecom-hook-secret" },
        body: JSON.stringify({
          channel: "wecom",
          externalChatId: "wrOgQhAA_room1",
          title: "Build",
          message: "Passed",
        }),
      });
      expect(whDirect.status).toBe(200);
      expect(directMessages).toHaveLength(1);
      expect(directMessages[0].target.chatId).toBe("wrOgQhAA_room1");

      const whSession = await fetch(`${baseUrl}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "wecom-hook-secret" },
        body: JSON.stringify({
          sessionId: s2.id,
          title: "Notice",
          message: "Session alert",
        }),
      });
      expect(whSession.status).toBe(200);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].sessionId).toBe(s2.id);

      // 5b. Explicit unknown channel returns 503 instead of falling back to default channel
      const whUnknown = await fetch(`${baseUrl}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "wecom-hook-secret" },
        body: JSON.stringify({
          channel: "feishu",
          externalChatId: "oc_unknown",
          message: "Should fail 503",
        }),
      });
      expect(whUnknown.status).toBe(503);
      expect(directMessages).toHaveLength(1);

      // 5c. Unowned WS events (ownerPrincipalId === null) fail closed and never leak across clients or hello.activeStreams
      const countZBefore = wsZ.events.length;
      const countLBefore = wsL.events.length;
      container.eventBus.emit({
        type: "session.updated",
        sessionId: "non-existent-session-id",
      });
      container.eventBus.emit({
        type: "turn.delta",
        payload: {
          sessionId: "non-existent-session-id",
          userPrompt: "secret?",
          startedAt: Date.now(),
          phase: "thinking",
          elapsedSec: 1,
          thoughtLength: 1,
          thoughtText: "x",
          toolCount: 0,
          tools: [],
          answerLength: 0,
          answerMarkdown: "",
          answerPreview: "",
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(wsZ.events).toHaveLength(countZBefore);
      expect(wsL.events).toHaveLength(countLBefore);

      const wsCheck = await connectWs("zhangsan");
      const checkHello = wsCheck.events.find((e) => e.type === "hello") as
        | Extract<WebAppRealtimeEvent, { type: "hello" }>
        | undefined;
      expect(checkHello?.activeStreams?.some((s) => s.sessionId === "non-existent-session-id") ?? false).toBe(false);
      wsCheck.close();

      wsZ.close();
      wsL.close();

      // 6. Lifecycle start/stop & gracefulStop work without Telegram
      await container.start();
      expect(pluginStarted).toBe(true);
      const stopRes = await container.gracefulStop();
      expect(stopRes).toEqual({ drained: true, remainingTurns: 0 });
      expect(pluginStopped).toBe(true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("assertSafeChannelMountPath and createHttpApp reject reserved prefixes, root, and duplicate channel mounts", () => {
    expect(assertSafeChannelMountPath("/channels/wecom/")).toBe("/channels/wecom");

    for (const invalid of ["", "/", "channels/wecom", "/api", "/api/wecom", "/health", "/webhook", "/dl", "/ws"]) {
      expect(() => assertSafeChannelMountPath(invalid)).toThrow();
    }

    const noop = () => new Response("ok");
    const cfg = AppConfigSchema.parse({ telegram: { enabled: false } });
    const fakeContainer = {
      sessionService: {} as any,
      turnService: {} as any,
      workspaceService: {} as any,
      eventBus: { on: () => () => {}, emit: () => {}, clear: () => {} } as any,
    };

    expect(() =>
      createHttpApp({
        config: cfg,
        sessionUseCases: fakeContainer.sessionService,
        turnUseCases: fakeContainer.turnService,
        workspaceUseCases: fakeContainer.workspaceService,
        eventBus: fakeContainer.eventBus,
        channelHttpMounts: [
          { basePath: "/channels/wecom", fetch: noop },
          { basePath: "/channels/wecom/", fetch: noop },
        ],
      }),
    ).toThrow(/Duplicate channel httpMount/);
  });
});
