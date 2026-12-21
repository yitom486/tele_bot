import { expect, test } from "bun:test";
import type { AcpClientOptions } from "@yitom/acp-client";
import { agentRuntime, underMemoryPressure } from "../src/acp/session-memory";
import { resolveRuntimeInfo } from "../src/acp/runtime-catalog";
import { SessionManager } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import { FakeAcpController, fixtureQuota } from "./integration/harness";

function setup(settings: Record<string, number> = {}, env: Record<string, string> = {}) {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const config = AppConfigSchema.parse({
    telegram: { enabled: false },
    runtimes: { overrides: { "codex-native": { env } } },
    session: { idleTimeoutMs: 900_000, pressureIdleTimeoutMs: 300_000, ...settings },
  });
  const acp = new FakeAcpController();
  const factory = acp.createFactory();
  const clients: AcpClientOptions[] = [];
  const manager = new SessionManager(config, repo, {
    onPermissionPrompt: async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { outcome: "cancelled" };
    },
  }, (opts) => {
    clients.push(opts);
    return factory(opts);
  }, [], fixtureQuota);
  const create = (threadId: number) => repo.createSessionRecord({
    chatId: 1, threadId, runtimeId: "codex-native", workspaceRoot: process.cwd(), title: "idle test",
  }).id;
  return {
    repo, acp, manager, clients, create,
    async [Symbol.asyncDispose]() { await manager.disposeAll(); db.close(); },
  };
}

test("pressure releases one oldest idle connection, preserving IDs and queued prompts", async () => {
  await using h = setup();
  const [queued, first, second] = [1, 2, 3].map(h.create);
  for (const id of [queued, first, second]) await h.manager.openOrRestoreSession(id);
  h.repo.enqueuePendingPrompt({ sessionId: queued, mode: "follow_up", promptText: "next", displayPrompt: "next" });
  const original = h.repo.getSessionById(first)?.acpSessionId;
  const now = Date.now();
  await h.manager.runHealthCheckTick({ now: now + 301_000, pressure: false });
  await h.manager.runHealthCheckTick({ now: now + 299_000, pressure: true });
  expect(h.acp.spawned.every(c => !c.disconnectedReasons.length)).toBe(true);
  await h.manager.runHealthCheckTick({ now: now + 301_000, pressure: true });
  expect(h.acp.spawned.map(c => c.disconnectedReasons.length)).toEqual([0, 1, 0]);
  expect(h.repo.getSessionById(first)?.acpSessionId).toBe(original);
  expect(h.repo.listPendingPrompts(queued)).toHaveLength(1);
  const reopened = await h.manager.openOrRestoreSession(first);
  expect(reopened.ok && reopened.value.lastRestoreMethod).toBe("resume");
});

test("busy and queued sessions survive both idle deadlines", async () => {
  await using h = setup();
  const active = h.create(1);
  const queued = h.create(2);
  await h.manager.openOrRestoreSession(queued);
  h.repo.enqueuePendingPrompt({ sessionId: queued, mode: "steer", promptText: "next", displayPrompt: "next" });
  h.acp.resetGate();
  h.acp.nextScript = { waitForGate: true };
  const pending = h.manager.sendPrompt(active, "work", undefined);
  await h.acp.waitUntilGateEntered();
  try {
    await h.manager.runHealthCheckTick({ now: Date.now() + 3600_000, pressure: true });
    expect(h.acp.spawned.every(c => !c.disconnectedReasons.length)).toBe(true);
    expect(h.manager.getRuntimeView(active)?.isTurnRunning).toBe(true);
  } finally {
    h.acp.releaseGate();
    await pending;
  }
});

test.skipIf(process.platform !== "linux")("each managed agent gets a distinct soft memory scope without rewriting argv", async () => {
  await using h = setup({ agentMemoryHighMiB: 3072 });
  for (const n of [1, 2]) await h.manager.openOrRestoreSession(h.create(n));
  const units = h.clients.map(({ runtime }) => {
    if (!runtime || typeof runtime === "string" || !("command" in runtime)) throw Error("Expected runtime");
    expect(runtime.command).toBe("/usr/bin/systemd-run");
    expect(runtime.args).toContain("--property=MemoryHigh=3072M");
    expect(runtime.args).toContain("--expand-environment=no");
    expect(runtime.args.slice(-3)).toEqual(["--", "codex", "app-server"]);
    expect(runtime.args.some(x => x.includes("MemoryMax"))).toBe(false);
    return runtime.args.find(x => x.startsWith("--unit="));
  });
  expect(new Set(units).size).toBe(2);
});

test("pressure ignores swap alone, missing counters and transient stalls", () => {
  const info = "MemTotal:  1000 kB\nMemAvailable:  780 kB\nSwapFree: 0 kB\n";
  expect(underMemoryPressure(info, "full avg10=30.10 avg60=1.70 avg300=1.13")).toBe(false);
  expect(underMemoryPressure(info, "some avg10=20.01 avg60=9.95\nfull avg10=10.00 avg60=3.10")).toBe(true);
  expect(underMemoryPressure(info.replace("780", "150"), "")).toBe(true);
  expect(underMemoryPressure("", "")).toBe(false);
});

test("isolation is opt-in and leaves runtimes with their own launcher intact", () => {
  const codex = resolveRuntimeInfo("codex-native")!;
  const embedded = resolveRuntimeInfo("claude-sdk")!;
  expect(agentRuntime(codex, 0)).toBe(codex);
  expect(agentRuntime(embedded, 3072)).toBe(embedded);
  const config = AppConfigSchema.parse({ telegram: { enabled: false } });
  expect(config.session.agentMemoryHighMiB).toBe(0);
  expect(config.session.buildJobs).toBe(0);
  expect(config.session.pressureIdleTimeoutMs).toBe(0);
});

test("an approval without a running prompt stays alive until the request settles", async () => {
  await using h = setup();
  const id = h.create(1);
  await h.manager.openOrRestoreSession(id);
  const controller = new AbortController();
  const pending = h.clients[0].callbacks!.onPermissionRequest!({
    kind: "question", nonAutoApprovable: true, signal: controller.signal,
    params: { options: [{ kind: "allow_once", optionId: "ok", name: "OK" }] },
  });
  try {
    await h.manager.runHealthCheckTick({ now: Date.now() + 3600_000, pressure: true });
    expect(h.acp.spawned[0].disconnectedReasons).toEqual([]);
  } finally {
    controller.abort();
    await pending;
  }
  await h.manager.runHealthCheckTick({ now: Date.now() + 3600_000, pressure: false });
  expect(h.acp.spawned[0].disconnectedReasons).toEqual(["idle timeout"]);
});

test("disabling the early deadline leaves ordinary idle reclamation intact", async () => {
  await using h = setup({ pressureIdleTimeoutMs: 0 });
  const id = h.create(1);
  await h.manager.openOrRestoreSession(id);
  await h.manager.runHealthCheckTick({ now: Date.now() + 350_000, pressure: true });
  expect(h.acp.spawned[0].disconnectedReasons).toEqual([]);
  await h.manager.runHealthCheckTick({ now: Date.now() + 901_000, pressure: false });
  expect(h.acp.spawned[0].disconnectedReasons).toEqual(["idle timeout"]);
});

test("managed sessions supply opt-in parallel build defaults without replacing explicit limits", async () => {
  await using h = setup({ buildJobs: 2 }, { CARGO_BUILD_JOBS: "3" });
  await h.manager.openOrRestoreSession(h.create(1));
  expect(h.clients[0].env?.CARGO_BUILD_JOBS).toBe("3");
  for (const key of ["RUST_TEST_THREADS", "CMAKE_BUILD_PARALLEL_LEVEL", "CTEST_PARALLEL_LEVEL"]) {
    expect(h.clients[0].env?.[key]).toBe(process.env[key] ?? "2");
  }
});
