import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpConnectionHealth, type AcpClientOptions, type AcpSessionHandle } from "@yitom/acp-client";
import { provisionIsolatedCodexHome, withCodexCodeModeEnabled } from "../src/acp/codex-code-mode";
import type { AcpClientLike } from "../src/acp/session-manager";
import { SessionService } from "../src/application/session-service";
import { AppEventBus } from "../src/application/event-bus";
import { formatRedactedConfigSummary } from "../src/config/loader";
import { AppConfigSchema } from "../src/config/schema";
import { createAppContainer } from "../src/bootstrap/container";
import { LocalWorkspaceFsAdapter } from "../src/adapters/local-workspace.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { mergeMcpServerLists } from "../src/domain/rules";
import type { McpProviderPort, SessionMcpContext } from "../src/ports/outbound";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP recovery requires fresh tool discovery after the latest disconnect", () => {
  const health = new McpConnectionHealth();
  const first = {};
  const next = {};
  health.discovered(first);
  health.closed(first);
  expect(health.needsRecovery(0)).toBe(true);
  health.discovered(next);
  expect(health.needsRecovery(0)).toBe(false);
  health.closed(next);
  expect(health.needsRecovery(1)).toBe(true);
});

describe("mergeMcpServerLists", () => {
  test("merges server lists in precedence order while keeping nameless entries", () => {
    const globalList = [
      { name: "github", type: "http", url: "https://global.example/gh" },
      { type: "stdio", command: "anonymous-1" },
      { name: "pingcode", type: "http", url: "https://global.example/pc" },
    ];
    const overrideList = [
      { name: "pingcode", type: "http", url: "https://runtime.example/pc" },
      { name: "linear", type: "http", url: "https://runtime.example/ln" },
      { type: "stdio", command: "anonymous-2" },
    ];

    const merged = mergeMcpServerLists(globalList, overrideList);
    expect(merged).toEqual([
      { name: "github", type: "http", url: "https://global.example/gh" },
      { type: "stdio", command: "anonymous-1" },
      { name: "pingcode", type: "http", url: "https://runtime.example/pc" },
      { name: "linear", type: "http", url: "https://runtime.example/ln" },
      { type: "stdio", command: "anonymous-2" },
    ]);
  });
});

describe("Isolated Codex code_mode provisioning", () => {
  test("withCodexCodeModeEnabled appends [features] or updates existing code_mode preserving comments", () => {
    expect(withCodexCodeModeEnabled("")).toBe("[features]\ncode_mode = true\n");

    const commented = [
      "# Main config",
      'model = "gpt-5.4"',
      "",
      "[features]",
      "# keep comment",
      "code_mode = false",
      "web_search = true",
      "",
      "[profiles.fast]",
      "reasoning = 'low'",
      "",
    ].join("\n");
    const updated = withCodexCodeModeEnabled(commented);
    expect(updated).toContain("# Main config");
    expect(updated).toContain("# keep comment");
    expect(updated).toContain("code_mode = true");
    expect(updated).not.toContain("code_mode = false");
    expect(updated).toContain("[profiles.fast]");
    expect(updated.match(/code_mode\s*=/g)).toHaveLength(1);
  });

  test("provisionIsolatedCodexHome seeds config/auth with 0o600 and re-syncs newer auth without mutating sourceHome", async () => {
    const root = makeTempDir("tele-bot-codex-home-");
    const sourceHome = join(root, "source-codex");
    const dataDir = join(root, "data");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, "auth.json"), JSON.stringify({ token: "v1" }), "utf8");
    const origConfig = 'model = "gpt-5.4"\n[features]\ncode_mode = false\n';
    writeFileSync(join(sourceHome, "config.toml"), origConfig, "utf8");

    const res1 = await provisionIsolatedCodexHome({ dataDir, sourceHome });
    expect(res1.home).toBe(join(dataDir, "codex-home"));
    expect(res1.authSynced).toBe(true);
    expect(res1.configProvisioned).toBe(true);
    expect(readFileSync(join(res1.home, "auth.json"), "utf8")).toContain("v1");
    expect(readFileSync(join(res1.home, "config.toml"), "utf8")).toContain("code_mode = true");
    // Source home remains completely untouched
    expect(readFileSync(join(sourceHome, "config.toml"), "utf8")).toBe(origConfig);

    // Same mtime -> no re-copy
    const res2 = await provisionIsolatedCodexHome({ dataDir, sourceHome });
    expect(res2.authSynced).toBe(false);

    // Newer auth.json in source -> synced into isolated home
    const future = new Date(Date.now() + 10_000);
    writeFileSync(join(sourceHome, "auth.json"), JSON.stringify({ token: "v2" }), "utf8");
    utimesSync(join(sourceHome, "auth.json"), future, future);
    const res3 = await provisionIsolatedCodexHome({ dataDir, sourceHome });
    expect(res3.authSynced).toBe(true);
    expect(readFileSync(join(res3.home, "auth.json"), "utf8")).toContain("v2");
  });
});

describe("Default-on capability-gated PTC & McpProviderPort", () => {
  test("new sessions default to codeMode=on, gate on _meta.toolsMode=ptc, and respect per-session off toggle", async () => {
    const { db, repo } = createSqliteRepository(":memory:");
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      workspaces: { defaultWorkspace: process.cwd() },
      runtimes: {
        defaultRuntime: "codex-acp",
        enabled: ["codex-acp", "opencode"],
        overrides: {
          "codex-acp": { codeMode: "on" },
        },
      },
    });

    const createSessionCalls: Array<{ runtimeId: string; codeMode?: string; mcpServers?: unknown[] }> =
      [];
    let agentSupportsPtc = true;

    const { SessionManager } = await import("../src/acp/session-manager");
    const sessionManager = new SessionManager(
      config,
      repo,
      {},
      (opts: AcpClientOptions): AcpClientLike => {
        const runtimeId = typeof opts.runtime === "string" ? opts.runtime : opts.runtime?.id ?? "";
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: {
            protocolVersion: 1,
            agentCapabilities: agentSupportsPtc
              ? { _meta: { toolsMode: { values: ["native", "ptc"] } } }
              : {},
          } as any,
          resourceReport: null,
          connect: async () => ({
            ok: true,
            value: {
              status: "connected",
              init: {
                protocolVersion: 1,
                agentCapabilities: agentSupportsPtc
                  ? { _meta: { toolsMode: { values: ["native", "ptc"] } } }
                  : {},
              } as any,
            },
          }),
          createSession: async (cOpts) => {
            createSessionCalls.push({
              runtimeId,
              codeMode: cOpts?.codeMode,
              mcpServers: cOpts?.mcpServers,
            });
            return {
              ok: true,
              value: {
                sessionId: `acp-${createSessionCalls.length}`,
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

    const { AcpRuntimeAdapter } = await import("../src/adapters/acp-runtime.adapter");
    const sessionService = new SessionService({
      config,
      repo,
      runtime: new AcpRuntimeAdapter(config, sessionManager),
      workspace: new LocalWorkspaceFsAdapter(config),
      eventBus: new AppEventBus(),
    });

    // 1. Default-on PTC when agent advertises ptc
    agentSupportsPtc = true;
    const created1 = await sessionService.createIsolatedSession({
      chatId: 1,
      userId: 1,
      isPrivateChat: true,
      runtimeId: "codex-acp",
      workspacePath: process.cwd(),
      notifyChannel: false,
    });
    expect(created1.ok).toBe(true);
    if (!created1.ok) throw new Error(created1.error);
    expect(created1.record.codeMode).toBe("on");
    expect(createSessionCalls[0]?.codeMode).toBe("on");

    // 2. Toggle off on session and reconnect -> respects record.codeMode=off despite override.codeMode=on
    await sessionService.updateConfig(created1.record.id, { codeMode: "off" });
    await sessionService.reconnectSession(created1.record.id);
    expect(createSessionCalls[1]?.codeMode).toBeUndefined();

    // 3. Agent without _meta.toolsMode=ptc -> sends codeMode: undefined even when record defaults to on
    agentSupportsPtc = false;
    const created2 = await sessionService.createIsolatedSession({
      chatId: 1,
      userId: 1,
      isPrivateChat: true,
      runtimeId: "opencode",
      workspacePath: process.cwd(),
      notifyChannel: false,
    });
    expect(created2.ok).toBe(true);
    if (!created2.ok) throw new Error(created2.error);
    expect(created2.record.codeMode).toBe("on");
    expect(createSessionCalls[2]?.codeMode).toBeUndefined();

    await sessionManager.disposeAll();
    db.close();
  });

  test("isolatedCodexCodeModeHome injects isolated CODEX_HOME only when codex-acp codeMode=on and override env CODEX_HOME absent", async () => {
    const dataDir = makeTempDir("tele-bot-codex-sm-");
    const { db, repo } = createSqliteRepository(":memory:");
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
      session: { dataDir },
      runtimes: {
        defaultRuntime: "codex-acp",
        enabled: ["codex-acp"],
        overrides: {
          "codex-acp": { isolatedCodexCodeModeHome: true },
        },
      },
    });

    const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const { SessionManager } = await import("../src/acp/session-manager");
    const manager = new SessionManager(config, repo, {}, (opts) => {
      seenEnvs.push(opts.env);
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
            sessionId: "acp-codex-1",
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
    });

    const sOn = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 11,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "codex-on",
      codeMode: "on",
    });
    await manager.openOrRestoreSession(sOn.id);
    expect(seenEnvs[0]?.CODEX_HOME).toBe(join(dataDir, "codex-home"));

    const sOff = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 12,
      runtimeId: "codex-acp",
      workspaceRoot: process.cwd(),
      title: "codex-off",
      codeMode: "off",
    });
    await manager.openOrRestoreSession(sOff.id);
    expect(seenEnvs[1]?.CODEX_HOME).toBeUndefined();

    // Explicit override.env.CODEX_HOME takes precedence
    config.runtimes.overrides["codex-acp"]!.env = { CODEX_HOME: "/custom/codex-home" };
    await manager.reconnectSession(sOn.id);
    expect(seenEnvs[2]?.CODEX_HOME).toBe("/custom/codex-home");

    await manager.disposeAll();
    db.close();
  });

  test("McpProviderPort merges platform + runtime + provider MCP servers, forwards monitor/restart, disposes cleanly, and formatRedactedConfigSummary redacts secrets", async () => {
    const root = makeTempDir("tele-bot-mcp-container-");
    const distDir = join(root, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<html></html>", "utf8");

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      session: { dataDir: join(root, "data") },
      workspaces: { defaultWorkspace: process.cwd(), allowCustomPaths: true },
      mcp: {
        orchestrationMode: "off",
        servers: [
          {
            name: "pingcode",
            type: "http",
            url: "https://secret-mcp.example/mcp",
            headers: { Authorization: "Bearer super-secret" },
          },
          { name: "shared-db", type: "http", url: "https://db-global.example" },
        ],
      },
      runtimes: {
        defaultRuntime: "codex-acp",
        enabled: ["codex-acp"],
        overrides: {
          "codex-acp": {
            mcpServers: [{ name: "shared-db", type: "http", url: "https://db-runtime.example" }],
          },
        },
      },
    });

    const summary = formatRedactedConfigSummary(config);
    expect(summary.mcp).toEqual({
      serverCount: 2,
      orchestrationMode: "off",
      codemode: {
        timeoutMs: 30_000,
        maxConcurrentTools: 8,
        maxWorkers: 4,
        maxResultChars: 32_000,
        discoveryTimeoutMs: 15_000,
      },
    });
    expect((summary.session as any).defaultCodeMode).toBe("on");
    expect(JSON.stringify(summary)).not.toContain("super-secret");

    const contextsSeen: SessionMcpContext[] = [];
    let sessionDisposed = 0;
    let providerDisposedAll = 0;
    let coldRestartCalled = 0;
    const fakeMonitor = {
      discoveries: 0,
      disconnects: 0,
      hasDiscoveredClient: false,
      waitForDiscovery: async () => undefined,
    };

    const throwingProvider: McpProviderPort = {
      id: "broken-provider",
      resolveForSession: () => {
        throw new Error("simulated plugin failure");
      },
    };

    const customProvider: McpProviderPort = {
      id: "platform-orchestrator",
      resolveForSession: (ctx) => {
        contextsSeen.push(ctx);
        return {
          mcpServers: [
            { name: "montree_codemode", type: "http", url: "http://127.0.0.1:39281/mcp" },
          ],
          mcpHealth: fakeMonitor,
          onColdRestart: async () => {
            coldRestartCalled += 1;
          },
          dispose: () => {
            sessionDisposed += 1;
          },
        };
      },
      disposeAll: () => {
        providerDisposedAll += 1;
      },
    };

    const capturedClientOptions: AcpClientOptions[] = [];
    const capturedCreateOpts: Array<{ mcpServers?: unknown[]; mcpHealth?: unknown }> = [];

    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      distDir,
      mermaidRenderer: null,
      mcpProviders: [throwingProvider, customProvider],
      acpClientFactory: (opts) => {
        capturedClientOptions.push(opts);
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
            capturedCreateOpts.push({
              mcpServers: cOpts?.mcpServers,
              mcpHealth: (cOpts as any)?.mcpHealth,
            });
            return {
              ok: true,
              value: {
                sessionId: "acp-mcp-1",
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
    });

    const created = await container.sessionService.createIsolatedSession({
      channel: "web",
      externalChatId: "web-1",
      ownerPrincipalId: "web:1",
      isPrivateChat: true,
      runtimeId: "codex-acp",
      workspacePath: process.cwd(),
      notifyChannel: false,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error);

    expect(contextsSeen).toHaveLength(1);
    expect(contextsSeen[0]?.orchestrationMode).toBe("off");
    expect(contextsSeen[0]?.codeMode).toBe("on");
    expect(capturedCreateOpts[0]?.mcpHealth).toBe(fakeMonitor);
    expect(capturedCreateOpts[0]?.mcpServers).toEqual([
      {
        name: "pingcode",
        type: "http",
        url: "https://secret-mcp.example/mcp",
        headers: { Authorization: "Bearer super-secret" },
      },
      { name: "shared-db", type: "http", url: "https://db-runtime.example" },
      { name: "montree_codemode", type: "http", url: "http://127.0.0.1:39281/mcp" },
    ]);

    await capturedClientOptions[0]?.callbacks?.onMcpColdRestart?.({
      sessionId: "acp-mcp-1",
      cwd: process.cwd(),
      mcpServers: [],
      monitor: fakeMonitor as any,
      signal: new AbortController().signal,
    });
    expect(coldRestartCalled).toBe(1);

    const logs = container.repo.listEventLogs(created.record.id, 20);
    expect(logs.some((l) => l.kind === "mcp:error" && l.summary.includes("broken-provider"))).toBe(
      true,
    );

    await container.sessionService.archiveSession(created.record.id);
    expect(sessionDisposed).toBe(1);

    await container.dispose();
    expect(providerDisposedAll).toBe(1);
  });
});
