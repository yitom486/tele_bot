import { describe, expect, test } from "bun:test";
import type { AcpClientOptions, AcpSessionHandle } from "@yitom/acp-client";
import { SessionManager, type AcpClientLike } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";

describe("SessionManager isolation & approval routing", () => {
  test("creates separate AcpClient instances per session and routes auto_all / auto_readonly / ask", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });

    const spawnedOptions: AcpClientOptions[] = [];
    const disconnectedReasons: string[] = [];
    let promptAskCalls = 0;

    const manager = new SessionManager(
      config,
      repo,
      {
        onPermissionPrompt: async (req) => {
          promptAskCalls += 1;
          return { outcome: "selected", optionId: "allow_once" };
        },
      },
      (opts) => {
        spawnedOptions.push(opts);
        let connected = false;
        const fakeHandle = {
          sessionId: `acp-${spawnedOptions.length}`,
          restoreMethod: "new",
          configOptions: [
            {
              configId: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "m1",
              options: [{ value: "m1", name: "Model 1" }],
            },
          ],
          async prompt() {
            // Simulate tool permission request inside prompt
            const res = await opts.callbacks?.onPermissionRequest?.({
              sessionId: "acp-1",
              toolCall: { id: "tc-1", title: "Run shell", kind: "execute" },
              params: {
                options: [
                  { optionId: "allow_once", kind: "allow_once", name: "Allow" },
                  { optionId: "reject_once", kind: "reject_once", name: "Deny" },
                ],
              },
              signal: new AbortController().signal,
            });
            return { ok: true, value: res };
          },
          async cancel() {
            return { ok: true, value: undefined };
          },
          async setConfigOption() {
            return { ok: true, value: {} };
          },
          async getQuota() {
            return null;
          },
          availableCommands: [],
        } as unknown as AcpSessionHandle;

        const fakeClient: AcpClientLike = {
          get isConnected() {
            return connected;
          },
          get currentStatus() {
            return connected ? "connected" : "disconnected";
          },
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          async connect() {
            connected = true;
            return {
              ok: true,
              value: {
                status: "connected",
                init: { protocolVersion: 1, agentCapabilities: {} } as any,
              },
            };
          },
          async createSession() {
            return { ok: true, value: fakeHandle };
          },
          async getQuota() {
            return null;
          },
          getAvailableCommands() {
            return [];
          },
          async disconnect(reason) {
            connected = false;
            disconnectedReasons.push(reason ?? "none");
          },
        };
        return fakeClient;
      },
    );

    const s1 = repo.createSessionRecord({
      chatId: 1,
      threadId: 10,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws1",
      title: "S1",
      approvalMode: "auto_all",
    });
    const s2 = repo.createSessionRecord({
      chatId: 1,
      threadId: 20,
      runtimeId: "opencode",
      workspaceRoot: "/tmp/ws2",
      title: "S2",
      approvalMode: "ask",
    });

    let autoApprovedCount = 0;
    const r1 = await manager.sendPrompt(s1.id, "hi", undefined, {
      onEvent: () => undefined,
      onAutoApproved: () => {
        autoApprovedCount += 1;
      },
    });
    expect(r1.ok).toBe(true);
    expect(autoApprovedCount).toBe(1);
    expect(promptAskCalls).toBe(0);

    const r2 = await manager.sendPrompt(s2.id, "hi", undefined, {
      onEvent: () => undefined,
    });
    expect(r2.ok).toBe(true);
    expect(promptAskCalls).toBe(1);

    // Strictly isolated clients & workspaces + forwarded native timeout config
    expect(spawnedOptions.length).toBe(2);
    expect(spawnedOptions[0].workspaceRoot).toBe("/tmp/ws1");
    expect(spawnedOptions[1].workspaceRoot).toBe("/tmp/ws2");
    expect(spawnedOptions[0].requestTimeoutMs).toBe(120_000);
    expect(spawnedOptions[0].promptIdleTimeoutMs).toBe(300_000);
    expect(spawnedOptions[0].promptMaxDurationMs).toBe(0);

    await manager.disposeAll();
    expect(disconnectedReasons).toEqual(["shutdown", "shutdown"]);
    db.close();
  });

  test("handles session_info_updated, manual title lock, auto-title, and usage_updated", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });

    const changedSessions: string[] = [];
    let receivedPromptOptions: unknown;
    const manager = new SessionManager(
      config,
      repo,
      {
        onConfigOrMetaChanged: (sid) => {
          changedSessions.push(sid);
        },
      },
      (opts) => {
        let connected = false;
        const fakeHandle = {
          sessionId: "acp-title-1",
          restoreMethod: "new",
          configOptions: [],
          async prompt(_text: string, promptOpts?: unknown) {
            receivedPromptOptions = promptOpts;
            opts.callbacks?.onSessionUpdate?.({
              sessionId: "acp-title-1",
              update: { sessionUpdate: "usage_update", used: 12400, size: 1000000 },
            });
            opts.callbacks?.onSessionUpdate?.({
              sessionId: "acp-title-1",
              update: { sessionUpdate: "session_info_update", title: "Agent 命名标题" },
            });
            return { ok: true, value: {} };
          },
          async cancel() {
            return { ok: true, value: undefined };
          },
          async setConfigOption() {
            return { ok: true, value: {} };
          },
          async getQuota() {
            return null;
          },
          availableCommands: [],
        } as unknown as AcpSessionHandle;

        return {
          get isConnected() {
            return connected;
          },
          get currentStatus() {
            return connected ? "connected" : "disconnected";
          },
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          async connect() {
            connected = true;
            return {
              ok: true,
              value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
            };
          },
          async createSession() {
            return { ok: true, value: fakeHandle };
          },
          async getQuota() {
            return null;
          },
          getAvailableCommands() {
            return [];
          },
          async disconnect() {
            connected = false;
          },
        };
      },
    );

    const s = repo.createSessionRecord({
      chatId: 1,
      threadId: 30,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      title: "[Antigravity · ws]",
    });

    manager.ensureInitialAutoTitle(s.id, "帮我重构一下\n路由模块");
    expect(repo.getSessionById(s.id)?.agentTitle).toBe("帮我重构一下 路由模块");

    await manager.sendPrompt(s.id, "test", undefined, { onEvent: () => undefined });
    expect(receivedPromptOptions).toEqual({ idleTimeoutMs: 300_000, maxDurationMs: 0 });
    let view = manager.getRuntimeView(s.id)!;
    expect(view.record.agentTitle).toBe("Agent 命名标题");
    expect(view.contextUsage).toEqual({ used: 12400, size: 1000000 });
    expect(changedSessions).toContain(s.id);

    // Manual title locks against overwriting visible name
    manager.setManualTitle(s.id, "手动固定名称");
    view = manager.getRuntimeView(s.id)!;
    expect(view.record.customTitle).toBe("手动固定名称");
    expect(view.record.titleLocked).toBe(true);

    await manager.disposeAll();
    db.close();
  });

  test("suppresses disconnect alerts on intentional idle timeout while alerting on unexpected crashes", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      session: { idleTimeoutMs: 60_000 },
    });

    const alerts: Array<{ sessionId: string; kind: string; message: string }> = [];
    const statusCallbacks: Array<(status: any, detail?: string) => void> = [];

    const manager = new SessionManager(
      config,
      repo,
      {
        onAsyncAlert: (alert) => {
          alerts.push(alert);
        },
      },
      (opts) => {
        if (opts.callbacks?.onStatusChange) {
          statusCallbacks.push(opts.callbacks.onStatusChange);
        }
        let connected = false;
        const fakeHandle = {
          sessionId: `acp-idle-${statusCallbacks.length}`,
          restoreMethod: "new",
          configOptions: [],
          async prompt() {
            return { ok: true, value: {} };
          },
          async cancel() {
            return { ok: true, value: undefined };
          },
          async setConfigOption() {
            return { ok: true, value: {} };
          },
          async getQuota() {
            return null;
          },
          availableCommands: [],
        } as unknown as AcpSessionHandle;

        return {
          get isConnected() {
            return connected;
          },
          get currentStatus() {
            return connected ? "connected" : "disconnected";
          },
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          async connect() {
            connected = true;
            return {
              ok: true,
              value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
            };
          },
          async createSession() {
            return { ok: true, value: fakeHandle };
          },
          async getQuota() {
            return null;
          },
          getAvailableCommands() {
            return [];
          },
          async disconnect(reason) {
            connected = false;
            opts.callbacks?.onStatusChange?.("disconnected", reason);
          },
        };
      },
    );

    const s = repo.createSessionRecord({
      chatId: 1,
      threadId: 50,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws-idle",
      title: "[Antigravity · ws-idle]",
    });

    await manager.openOrRestoreSession(s.id);
    // Force lastActivityAt back past idleTimeoutMs
    (manager as any).managed.get(s.id).lastActivityAt = Date.now() - 120_000;

    await manager.runHealthCheckTick();

    // Idle timeout must NOT trigger an alarming disconnect alert
    expect(alerts.filter((a) => a.kind === "disconnected")).toHaveLength(0);
    expect(repo.listEventLogs(s.id).some((e) => e.kind === "session_idle")).toBe(true);

    // Unexpected crash after reconnect MUST still emit a disconnect alert
    await manager.openOrRestoreSession(s.id);
    statusCallbacks[statusCallbacks.length - 1]("disconnected", "child process crashed with code 137");
    expect(alerts.some((a) => a.kind === "disconnected" && a.message.includes("crashed"))).toBe(true);

    await manager.disposeAll();
    db.close();
  });

  test("strips gateway secrets from AcpClient env while keeping runtime API keys", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      runtimes: {
        defaultRuntime: "antigravity-cli",
        enabled: ["antigravity-cli"],
        overrides: {
          "antigravity-cli": {
            env: {
              OPENAI_API_KEY: "runtime-openai",
              CURSOR_API_KEY: "runtime-cursor",
              TELEGRAM_BOT_TOKEN: "must-not-pass",
            },
          },
        },
      },
    });

    const previous = {
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      TELE_BOT_WEBHOOK_SECRET: process.env.TELE_BOT_WEBHOOK_SECRET,
      TUNNEL_TOKEN: process.env.TUNNEL_TOKEN,
    };
    process.env.TELEGRAM_BOT_TOKEN = "inherited-bot-token";
    process.env.TELE_BOT_WEBHOOK_SECRET = "inherited-webhook";
    process.env.TUNNEL_TOKEN = "inherited-tunnel";

    const spawnedOptions: AcpClientOptions[] = [];
    const manager = new SessionManager(config, repo, {}, (opts) => {
      spawnedOptions.push(opts);
      return {
        isConnected: true,
        currentStatus: "connected",
        initializeResponse: { protocolVersion: 1, agentCapabilities: {} },
        resourceReport: null,
        connect: async () => ({
          ok: true,
          value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } },
        }),
        createSession: async () => ({
          ok: true,
          value: {
            sessionId: "acp-env",
            restoreMethod: "new",
            configOptions: [],
            prompt: async () => ({ ok: true, value: {} }),
            cancel: async () => ({ ok: true, value: undefined }),
            setConfigOption: async () => ({ ok: true, value: {} }),
            getQuota: async () => null,
            availableCommands: [],
          },
        }),
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      } as unknown as AcpClientLike;
    });

    try {
      const session = repo.createSessionRecord({
        chatId: 1,
        ownerUserId: 1,
        threadId: 1,
        runtimeId: "antigravity-cli",
        workspaceRoot: process.cwd(),
        title: "env",
      });
      const res = await manager.openOrRestoreSession(session.id);
      expect(res.ok).toBe(true);
      expect(spawnedOptions).toHaveLength(1);
      const env = spawnedOptions[0]?.env ?? {};
      expect(env.OPENAI_API_KEY).toBe("runtime-openai");
      expect(env.CURSOR_API_KEY).toBe("runtime-cursor");
      expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(env.TELE_BOT_WEBHOOK_SECRET).toBeUndefined();
      expect(env.TUNNEL_TOKEN).toBeUndefined();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await manager.disposeAll();
      db.close();
    }
  });

  test("forwards hostCapabilities, emits restore-fallback alert via openReport, and closes supported sessions on archive", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      runtimes: {
        defaultRuntime: "antigravity-cli",
        enabled: ["antigravity-cli"],
        overrides: {
          "antigravity-cli": {
            hostCapabilities: {
              readTextFile: true,
              writeTextFile: false,
              terminal: false,
            },
          },
        },
      },
    });

    const alerts: Array<{ sessionId: string; kind: string; message: string }> = [];
    const spawnedOptions: AcpClientOptions[] = [];
    const closedSessions: string[] = [];
    const disconnectedReasons: string[] = [];

    const manager = new SessionManager(
      config,
      repo,
      {
        onAsyncAlert: (alert) => {
          alerts.push({ sessionId: alert.sessionId, kind: alert.kind, message: alert.message });
        },
      },
      (opts) => {
        spawnedOptions.push(opts);
        let connected = false;
        const initResponse = {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {} },
          },
        } as any;

        return {
          get isConnected() {
            return connected;
          },
          get currentStatus() {
            return connected ? "connected" : "disconnected";
          },
          initializeResponse: initResponse,
          resourceReport: null,
          async connect() {
            connected = true;
            return { ok: true, value: { status: "connected", init: initResponse } };
          },
          async createSession(createOpts) {
            const requested = createOpts?.resumeSessionId ?? null;
            const handle = {
              sessionId: "acp-fresh-2",
              restoreMethod: "new",
              openReport: {
                sessionId: "acp-fresh-2",
                requestedSessionId: requested,
                restoreMethod: "new",
                sessionRestored: false,
                restoreAttempts: requested
                  ? [{ method: "resume", ok: false, tries: 1, error: "session not found" }]
                  : [],
                mcpStatus: "none",
              },
              configOptions: [],
              availableCommands: [],
              prompt: async () => ({ ok: true, value: {} }),
              cancel: async () => ({ ok: true, value: undefined }),
              close: async () => {
                closedSessions.push("acp-fresh-2");
                return { ok: true, value: undefined };
              },
              setConfigOption: async () => ({ ok: true, value: {} }),
              getQuota: async () => null,
            } as unknown as AcpSessionHandle;
            return { ok: true, value: handle };
          },
          getQuota: async () => null,
          getAvailableCommands: () => [],
          async disconnect(reason) {
            connected = false;
            disconnectedReasons.push(reason ?? "none");
          },
        };
      },
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 99,
      runtimeId: "antigravity-cli",
      workspaceRoot: process.cwd(),
      acpSessionId: "acp-old-1",
      title: "restore-fallback",
    });

    const opened = await manager.openOrRestoreSession(session.id);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.value.capabilities.supportsClose).toBe(true);
      expect(opened.value.lastOpenReport?.sessionRestored).toBe(false);
      expect(opened.value.lastOpenReport?.requestedSessionId).toBe("acp-old-1");
    }

    expect(spawnedOptions[0]?.hostCapabilities).toEqual({
      readTextFile: true,
      writeTextFile: false,
      terminal: false,
    });

    expect(
      alerts.some(
        (a) =>
          a.kind === "session_restore_fallback" &&
          a.message.includes("session not found") &&
          a.sessionId === session.id,
      ),
    ).toBe(true);

    const events = repo.listEventLogs(session.id, 10);
    expect(events.some((e) => e.kind === "session_restore_fallback")).toBe(true);

    await manager.archiveSession(session.id);
    expect(closedSessions).toEqual(["acp-fresh-2"]);
    expect(disconnectedReasons).toContain("archived");

    await manager.disposeAll();
    db.close();
  });

  test("triggers auth_required alert with guidance when nextAction is authenticate", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });
    const alerts: Array<{ kind: string; message: string }> = [];

    const manager = new SessionManager(
      config,
      repo,
      {
        onAsyncAlert: (alert) => {
          alerts.push({ kind: alert.kind, message: alert.message });
        },
      },
      () => ({
        isConnected: true,
        currentStatus: "connected",
        initializeResponse: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "oauth", name: "OAuth" }] } as any,
        resourceReport: null,
        connect: async () => ({
          ok: true,
          value: {
            status: "connected",
            init: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "oauth", name: "OAuth" }] } as any,
          },
        }),
        createSession: async () => ({
          ok: false,
          error: {
            code: "ACP_PROTOCOL_ERROR",
            message: "Token expired",
            stage: "open_session",
            nextAction: "authenticate",
          },
        }),
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      }),
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 100,
      runtimeId: "antigravity-cli",
      workspaceRoot: process.cwd(),
      title: "auth-next-action",
    });

    const res = await manager.openOrRestoreSession(session.id);
    expect(res.ok).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("auth_required");
    expect(alerts[0]?.message).toContain("/auth");
    expect(manager.getRuntimeView(session.id)?.lastError).toContain("/auth");

    await manager.disposeAll();
    db.close();
  });
});
