import { describe, expect, test } from "bun:test";
import {
  CliRuntimeAuthAdapter,
  extractAuthUrl,
  extractDeviceCode,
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

    const spawner: AuthProcessSpawner = ({ cmd }) => {
      expect(cmd).toEqual(["agy", "login", "--no-browser"]);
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

    const submitRes = await adapter.submitCode("sess-agy", "4/0A-auth-code-secret");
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
