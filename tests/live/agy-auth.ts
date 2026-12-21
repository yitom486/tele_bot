// Explicit live acceptance only. This command contacts the actual OAuth endpoint.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutableInPath } from "../../src/acp/runtime-catalog";
import { CliRuntimeAuthAdapter } from "../../src/adapters/cli-runtime-auth.adapter";
import type { RuntimeAuthFlowDto } from "../../src/shared/contracts";
import { withUnifiedRuntimeAuthEnv } from "../../src/shared/gateway-env";

if (!import.meta.main) throw new Error("Run bun run test:live:agy explicitly");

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

const agyPath = findExecutableInPath("agy");
assert(agyPath, "Live acceptance requires agy in PATH");
const tmp = mkdtempSync(join(tmpdir(), "tele-bot-real-agy-"));
const adapter = new CliRuntimeAuthAdapter();
const isolatedEnv = {
  HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp, XDG_DATA_HOME: tmp,
  XDG_CACHE_HOME: tmp, AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/nonexistent-tele-bot-bus",
};
try {
  const initReq = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "test", version: "0.1" },
    } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmp, mcpServers: [] } },
  ].map((request) => JSON.stringify(request) + "\n").join("");

  const inspectStorage = async (mode: "baseline" | "forced") => {
    const log = join(tmp, mode + ".log");
    const base = { PATH: process.env.PATH, ...isolatedEnv };
    const proc = Bun.spawn([agyPath, "acp", "--log-file", log], {
      cwd: tmp,
      env: mode === "forced" ? withUnifiedRuntimeAuthEnv("antigravity-cli", base) : base,
      stdin: new Blob([initReq]),
      stdout: "ignore",
      stderr: "ignore",
      timeout: 4000,
      killSignal: "SIGKILL",
    });
    await proc.exited;
    return readFileSync(log, "utf8");
  };
  const baseline = await inspectStorage("baseline");
  assert(baseline.includes("Failed to load stored token from keyring"));
  const forced = await inspectStorage("forced");
  assert(forced.includes("Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set"));

  // Exercise the headless flow with a synthetic code in the disposable home.
  const status = await adapter.checkStatus({
    runtimeId: "antigravity-cli",
    command: agyPath,
    workspaceRoot: tmp,
    extraEnv: isolatedEnv,
  });
  assert(status);
  assert.equal(status.loggedIn, false);

  const updates: RuntimeAuthFlowDto[] = [];
  const started = await adapter.startFlow({
    sessionId: "real-agy-sess",
    runtimeId: "antigravity-cli",
    runtimeName: "Antigravity",
    command: agyPath,
    workspaceRoot: tmp,
    extraEnv: isolatedEnv,
    onUpdate: (f) => updates.push(f),
  });
  assert.equal(started.strategy, "oauth_code_paste");

  await waitUntil(() => Boolean(adapter.getActiveFlow("real-agy-sess")?.authUrl), 8000);
  const awaiting = adapter.getActiveFlow("real-agy-sess");
  assert(awaiting?.authUrl);
  assert.equal(awaiting.status, "awaiting_url_code");
  assert(awaiting.authUrl.includes("https://accounts.google.com/o/oauth2/auth"));
  assert(awaiting.authUrl.includes("antigravity.google%2Foauth-callback"));

  const wrongState = await adapter.submitCode(
    "real-agy-sess",
    "https://antigravity.google/oauth-callback?code=abc&state=wrong-state",
  );
  assert.equal(wrongState.ok, false);

  const realState = new URL(awaiting.authUrl).searchParams.get("state");
  assert(realState);
  const submitted = await adapter.submitCode(
    "real-agy-sess",
    `https://antigravity.google/oauth-callback?code=4%2Fsynthetic-code&state=${encodeURIComponent(realState)}`,
  );
  assert.equal(submitted.ok, true);

  await waitUntil(
    () => {
      const st = updates.at(-1)?.status;
      return st === "failed" || st === "succeeded";
    },
    8000,
  );
  // Synthetic code reaches real token exchange and fails cleanly without hanging
  assert.equal(updates.at(-1)?.status, "failed");
  console.log("PASS isolated agy credential storage and headless OAuth rejection");
} finally {
  adapter.disposeAll();
  rmSync(tmp, { recursive: true, force: true });
}
