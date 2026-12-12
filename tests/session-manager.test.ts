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
    expect(spawnedOptions[0].promptIdleTimeoutMs).toBe(1_800_000);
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
    expect(receivedPromptOptions).toEqual({ idleTimeoutMs: 1_800_000, maxDurationMs: 0 });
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

  test("forwards terminalEnv filters, maxReadBytes, processScopeKey, reuseWarmProcess, and suppressReplayUpdates", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      session: { reuseWarmProcess: true },
      runtimes: {
        defaultRuntime: "codex-acp",
        enabled: ["codex-acp"],
        overrides: {
          "codex-acp": {
            maxReadBytes: 262_144,
            terminalEnv: {
              policy: "minimal",
              allowedEnvKeys: ["CUSTOM_SAFE_VAR"],
              blockedEnvKeys: ["EXTRA_SECRET"],
            },
          },
        },
      },
    });

    const spawnedOptions: AcpClientOptions[] = [];
    const createSessionOpts: unknown[] = [];
    const manager = new SessionManager(
      config,
      repo,
      {},
      (opts) => {
        spawnedOptions.push(opts);
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          connect: async () => ({
            ok: true,
            value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
          }),
          createSession: async (cOpts) => {
            createSessionOpts.push(cOpts);
            return {
              ok: true,
              value: {
                sessionId: "acp-scope-1",
                restoreMethod: "new",
                configOptions: [],
                availableCommands: [],
                prompt: async () => ({ ok: true, value: {} }),
                cancel: async () => ({ ok: true, value: undefined }),
                setConfigOption: async () => ({ ok: true, value: {} }),
                getQuota: async () => null,
              } as unknown as AcpSessionHandle,
            };
          },
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 201,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "env-scope",
    });

    const res = await manager.openOrRestoreSession(session.id);
    expect(res.ok).toBe(true);
    expect(spawnedOptions).toHaveLength(1);
    const opts = spawnedOptions[0]!;
    expect(opts.processScopeKey).toBe(`tele_bot:${session.id}`);
    expect(opts.reuseWarmProcess).toBe(true);
    expect(opts.maxReadBytes).toBe(262_144);
    expect(opts.terminalEnv?.policy).toBe("minimal");
    expect(opts.terminalEnv?.allowedEnvKeys).toEqual(["CUSTOM_SAFE_VAR"]);
    expect(opts.terminalEnv?.blockedEnvKeys).toEqual(
      expect.arrayContaining([
        "TELEGRAM_BOT_TOKEN",
        "TUNNEL_TOKEN",
        "CLOUDFLARE_TUNNEL_TOKEN",
        "EXTRA_SECRET",
      ]),
    );
    expect(opts.terminalEnv?.envFilter?.("TELEGRAM_BOT_TOKEN", "x")).toBe(false);
    expect(opts.terminalEnv?.envFilter?.("TELE_BOT_WEBHOOK_SECRET", "x")).toBe(false);
    expect(opts.terminalEnv?.envFilter?.("TUNNEL_TOKEN", "x")).toBe(false);
    expect(opts.terminalEnv?.envFilter?.("OPENAI_API_KEY", "sk-test")).toBe(true);
    expect((createSessionOpts[0] as any)?.suppressReplayUpdates).toBe(true);

    await manager.disposeAll();
    db.close();
  });

  test("gates onBeforeTerminalCreate across auto_all, auto_readonly/ask, missing prompt handler, and cancellation", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });

    const spawnedOptions: AcpClientOptions[] = [];
    let promptDecision: "allow" | "deny" | "wait_abort" = "allow";
    let promptCalls = 0;

    const createManager = (withPromptHandler: boolean) =>
      new SessionManager(
        config,
        repo,
        withPromptHandler
          ? {
              onPermissionPrompt: async (req) => {
                promptCalls += 1;
                if (promptDecision === "allow") {
                  return { outcome: "selected", optionId: "allow_once" };
                }
                if (promptDecision === "deny") {
                  return { outcome: "cancelled" };
                }
                return new Promise((resolve) => {
                  req.signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }), {
                    once: true,
                  });
                });
              },
            }
          : {},
        (opts) => {
          spawnedOptions.push(opts);
          return {
            isConnected: true,
            currentStatus: "connected",
            initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
            resourceReport: null,
            connect: async () => ({
              ok: true,
              value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
            }),
            createSession: async () => ({
              ok: true,
              value: {
                sessionId: `acp-term-${spawnedOptions.length}`,
                restoreMethod: "new",
                configOptions: [],
                availableCommands: [],
                prompt: async () => ({ ok: true, value: {} }),
                cancel: async () => ({ ok: true, value: undefined }),
                setConfigOption: async () => ({ ok: true, value: {} }),
                getQuota: async () => null,
              } as unknown as AcpSessionHandle,
            }),
            getQuota: async () => null,
            getAvailableCommands: () => [],
            disconnect: async () => undefined,
          };
        },
      );

    // 1. Without prompt handler: auto_all allows, ask denies cleanly
    const mgrNoPrompt = createManager(false);
    const sAuto = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 202,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "term-auto",
      approvalMode: "auto_all",
    });
    const sAskNoPrompt = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 203,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "term-ask-no-handler",
      approvalMode: "ask",
    });
    await mgrNoPrompt.openOrRestoreSession(sAuto.id);
    await mgrNoPrompt.openOrRestoreSession(sAskNoPrompt.id);

    const autoRes = await spawnedOptions[0]!.callbacks?.onBeforeTerminalCreate?.({
      sessionId: "acp-term-1",
      command: "ls",
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(autoRes).toEqual({ allowed: true });

    const noPromptDeny = await spawnedOptions[1]!.callbacks?.onBeforeTerminalCreate?.({
      sessionId: "acp-term-2",
      command: "rm",
      args: ["-rf", "foo"],
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(noPromptDeny?.allowed).toBe(false);
    await mgrNoPrompt.disposeAll();

    // 2. With prompt handler: auto_readonly & ask trigger prompt; cancelTurn aborts pending approval
    const mgrWithPrompt = createManager(true);
    const sReadonly = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 204,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "term-readonly",
      approvalMode: "auto_readonly",
    });
    await mgrWithPrompt.openOrRestoreSession(sReadonly.id);
    const termCb = spawnedOptions[2]!.callbacks?.onBeforeTerminalCreate!;

    promptDecision = "allow";
    expect(
      await termCb({
        sessionId: "acp-term-3",
        command: "bun",
        args: ["test"],
        workspaceRoot: process.cwd(),
        signal: new AbortController().signal,
      }),
    ).toEqual({ allowed: true });

    promptDecision = "deny";
    const denied = await termCb({
      sessionId: "acp-term-3",
      command: "bun",
      args: ["test"],
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(denied?.allowed).toBe(false);

    mgrWithPrompt.setApprovalMode(sReadonly.id, "ask");
    promptDecision = "wait_abort";
    const pendingPromise = termCb({
      sessionId: "acp-term-3",
      command: "echo",
      args: ["hi"],
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    await mgrWithPrompt.cancelTurn(sReadonly.id);
    const abortedRes = await pendingPromise;
    expect(abortedRes?.allowed).toBe(false);
    expect(promptCalls).toBe(3);

    await mgrWithPrompt.disposeAll();
    db.close();
  });

  test("handles ACP v1 url & form elicitation, onElicitationComplete, logout, and onLog", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });

    const spawnedOptions: AcpClientOptions[] = [];
    let elicitationPromptMode: "accept" | "accept_form" | "decline" | "wait_complete" = "accept";

    const manager = new SessionManager(
      config,
      repo,
      {
        onPermissionPrompt: async (req) => {
          if (elicitationPromptMode === "accept") {
            return { outcome: "selected", optionId: "accept" };
          }
          if (elicitationPromptMode === "accept_form") {
            return {
              outcome: "selected",
              optionId: "accept",
              formContent: { apiKey: "sk-test-123" },
            };
          }
          if (elicitationPromptMode === "decline") {
            return { outcome: "selected", optionId: "decline" };
          }
          return new Promise((resolve) => {
            req.signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }), {
              once: true,
            });
          });
        },
      },
      (opts) => {
        spawnedOptions.push(opts);
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          connect: async () => ({
            ok: true,
            value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
          }),
          createSession: async () => ({
            ok: true,
            value: {
              sessionId: "acp-elicit-1",
              restoreMethod: "new",
              configOptions: [],
              availableCommands: [],
              prompt: async () => ({ ok: true, value: {} }),
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: {} }),
              getQuota: async () => ({ runtimeId: "codex-acp", status: "ok", updatedAt: Date.now() }),
            } as unknown as AcpSessionHandle,
          }),
          getQuota: async () => ({ runtimeId: "codex-acp", status: "ok", updatedAt: Date.now() }),
          getAvailableCommands: () => [],
          logout: async () => ({ ok: true, value: undefined }),
          disconnect: async () => undefined,
        };
      },
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 205,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "elicit-logout",
    });

    await manager.openOrRestoreSession(session.id);
    const opts = spawnedOptions[0]!;
    expect(opts.hostCapabilities?.elicitation).toEqual({ form: true, url: true });

    // URL elicitation accept
    elicitationPromptMode = "accept";
    const urlAccept = await opts.callbacks?.onElicitationRequest?.({
      sessionId: "acp-elicit-1",
      mode: "url",
      message: "Please authorize via link",
      params: { url: "https://example.com/auth", elicitationId: "el-1" },
      signal: new AbortController().signal,
    });
    expect(urlAccept).toEqual({ action: "accept" });

    // Form elicitation with required fields forwards user formContent on accept and declines cleanly
    elicitationPromptMode = "accept_form";
    const formAccept = await opts.callbacks?.onElicitationRequest?.({
      sessionId: "acp-elicit-1",
      mode: "form",
      message: "Fill required fields",
      params: {
        requestedSchema: {
          type: "object",
          required: ["apiKey"],
          properties: { apiKey: { type: "string", title: "API Key" } },
        },
      },
      signal: new AbortController().signal,
    });
    expect(formAccept).toEqual({ action: "accept", content: { apiKey: "sk-test-123" } });

    elicitationPromptMode = "decline";
    const formDecline = await opts.callbacks?.onElicitationRequest?.({
      sessionId: "acp-elicit-1",
      mode: "form",
      message: "Fill required fields",
      params: { requestedSchema: { required: ["apiKey"] } },
      signal: new AbortController().signal,
    });
    expect(formDecline).toEqual({ action: "decline" });

    // onElicitationComplete resolves waiting URL elicitation as accept
    elicitationPromptMode = "wait_complete";
    const waitingPromise = opts.callbacks?.onElicitationRequest?.({
      sessionId: "acp-elicit-1",
      mode: "url",
      message: "Complete browser flow",
      params: { url: "https://example.com/oauth", elicitationId: "el-2" },
      signal: new AbortController().signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    opts.callbacks?.onElicitationComplete?.({ elicitationId: "el-2" });
    expect(await waitingPromise).toEqual({ action: "accept" });

    // onLog records warn and mcp.recovery.* to event_log
    opts.callbacks?.onLog?.("warn", "Warm process handshake failed", { retry: 1 });
    opts.callbacks?.onLog?.("info", "mcp.recovery.discovered", { sessionId: "acp-elicit-1" });
    opts.callbacks?.onLog?.("info", "debug.ignored");

    // logout clears cached quota and appends auth_logout event
    expect(manager.getRuntimeView(session.id)?.quota).not.toBeNull();
    const logoutRes = await manager.logout(session.id);
    expect(logoutRes.ok).toBe(true);
    expect(manager.getRuntimeView(session.id)?.quota).toBeNull();

    const logs = repo.listEventLogs(session.id, 20);
    expect(logs.some((l) => l.kind === "elicitation_request")).toBe(true);
    expect(logs.some((l) => l.kind === "elicitation_complete")).toBe(true);
    expect(logs.some((l) => l.kind === "acp:warn")).toBe(true);
    expect(logs.some((l) => l.kind === "acp:info" && l.summary === "mcp.recovery.discovered")).toBe(true);
    expect(logs.some((l) => l.kind === "acp:info" && l.summary === "debug.ignored")).toBe(false);
    expect(logs.some((l) => l.kind === "auth_logout")).toBe(true);

    await manager.disposeAll();
    db.close();
  });

  test("runHealthCheckTick never reaps a slow-connecting (bunx) session with stale lastActivityAt", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      session: { idleTimeoutMs: 60_000, healthCheckIntervalMs: 60_000, defaultCodeMode: "off" },
    });

    let connectEntered!: () => void;
    const connectStarted = new Promise<void>((r) => {
      connectEntered = r;
    });
    let releaseConnect!: () => void;
    let disconnectCount = 0;

    const manager = new SessionManager(
      config,
      repo,
      {},
      () => {
        let connected = false;
        return {
          get isConnected() {
            return connected;
          },
          get currentStatus() {
            return connected ? "connected" : "connecting";
          },
          initializeResponse: null,
          resourceReport: null,
          async connect() {
            connectEntered();
            await new Promise<void>((r) => {
              releaseConnect = r;
            });
            connected = true;
            return {
              ok: true as const,
              value: {
                status: "connected" as const,
                init: {
                  protocolVersion: 1,
                  agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.12.1" },
                  agentCapabilities: { loadSession: true },
                },
              },
            };
          },
          async createSession() {
            return {
              ok: true as const,
              value: {
                sessionId: "codex-slow-1",
                restoreMethod: "resume",
                configOptions: [],
                availableCommands: [],
                prompt: async () => ({ ok: true, value: {} }),
                cancel: async () => ({ ok: true, value: undefined }),
                setConfigOption: async () => ({ ok: true, value: {} }),
                getQuota: async () => null,
              } as unknown as AcpSessionHandle,
            };
          },
          getQuota: async () => null,
          getAvailableCommands: () => [],
          async disconnect() {
            disconnectCount += 1;
            connected = false;
          },
        };
      },
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 77,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      acpSessionId: "codex-slow-1",
      title: "slow-codex",
    });
    // Backdate updated_at so initial lastActivityAt is far older than idleTimeoutMs
    db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now() - 600_000, session.id);

    const openPromise = manager.openOrRestoreSession(session.id);
    // Wait until connect() is genuinely in-flight, then run health check tick mid-handshake
    await connectStarted;
    await manager.runHealthCheckTick();
    expect(disconnectCount).toBe(0);

    releaseConnect();
    const res = await openPromise;
    expect(res.ok).toBe(true);
    expect(disconnectCount).toBe(0);

    await manager.disposeAll();
    db.close();
  });
});
