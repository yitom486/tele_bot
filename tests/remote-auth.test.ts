import { describe, expect, test } from "bun:test";
import {
  CliRuntimeAuthAdapter,
  buildCliAuthEnv,
  extractAuthUrl,
  extractDeviceCode,
  formatAuthSpawnError,
  normalizeOAuthCodeInput,
  parseAuthStatusOutput,
  resolveAuthStatusCommand,
  resolveHeadlessAuthStrategy,
  resolveLogoutCommand,
  stripAnsi,
  type AuthProcessSpawner,
} from "../src/adapters/cli-runtime-auth.adapter";
import type { RuntimeAuthFlowDto } from "../src/shared/contracts";

function createFakeStream() {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    stream,
    push(text: string) {
      controller?.enqueue(encoder.encode(text));
    },
    close() {
      try {
        controller?.close();
      } catch {
        // already closed
      }
    },
  };
}

describe("Universal + specialized remote runtime auth", () => {
  test("buildCliAuthEnv keeps PATH/HOME and strips gateway secrets for Bun.spawn", () => {
    const env = buildCliAuthEnv(
      {
        PATH: "/custom/bin",
        HOME: "/home/tester",
        TELEGRAM_BOT_TOKEN: "gateway-secret",
        TELE_BOT_WEBHOOK_SECRET: "gateway-secret",
        OPENAI_API_KEY: "runtime-key",
      },
      {
        PATH: "/inherited/bin",
        HOME: "/home/tester",
        TELEGRAM_BOT_TOKEN: "gateway-secret",
        OPENAI_API_KEY: "runtime-key",
      },
    );

    expect(env.PATH).toContain("/custom/bin");
    expect(env.PATH?.length).toBeGreaterThan(0);
    expect(env.HOME).toBe("/home/tester");
    expect(env.TERM).toBe("dumb");
    expect(env.CI).toBe("1");
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.TELE_BOT_WEBHOOK_SECRET).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBe("runtime-key");
  });

  test("formats missing executable errors with actionable override guidance", () => {
    const message = formatAuthSpawnError("agy", new Error('Executable not found in $PATH: "agy"'));
    expect(message).toContain("agy");
    expect(message).toContain("runtimes.overrides");
    expect(message).toContain("PATH");
  });

  test("normalizes callback URLs, validates state and rejects provider errors", () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?state=state-123";

    expect(
      normalizeOAuthCodeInput(
        "https://antigravity.google/oauth-callback?code=4%2F0A-auth-code&state=state-123",
        authUrl,
      ),
    ).toEqual({ ok: true, code: "4/0A-auth-code" });
    expect(normalizeOAuthCodeInput("  raw-code-123  ")).toEqual({
      ok: true,
      code: "raw-code-123",
    });

    const stale = normalizeOAuthCodeInput(
      "https://antigravity.google/oauth-callback?code=old&state=old-state",
      authUrl,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("state");

    const denied = normalizeOAuthCodeInput(
      "https://antigravity.google/oauth-callback?error=access_denied&error_description=cancelled",
      authUrl,
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toContain("cancelled");

    expect(
      normalizeOAuthCodeInput("https://antigravity.google/oauth-callback?state=state-123", authUrl)
        .ok,
    ).toBe(false);
    expect(normalizeOAuthCodeInput("line1\nline2").ok).toBe(false);
  });

  test("parses signed-in output even when agy exits non-zero after a token refresh hiccup", () => {
    const status = parseAuthStatusOutput(
      "antigravity-cli",
      1,
      [
        "Signed in as alice@example.com (Google OAuth).",
        'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF',
      ].join("\n"),
    );
    expect(status.loggedIn).toBe(true);
    expect(status.accountLabel).toBe("alice@example.com");
    expect(status.stale).toBe(true);
    expect(status.error).toContain("could not verify saved credentials");

    const transientOnly = parseAuthStatusOutput(
      "antigravity-cli",
      1,
      'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF',
    );
    expect(transientOnly.loggedIn).toBe(false);
    expect(transientOnly.stale).toBe(true);
    expect(transientOnly.error).toContain("could not verify saved credentials");
  });

  test("reuses the last known account when a later status probe hits a transient EOF", async () => {
    const runs: Array<{ output: string; exit: number }> = [
      { output: "Signed in as alice@example.com (Google OAuth).\n", exit: 0 },
      {
        output:
          'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF\n',
        exit: 1,
      },
    ];
    let index = 0;
    const spawner: AuthProcessSpawner = () => {
      const run = runs[Math.min(index++, runs.length - 1)]!;
      const stdout = createFakeStream();
      const stderr = createFakeStream();
      setTimeout(() => {
        stdout.push(run.output);
        stdout.close();
        stderr.close();
      }, 0);
      return {
        stdout: stdout.stream,
        stderr: stderr.stream,
        stdin: null,
        exited: Promise.resolve(run.exit),
        kill: () => undefined,
      };
    };

    const adapter = new CliRuntimeAuthAdapter({ spawner });
    const first = await adapter.checkStatus({
      runtimeId: "antigravity-cli",
      command: "agy",
      workspaceRoot: process.cwd(),
    });
    expect(first?.loggedIn).toBe(true);
    expect(first?.accountLabel).toBe("alice@example.com");

    const second = await adapter.checkStatus({
      runtimeId: "antigravity-cli",
      command: "agy",
      workspaceRoot: process.cwd(),
    });
    expect(second?.loggedIn).toBe(true);
    expect(second?.accountLabel).toBe("alice@example.com");
    expect(second?.stale).toBe(true);
    expect(second?.error).toContain("could not verify saved credentials");
  });

  test("extractAuthUrl & extractDeviceCode parse real agy and codex CLI outputs", () => {
    const agyOutput = [
      "\u001b[1mOpen this URL in a browser to sign in with Google:\u001b[0m",
      "",
      "  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc",
      "",
      "Paste the authorization code (or full callback URL) and press Enter:",
    ].join("\n");

    expect(stripAnsi(agyOutput)).not.toContain("\u001b");
    expect(extractAuthUrl(agyOutput)).toBe(
      "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc",
    );
    expect(extractDeviceCode(agyOutput)).toBeUndefined();

    const codexOutput = [
      "Welcome to Codex [v0.177.3]",
      "1. Open this link in your browser and sign in to your account",
      "   https://auth.openai.com/codex/device",
      "",
      "2. Enter this one-time code (expires in 15 minutes)",
      "   XJZ9-8DQKX",
    ].join("\n");

    expect(extractAuthUrl(codexOutput)).toBe("https://auth.openai.com/codex/device");
    expect(extractDeviceCode(codexOutput)).toBe("XJZ9-8DQKX");
  });

  test("resolveHeadlessAuthStrategy maps all 5 runtimes + custom fallback accurately", () => {
    const agy = resolveHeadlessAuthStrategy("antigravity-cli", "agy");
    expect(agy.kind).toBe("oauth_code_paste");
    expect(agy.args).toEqual(["login", "--no-browser"]);

    const codex = resolveHeadlessAuthStrategy("codex-native", "codex");
    expect(codex.kind).toBe("device_code");
    expect(codex.args).toEqual(["login", "--device-auth"]);

    const claude = resolveHeadlessAuthStrategy("claude", "claude-agent-acp");
    expect(claude.kind).toBe("oauth_code_paste");
    expect(claude.command).toBe("claude");

    const opencode = resolveHeadlessAuthStrategy("opencode", "opencode");
    expect(opencode.kind).toBe("cli_interactive");
    expect(opencode.fallbackCommand).toBe("opencode auth login");

    const cursor = resolveHeadlessAuthStrategy("cursor-cli", "cursor-agent");
    expect(cursor.kind).toBe("device_code");
    expect(cursor.command).toBe("cursor-agent");

    const custom = resolveHeadlessAuthStrategy("my-custom-agent", "my-agent");
    expect(custom.kind).toBe("cli_interactive");
    expect(custom.fallbackCommand).toBe("my-agent login");
  });

  test("prefers universal ACP native non-terminal authenticate before CLI fallback", async () => {
    const updates: RuntimeAuthFlowDto[] = [];
    const acpCalls: string[] = [];
    let reconnected = false;

    const adapter = new CliRuntimeAuthAdapter();
    await adapter.startFlow({
      sessionId: "sess-acp",
      runtimeId: "custom-acp",
      runtimeName: "Custom ACP",
      workspaceRoot: process.cwd(),
      acpAuthMethods: [
        { id: "terminal-login", type: "terminal", name: "Terminal" },
        { id: "oauth-native", type: "oauth", name: "OAuth" },
      ],
      runAcpAuthenticate: async (methodId) => {
        acpCalls.push(methodId);
        return { ok: true, value: undefined };
      },
      onUpdate: (f) => updates.push(f),
      onSucceeded: () => {
        reconnected = true;
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(acpCalls).toEqual(["oauth-native"]);
    expect(reconnected).toBe(true);
    expect(updates.at(-1)?.strategy).toBe("acp_native");
    expect(updates.at(-1)?.status).toBe("succeeded");
  });

  test("handles Antigravity oauth_code_paste end-to-end (URL extract -> code submit -> succeeded -> reconnect)", async () => {
    const stdout = createFakeStream();
    const stderr = createFakeStream();
    const stdinWrites: string[] = [];
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });
    const captured: { env?: Record<string, string> } = {};

    const spawner: AuthProcessSpawner = ({ cmd, env }) => {
      expect(cmd).toEqual(["agy", "login", "--no-browser"]);
      captured.env = env as Record<string, string>;
      return {
        stdout: stdout.stream,
        stderr: stderr.stream,
        stdin: {
          write: (data) => {
            stdinWrites.push(typeof data === "string" ? data : new TextDecoder().decode(data));
            return 1;
          },
        },
        exited,
        kill: () => resolveExit(130),
      };
    };

    const adapter = new CliRuntimeAuthAdapter({ spawner });
    const updates: RuntimeAuthFlowDto[] = [];
    let reconnected = false;

    await adapter.startFlow({
      sessionId: "sess-agy",
      acpAuthMethods: [{ id: "google", name: "Google", type: "oauth" }],
      runAcpAuthenticate: async () => ({ ok: true, value: undefined }),
      runtimeId: "antigravity-cli",
      runtimeName: "Antigravity",
      workspaceRoot: process.cwd(),
      command: "agy",
      onUpdate: (f) => updates.push(f),
      onSucceeded: () => {
        reconnected = true;
      },
    });

    stdout.push(
      "Open this URL in a browser:\n  https://accounts.google.com/o/oauth2/auth?state=xyz\nPaste code:\n",
    );
    await new Promise((r) => setTimeout(r, 20));

    const awaiting = adapter.getActiveFlow("sess-agy");
    expect(awaiting?.status).toBe("awaiting_url_code");
    expect(awaiting?.authUrl).toBe("https://accounts.google.com/o/oauth2/auth?state=xyz");
    expect(awaiting?.needsCodeInput).toBe(true);
    expect(captured.env?.PATH?.length).toBeGreaterThan(0);
    expect(captured.env?.HOME?.length).toBeGreaterThan(0);

    const submitRes = await adapter.submitCode("sess-agy", "https://example.test/callback?code=4%2F0A-auth-code-secret&state=xyz");
    expect(submitRes.ok).toBe(true);
    expect(stdinWrites).toEqual(["4/0A-auth-code-secret\n"]);

    stdout.push("Successfully signed in!\n");
    stdout.close();
    stderr.close();
    resolveExit(0);
    await new Promise((r) => setTimeout(r, 20));

    expect(reconnected).toBe(true);
    expect(updates.at(-1)?.status).toBe("succeeded");
  });

  test("does not report success when reconnect rejects authentication", async () => {
    const adapter = new CliRuntimeAuthAdapter();
    const updates: RuntimeAuthFlowDto[] = [];
    await adapter.startFlow({
      sessionId: "failed", runtimeId: "custom", runtimeName: "Custom",
      workspaceRoot: process.cwd(),
      acpAuthMethods: [{ id: "oauth", name: "OAuth", type: "oauth" }],
      runAcpAuthenticate: async () => ({ ok: true, value: undefined }),
      onSucceeded: async () => { throw new Error("Authentication required"); },
      onUpdate: (flow) => updates.push(flow),
    });
    await Bun.sleep(10);
    expect(updates.some((flow) => flow.status === "succeeded")).toBe(false);
    expect(updates.at(-1)?.error).toBe("Authentication required");
  });

  test("handles Codex device_code flow and clean cancellation", async () => {
    const stdout = createFakeStream();
    const stderr = createFakeStream();
    let killed = false;
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });

    const spawner: AuthProcessSpawner = ({ cmd }) => {
      expect(cmd).toEqual(["codex", "login", "--device-auth"]);
      return {
        stdout: stdout.stream,
        stderr: stderr.stream,
        stdin: null,
        exited,
        kill: () => {
          killed = true;
          stdout.close();
          stderr.close();
          resolveExit(143);
        },
      };
    };

    const adapter = new CliRuntimeAuthAdapter({ spawner });
    const updates: RuntimeAuthFlowDto[] = [];

    await adapter.startFlow({
      sessionId: "sess-codex",
      runtimeId: "codex-native",
      runtimeName: "ChatGPT (Codex)",
      workspaceRoot: process.cwd(),
      command: "codex",
      onUpdate: (f) => updates.push(f),
    });

    stdout.push(
      "1. Open https://auth.openai.com/codex/device\n2. Enter code:\n   ABCD-9876\n",
    );
    await new Promise((r) => setTimeout(r, 20));

    const flow = adapter.getActiveFlow("sess-codex");
    expect(flow?.status).toBe("awaiting_device_code");
    expect(flow?.authUrl).toBe("https://auth.openai.com/codex/device");
    expect(flow?.deviceCode).toBe("ABCD-9876");
    expect(flow?.needsCodeInput).toBe(false);

    const cancelled = await adapter.cancelFlow("sess-codex");
    expect(cancelled).toBe(true);
    expect(killed).toBe(true);
    expect(updates.at(-1)?.status).toBe("cancelled");
  });

  test("failed agy logout stops switching even when ACP reports success", async () => {
    const commands: string[][] = [];
    const adapter = new CliRuntimeAuthAdapter({
      spawner: ({ cmd }) => {
        commands.push(cmd);
        return { exited: Promise.resolve(1), kill: () => undefined };
      },
    });
    const flow = await adapter.startFlow({
      sessionId: "logout-failed", runtimeId: "agy", runtimeName: "Antigravity",
      command: "agy", workspaceRoot: process.cwd(), logoutFirst: true,
      runAcpLogout: async () => ({ ok: true, value: undefined }),
      onUpdate: () => undefined,
    });
    expect(flow.status).toBe("failed");
    expect(commands).toEqual([["agy", "logout"]]);
  });

  test("surfaces actionable error when the auth CLI cannot be spawned", async () => {
    const adapter = new CliRuntimeAuthAdapter({
      spawner: () => {
        throw new Error('Executable not found in $PATH: "agy"');
      },
    });
    const flow = await adapter.startFlow({
      sessionId: "missing-cli",
      runtimeId: "antigravity-cli",
      runtimeName: "Antigravity",
      command: "agy",
      workspaceRoot: process.cwd(),
      onUpdate: () => undefined,
    });
    expect(flow.status).toBe("failed");
    expect(flow.error).toContain("runtimes.overrides");
    expect(flow.error).toContain("PATH");
  });

  test("parses auth status outputs and executes logoutFirst before starting account switch", async () => {
    const agyStatus = parseAuthStatusOutput(
      "antigravity-cli",
      0,
      "Signed in as alice@example.com (Google OAuth).",
    );
    expect(agyStatus.loggedIn).toBe(true);
    expect(agyStatus.accountLabel).toBe("alice@example.com");

    const codexStatus = parseAuthStatusOutput("codex-native", 0, "Logged in using ChatGPT");
    expect(codexStatus.loggedIn).toBe(true);
    expect(codexStatus.accountLabel).toBe("ChatGPT");

    const loggedOut = parseAuthStatusOutput("antigravity-cli", 1, "Not signed in.");
    expect(loggedOut.loggedIn).toBe(false);

    expect(resolveLogoutCommand("antigravity-cli", "agy")).toEqual(["agy", "logout"]);
    expect(resolveLogoutCommand("codex-native", "codex")).toEqual(["codex", "logout"]);
    expect(resolveAuthStatusCommand("antigravity-cli", "agy")).toEqual([
      "agy",
      "login",
      "--status",
    ]);

    const spawnedCmds: string[][] = [];
    const spawner: AuthProcessSpawner = ({ cmd }) => {
      spawnedCmds.push(cmd);
      const out = createFakeStream();
      const err = createFakeStream();
      if (cmd[1] === "logout") {
        out.push("Signed out.\n");
        out.close();
        err.close();
        return { stdout: out.stream, stderr: err.stream, stdin: null, exited: Promise.resolve(0), kill: () => undefined };
      }
      out.push("https://accounts.google.com/o/oauth2/auth?state=switch\n");
      return {
        stdout: out.stream,
        stderr: err.stream,
        stdin: { write: () => 1 },
        exited: new Promise<number>(() => undefined),
        kill: () => {
          out.close();
          err.close();
        },
      };
    };

    const adapter = new CliRuntimeAuthAdapter({ spawner });
    await adapter.startFlow({
      sessionId: "sess-switch",
      runtimeId: "antigravity-cli",
      runtimeName: "Antigravity",
      workspaceRoot: process.cwd(),
      command: "agy",
      logoutFirst: true,
      onUpdate: () => undefined,
    });

    expect(spawnedCmds).toEqual([
      ["agy", "logout"],
      ["agy", "login", "--no-browser"],
    ]);
    await adapter.cancelFlow("sess-switch");
  });
});
