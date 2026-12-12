import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpClientOptions } from "@yitom/acp-client";
import { findExecutableInPath } from "../src/acp/runtime-catalog";
import type { AcpClientLike } from "../src/acp/session-manager";
import { buildSanitizedTerminalEnv } from "../src/adapters/bun-terminal.adapter";
import { buildCliAuthEnv, CliRuntimeAuthAdapter } from "../src/adapters/cli-runtime-auth.adapter";
import { createAppContainer, type AppContainer } from "../src/bootstrap/container";
import { AppConfigSchema, type AppConfig } from "../src/config/schema";
import type { RuntimeAuthFlowDto, RuntimeAuthStatusDto, SessionRuntimeViewDto, WebAppRealtimeEvent } from "../src/shared/contracts";
import { ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY, withUnifiedRuntimeAuthEnv } from "../src/shared/gateway-env";
import { AcpWorkerServer } from "../src/worker/acp-worker-server";

function createDeferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitUntil(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 6000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createWorkerTestConfig(opts: {
  rootDir: string;
  socketPath: string;
  cliCommand?: string;
  extraEnv?: Record<string, string>;
}): AppConfig {
  const wsDir = join(opts.rootDir, "ws");
  const dataDir = join(opts.rootDir, "data");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cfg = AppConfigSchema.parse({
    telegram: { enabled: false },
    workspaces: {
      defaultWorkspace: wsDir,
      allowedRoots: [wsDir],
      allowCustomPaths: true,
    },
    runtimes: {
      defaultRuntime: "antigravity-cli",
      enabled: ["antigravity-cli"],
      overrides: opts.cliCommand
        ? {
            "antigravity-cli": {
              command: opts.cliCommand,
              env: { AGY_PATH: opts.cliCommand, ...opts.extraEnv },
            },
          }
        : {},
    },
    runtimeHost: {
      mode: "worker_socket",
      socketPath: opts.socketPath,
      requestTimeoutMs: 15_000,
      reconnectIntervalMs: 200,
    },
    session: {
      dataDir,
      defaultApprovalMode: "auto_all",
      defaultCodeMode: "off",
      healthCheckIntervalMs: 60_000,
    },
    webapp: {
      enabled: true,
      host: "127.0.0.1",
      port: 8788,
      allowedPrincipals: ["web:1001"],
      devBypassPrincipalId: "web:1001",
    },
  });
  cfg.webapp.port = 0;
  return cfg;
}

function writeFakeAgyCliScript(binDir: string, tokenFilePath: string): string {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "fake-agy");
  const script = `#!/usr/bin/env bun
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") {
  console.error("missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1");
  process.exit(2);
}

const args = process.argv.slice(2);
const tokenFile = ${JSON.stringify(tokenFilePath)};

if (args[0] === "login" && args[1] === "--status") {
  if (!existsSync(tokenFile)) {
    console.error("Error: not signed in; run 'agy login' to sign in");
    process.exit(1);
  }
  const email = readFileSync(tokenFile, "utf8").trim();
  if (!email) {
    console.error("Error: not signed in");
    process.exit(1);
  }
  console.log(\`Signed in as \${email} (Google OAuth).\`);
  process.exit(0);
}

if (args[0] === "logout") {
  if (existsSync(tokenFile)) rmSync(tokenFile, { force: true });
  console.log("Signed out.");
  process.exit(0);
}

if (args[0] === "login" && args[1] === "--no-browser") {
  const state = "real-state-xyz";
  console.log("Open this URL in a browser to sign in with Google:");
  console.log(\`  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=\${state}\`);
  console.log("Paste the authorization code (or full callback URL) and press Enter:");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const code = line.trim();
    if (!code) process.exit(1);
    const email = code.startsWith("user:") ? code.slice("user:".length) : "switched@example.com";
    writeFileSync(tokenFile, email + "\\n", "utf8");
    console.log(\`Successfully signed in as \${email}!\`);
    process.exit(0);
  });
} else {
  console.error("unsupported args:", args.join(" "));
  process.exit(1);
}
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("Remote auth real contract & dual-process worker integration", () => {
  test("injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 across ACP, CLI auth, and PTY terminal envs", () => {
    const acpEnv = withUnifiedRuntimeAuthEnv("antigravity-cli", { CUSTOM_KEY: "1" });
    expect(acpEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBe("1");
    expect(acpEnv.CUSTOM_KEY).toBe("1");

    const explicit = withUnifiedRuntimeAuthEnv("antigravity-cli", {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
    });
    expect(explicit[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBe("0");

    const codexEnv = withUnifiedRuntimeAuthEnv("codex-native", {});
    expect(codexEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBeUndefined();

    const cliEnv = buildCliAuthEnv({ TELEGRAM_BOT_TOKEN: "secret" }, { PATH: "/usr/bin" }, "antigravity-cli");
    expect(cliEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBe("1");
    expect(cliEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();

    const ptyEnv = buildSanitizedTerminalEnv({ TELEGRAM_BOT_TOKEN: "secret", PATH: "/usr/bin" });
    expect(ptyEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBe("1");
    expect(ptyEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });

  const agyPath = findExecutableInPath("agy");
  const testRealAgy = agyPath ? test : test.skip;

  testRealAgy(
    "real agy binary honors AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 under D-Bus and executes live headless login flow",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "tele-bot-real-agy-"));
      try {
        const fakeBus = "unix:path=/tmp/nonexistent-tele-bot-bus";
        const initReq =
          '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"test","version":"0.1"}}}\n' +
          '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}\n';

        // 1. Baseline without AGY_CLI_FORCE_FILE_TOKEN_STORAGE tries OS keyring when DBUS_SESSION_BUS_ADDRESS is set
        const baselineLog = join(tmp, "baseline.log");
        const baselineProc = Bun.spawn([agyPath!, "acp", "--log-file", baselineLog], {
          cwd: tmp,
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: tmp,
            DBUS_SESSION_BUS_ADDRESS: fakeBus,
          },
          stdin: new Blob([initReq]),
          stdout: "pipe",
          stderr: "pipe",
        });
        await Promise.race([baselineProc.exited, Bun.sleep(4000)]);
        try {
          baselineProc.kill();
        } catch {
          // already exited
        }
        const baselineLogText = existsSync(baselineLog) ? readFileSync(baselineLog, "utf8") : "";
        expect(baselineLogText).toContain("Failed to load stored token from keyring");

        // 2. Unified env forces file-based token storage even when DBUS_SESSION_BUS_ADDRESS is set
        const forcedLog = join(tmp, "forced.log");
        const unifiedEnv = withUnifiedRuntimeAuthEnv("antigravity-cli", {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: tmp,
          DBUS_SESSION_BUS_ADDRESS: fakeBus,
        }) as Record<string, string>;
        const forcedProc = Bun.spawn([agyPath!, "acp", "--log-file", forcedLog], {
          cwd: tmp,
          env: unifiedEnv,
          stdin: new Blob([initReq]),
          stdout: "pipe",
          stderr: "pipe",
        });
        await Promise.race([forcedProc.exited, Bun.sleep(4000)]);
        try {
          forcedProc.kill();
        } catch {
          // already exited
        }
        const forcedLogText = existsSync(forcedLog) ? readFileSync(forcedLog, "utf8") : "";
        expect(forcedLogText).toContain(
          "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
        );

        // 3. Real CliRuntimeAuthAdapter spawning real agy in isolated HOME (no fake spawner!)
        const adapter = new CliRuntimeAuthAdapter();
        const status = await adapter.checkStatus({
          runtimeId: "antigravity-cli",
          command: agyPath!,
          workspaceRoot: tmp,
          extraEnv: { HOME: tmp },
        });
        expect(status).not.toBeNull();
        expect(status!.loggedIn).toBe(false);

        const updates: RuntimeAuthFlowDto[] = [];
        const started = await adapter.startFlow({
          sessionId: "real-agy-sess",
          runtimeId: "antigravity-cli",
          runtimeName: "Antigravity",
          command: agyPath!,
          workspaceRoot: tmp,
          extraEnv: { HOME: tmp },
          onUpdate: (f) => updates.push(f),
        });
        expect(started.strategy).toBe("oauth_code_paste");

        await waitUntil(() => Boolean(adapter.getActiveFlow("real-agy-sess")?.authUrl), 8000);
        const awaiting = adapter.getActiveFlow("real-agy-sess")!;
        expect(awaiting.status).toBe("awaiting_url_code");
        expect(awaiting.authUrl).toContain("https://accounts.google.com/o/oauth2/auth");
        expect(awaiting.authUrl).toContain("antigravity.google%2Foauth-callback");

        const wrongState = await adapter.submitCode(
          "real-agy-sess",
          "https://antigravity.google/oauth-callback?code=abc&state=wrong-state",
        );
        expect(wrongState.ok).toBe(false);

        const realState = new URL(awaiting.authUrl!).searchParams.get("state")!;
        const submitted = await adapter.submitCode(
          "real-agy-sess",
          `https://antigravity.google/oauth-callback?code=4%2Fsynthetic-code&state=${encodeURIComponent(realState)}`,
        );
        expect(submitted.ok).toBe(true);

        await waitUntil(
          () => {
            const st = updates.at(-1)?.status;
            return st === "failed" || st === "succeeded";
          },
          8000,
        );
        // Synthetic code reaches real token exchange and fails cleanly without hanging
        expect(updates.at(-1)?.status).toBe("failed");
        await adapter.cancelFlow("real-agy-sess");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test("dual-process worker + HTTP + WS bidirectionally syncs Tailscale/external logins, account switches, and Mini App flows", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-dual-auth-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const tokenFile = join(tmp, "token.txt");
    const fakeCli = writeFakeAgyCliScript(join(tmp, "bin"), tokenFile);

    const config = createWorkerTestConfig({
      rootDir: tmp,
      socketPath,
      cliCommand: fakeCli,
      extraEnv: { TEST_MARKER: "1" },
    });

    const promptGate = createDeferred<void>();
    const promptEntered = createDeferred<void>();
    let releaseBusyPrompt = false;

    // Simulates real `agy acp` process: reads disk token ONCE on createSession, caches in memory.
    const receivedQuotaEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const acpClientFactory = (opts: AcpClientOptions): AcpClientLike => {
      if (opts.env?.[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY] !== "1") {
        throw new Error(`Missing ${ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY}=1 in AcpClient env`);
      }
      let connected = false;
      let sessionEmail: string | null = null;
      let acpSessId = "";
      let emitUpdate: ((p: any) => void) | undefined = opts.callbacks?.onSessionUpdate;

      return {
        get isConnected() {
          return connected;
        },
        get currentStatus() {
          return connected ? ("connected" as const) : ("disconnected" as const);
        },
        initializeResponse: {
          protocolVersion: 1,
          agentCapabilities: {},
          authMethods: [{ id: "oauth-personal", name: "Continue with Google", type: "oauth" }],
        } as any,
        resourceReport: null,
        async connect() {
          connected = true;
          return {
            ok: true,
            value: {
              status: "connected" as const,
              init: {
                protocolVersion: 1,
                agentCapabilities: {},
                authMethods: [{ id: "oauth-personal", name: "Continue with Google", type: "oauth" }],
              } as any,
            },
          };
        },
        async createSession() {
          const email = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
          if (!email) {
            return {
              ok: false,
              error: {
                code: "UNAUTHORIZED",
                message: "Authentication required",
                nextAction: "authenticate",
                retryable: false,
              },
            };
          }
          sessionEmail = email;
          acpSessId = `acp-${crypto.randomUUID().slice(0, 8)}`;
          return {
            ok: true,
            value: {
              sessionId: acpSessId,
              restoreMethod: "new",
              configOptions: [],
              availableCommands: [],
              prompt: async (text: string) => {
                if (text.includes("HOLD_BUSY") && !releaseBusyPrompt) {
                  promptEntered.resolve();
                  await promptGate.promise;
                }
                emitUpdate?.({
                  sessionId: acpSessId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `Answered as ${sessionEmail}` },
                  },
                });
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: [] }),
            } as any,
          };
        },
        async getQuota(arg?: unknown) {
          const maybeOpts = typeof arg === "object" && arg !== null
            ? (arg as { env?: Record<string, string | undefined> })
            : undefined;
          receivedQuotaEnvs.push(maybeOpts?.env);
          if (!sessionEmail) return null;
          return {
            runtimeId: "antigravity-cli",
            status: "ok",
            updatedAt: Date.now(),
            account: { email: sessionEmail, plan: "Pro" },
            primaryWindow: { label: "5h", percentLeft: 95 },
          };
        },
        getAvailableCommands: () => [],
        async disconnect() {
          connected = false;
        },
      };
    };

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();

    let gw: AppContainer | null = null;
    let ws: WebSocket | null = null;
    const wsEvents: WebAppRealtimeEvent[] = [];

    try {
      gw = createAppContainer({ config, dbPath });
      await gw.start();
      const port = gw.httpServer.port!;
      const baseUrl = `http://127.0.0.1:${port}`;
      const headers = { "x-dev-bypass": "1", "content-type": "application/json" };

      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?devBypass=1`);
      const wsHello = createDeferred<void>();
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as WebAppRealtimeEvent;
        wsEvents.push(parsed);
        if (parsed.type === "hello") wsHello.resolve();
      };
      await wsHello.promise;

      // --- Scenario A: Start unauthenticated -> external/Tailscale login -> auth/status auto-syncs ACP ---
      const createResA = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ runtimeId: "antigravity-cli", workspacePath: config.workspaces.defaultWorkspace }),
      }).then((r) => r.json() as Promise<{ ok: boolean; session: { id: string } }>);
      expect(createResA.ok).toBe(true);
      const sessA = createResA.session.id;

      const stateBeforeA = await fetch(`${baseUrl}/api/sessions/${sessA}/state`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(stateBeforeA.view.connectionStatus).toBe("awaiting_auth");

      // Simulate external login via Tailscale SSH writing disk token directly
      writeFileSync(tokenFile, "alice@example.com\n", "utf8");

      const statusSyncA = await fetch(`${baseUrl}/api/sessions/${sessA}/auth/status`, { headers }).then(
        (r) => r.json() as Promise<{ status: RuntimeAuthStatusDto }>,
      );
      expect(statusSyncA.status.loggedIn).toBe(true);
      expect(statusSyncA.status.synced).toBe(true);
      expect(statusSyncA.status.accountLabel).toBe("alice@example.com");

      const stateAfterA = await fetch(`${baseUrl}/api/sessions/${sessA}/state`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(stateAfterA.view.connectionStatus).toBe("connected");
      expect(stateAfterA.view.quota?.account?.email).toBe("alice@example.com");
      expect(stateAfterA.view.lastError).toBeUndefined();

      // --- Scenario B: Account switch on disk (alice -> bob -> alice) across sibling & busy sessions ---
      writeFileSync(tokenFile, "bob@example.com\n", "utf8");
      const sessB = (
        await fetch(`${baseUrl}/api/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ runtimeId: "antigravity-cli", workspacePath: config.workspaces.defaultWorkspace }),
        }).then((r) => r.json() as Promise<{ session: { id: string } }>)
      ).session.id;
      const sessBusy = (
        await fetch(`${baseUrl}/api/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ runtimeId: "antigravity-cli", workspacePath: config.workspaces.defaultWorkspace }),
        }).then((r) => r.json() as Promise<{ session: { id: string } }>)
      ).session.id;

      // Make sessA & sessB both hold bob in worker memory
      await fetch(`${baseUrl}/api/sessions/${sessA}/auth/status`, { headers });
      const bBob = await fetch(`${baseUrl}/api/sessions/${sessB}/state?connect=1`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(bBob.view.quota?.account?.email).toBe("bob@example.com");

      // Start a mid-turn prompt on sessBusy
      await fetch(`${baseUrl}/api/sessions/${sessBusy}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "HOLD_BUSY" }),
      });
      await promptEntered.promise;

      // User switches account externally via Tailscale back to alice
      writeFileSync(tokenFile, "alice@example.com\n", "utf8");
      const statusSwitch = await fetch(`${baseUrl}/api/sessions/${sessA}/auth/status`, { headers }).then(
        (r) => r.json() as Promise<{ status: RuntimeAuthStatusDto }>,
      );
      expect(statusSwitch.status.synced).toBe(true);
      expect(statusSwitch.status.accountLabel).toBe("alice@example.com");

      // Idle sibling sessB was invalidated in Worker and reconnects onto alice (NOT stuck on bob!)
      const bReconnected = await fetch(`${baseUrl}/api/sessions/${sessB}/state?connect=1`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(bReconnected.view.connectionStatus).toBe("connected");
      expect(bReconnected.view.quota?.account?.email).toBe("alice@example.com");

      // Busy session was NOT interrupted mid-turn
      releaseBusyPrompt = true;
      promptGate.resolve();
      await waitUntil(
        () => wsEvents.some((e) => e.type === "turn_finished" && e.sessionId === sessBusy),
        5000,
      );
      const busyFinish = wsEvents.find(
        (e) => e.type === "turn_finished" && e.sessionId === sessBusy,
      ) as Extract<WebAppRealtimeEvent, { type: "turn_finished" }>;
      expect(busyFinish.turn?.phase).toBe("done");
      expect(busyFinish.turn?.answerMarkdown).toContain("bob@example.com");

      // --- Scenario C: Mini App one-tap logoutFirst account switch via HTTP + WS ---
      const startRes = await fetch(`${baseUrl}/api/sessions/${sessA}/auth/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ logoutFirst: true }),
      }).then((r) => r.json() as Promise<{ ok: boolean; flow: RuntimeAuthFlowDto }>);
      expect(startRes.ok).toBe(true);
      expect(existsSync(tokenFile)).toBe(false);

      await waitUntil(
        () =>
          wsEvents.some(
            (e) =>
              e.type === "auth_flow_updated" &&
              e.payload.flowId === startRes.flow.flowId &&
              e.payload.status === "awaiting_url_code" &&
              Boolean(e.payload.authUrl),
          ),
        5000,
      );

      const codeRes = await fetch(`${baseUrl}/api/sessions/${sessA}/auth/code`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          code: "https://antigravity.google/oauth-callback?code=user%3Acarol%40example.com&state=real-state-xyz",
        }),
      }).then((r) => r.json() as Promise<{ ok: boolean }>);
      expect(codeRes.ok).toBe(true);

      await waitUntil(
        () =>
          wsEvents.some(
            (e) =>
              e.type === "auth_flow_updated" &&
              e.payload.flowId === startRes.flow.flowId &&
              e.payload.status === "succeeded",
          ),
        5000,
      );

      const stateAfterSwitch = await fetch(`${baseUrl}/api/sessions/${sessA}/state`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(stateAfterSwitch.view.connectionStatus).toBe("connected");
      expect(stateAfterSwitch.view.quota?.account?.email).toBe("carol@example.com");

      // --- Scenario D: External logout propagates back to Worker & Mini App ---
      rmSync(tokenFile, { force: true });
      const statusAfterLogout = await fetch(`${baseUrl}/api/sessions/${sessA}/auth/status`, {
        headers,
      }).then((r) => r.json() as Promise<{ status: RuntimeAuthStatusDto }>);
      expect(statusAfterLogout.status.loggedIn).toBe(false);
      expect(statusAfterLogout.status.synced).toBe(true);

      const stateAfterLogout = await fetch(`${baseUrl}/api/sessions/${sessA}/state`, { headers }).then(
        (r) => r.json() as Promise<{ view: SessionRuntimeViewDto }>,
      );
      expect(stateAfterLogout.view.connectionStatus).toBe("idle");
      expect(stateAfterLogout.view.quota).toBeNull();

      // Verify probeQuotaCompat always receives full process env + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (not a stripped object)
      const populatedQuotaEnvs = receivedQuotaEnvs.filter(
        (env): env is Record<string, string | undefined> => Boolean(env),
      );
      expect(populatedQuotaEnvs.length).toBeGreaterThan(0);
      for (const qEnv of populatedQuotaEnvs) {
        expect(qEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV_KEY]).toBe("1");
        expect(typeof qEnv.PATH).toBe("string");
        expect(qEnv.PATH).toBe(process.env.PATH);
        if (process.env.HOME) {
          expect(qEnv.HOME).toBe(process.env.HOME);
        }
      }
    } finally {
      ws?.close();
      await gw?.dispose();
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
