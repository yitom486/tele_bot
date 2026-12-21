import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AcpWorkerServer } from "../src/worker/acp-worker-server";
import { RemoteAcpRuntimeAdapter } from "../src/adapters/remote-acp-runtime.adapter";
import { FakeAcpController } from "./integration/harness";
import { expect, test } from "bun:test";
import type { AcpClientOptions, AcpSessionHandle, AcpAgentCapabilities } from "@yitom/acp-client";
import { CodexCompaction } from "../src/acp/codex-compaction";
import { SessionManager, type AcpClientLike } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";

function fixture(returnedId = "original") {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, title: "long history", workspaceRoot: "/tmp",
    runtimeId: "codex-native", acpSessionId: "original", approvalMode: "ask",
  });
  const config = AppConfigSchema.parse({ telegram: { enabled: false } });
  let callbacks: AcpClientOptions["callbacks"];
  let options: Parameters<AcpClientLike["createSession"]>[0];
  const started = Promise.withResolvers<void>();
  let changes = 0;
  const manager = new SessionManager(config, repo, { onConfigOrMetaChanged() { changes++; } }, (opts) => {
    callbacks = opts.callbacks;
    const init = { protocolVersion: 1, agentCapabilities: {} };
    return {
      isConnected: true, currentStatus: "connected", initializeResponse: init, resourceReport: null,
      capabilities: { compaction: true } as AcpAgentCapabilities,
      connect: async () => ({ ok: true, value: { status: "connected", init } }),
      async createSession(input) {
        options = input;
        callbacks?.onNativeNotification?.({
          sessionId: "original", method: "thread/tokenUsage/updated",
          params: { tokenUsage: { last: { totalTokens: 2100 }, modelContextWindow: 50000 } },
        });
        callbacks?.onNativeNotification?.({
          sessionId: "foreign", method: "thread/tokenUsage/updated",
          params: { tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 50000 } },
        });
        return { ok: true, value: {
          sessionId: returnedId, restoreMethod: returnedId === "original" ? "resume" : "new",
          configOptions: [], availableCommands: [],
          async compact() {
            started.resolve();
            return { ok: true, value: {} };
          },
        } as unknown as AcpSessionHandle };
      },
      async disconnect() {},
      async getQuota() { return null; },
      getAvailableCommands: () => [],
    };
  }, [], async () => null);
  return {
    async [Symbol.asyncDispose]() { await manager.disposeAll(); db.close(); },
    manager, repo, id, started: started.promise, options: () => options,
    notify(method: string, params: Record<string, unknown>, sessionId = "original") {
      callbacks?.onNativeNotification?.({ method, params, sessionId });
    },
    changes: () => changes,
    usage() {
      callbacks?.onSessionUpdate?.({
        sessionId: "original", update: { sessionUpdate: "context_usage", usedTokens: 1100, maxTokens: 50000 },
      });
    },
    logged: () => repo.listEventLogs(id).some((event) => event.kind === "session_compacted"),
  };
}

test("Codex resumes without replaying all turns or creating a replacement", async () => {
  await using f = fixture();
  expect((await f.manager.openOrRestoreSession(f.id)).ok).toBe(true);
  expect(f.manager.getRuntimeView(f.id)?.contextUsage).toEqual({ used: 2100, size: 50000 });
  expect(f.options()).toMatchObject({
    resumeSessionId: "original", restorePolicy: "restore-only", nativeOptions: { excludeTurns: true },
  });
});

test("a fallback handle never overwrites the existing Codex binding", async () => {
  await using f = fixture("replacement");
  expect((await f.manager.openOrRestoreSession(f.id)).ok).toBe(false);
  expect(f.repo.getSessionById(f.id)?.acpSessionId).toBe("original");
});

test("compact acceptance and foreign notifications do not imply success", async () => {
  await using f = fixture();
  const pending = f.manager.compactSession(f.id);
  await f.started;
  await f.manager.runHealthCheckTick({ now: Date.now() + 3_600_000, pressure: true });
  f.notify("thread/compacted", {}, "other");
  await Bun.sleep(0);
  expect(f.logged()).toBe(false);
  expect((await f.manager.compactSession(f.id)).ok).toBe(false);
  expect((await f.manager.sendPrompt(f.id, "wait", undefined)).ok).toBe(false);
  f.notify("item/started", { turnId: "a", item: { type: "contextCompaction" } });
  f.notify("turn/completed", { turn: { id: "b", status: "failed" } });
  f.notify("item/completed", { turnId: "a", item: { type: "contextCompaction" } });
  f.notify("turn/completed", { turn: { id: "a", status: "completed" } });
  expect((await pending).ok).toBe(true);
  expect(f.logged()).toBe(true);
});

test("failed compaction is reported without recording a success", async () => {
  await using f = fixture();
  const pending = f.manager.compactSession(f.id);
  await f.started;
  f.notify("turn/started", { turn: { id: "a" } });
  f.notify("turn/completed", { turn: { id: "a", status: "failed" } });
  expect((await pending).ok).toBe(false);
  expect(f.logged()).toBe(false);
});

test("closing the client settles a pending compaction", async () => {
  await using f = fixture();
  const pending = f.manager.compactSession(f.id);
  await f.started;
  await f.manager.disconnectSession(f.id);
  expect((await pending).ok).toBe(false);
  expect(f.logged()).toBe(false);
});

test("an unconfirmed Codex compaction expires without a success", async () => {
  const pending = new CodexCompaction("original", 5);
  try {
    pending.notify({ sessionId: "original", method: "turn/started", params: { turn: { id: "a" } } });
    pending.notify({ sessionId: "original", method: "turn/completed", params: { turn: { id: "b", status: "completed" } } });
    expect((await pending.result)?.message).toContain("尚未收到");
  } finally {
    pending.close();
  }
});

test("a stale success cannot mask the failure of the compaction turn", async () => {
  await using f = fixture();
  const pending = f.manager.compactSession(f.id);
  await f.started;
  f.notify("turn/started", { turn: { id: "current" } });
  f.notify("thread/compacted", { turnId: "prior" });
  f.notify("item/completed", { turnId: "current", item: { type: "contextCompaction" } });
  f.notify("turn/completed", { turn: { id: "current", status: "interrupted" } });
  expect((await pending).ok).toBe(false);
  expect(f.logged()).toBe(false);
});

test("late usage after resume refreshes the gateway even without an active turn", async () => {
  await using f = fixture();
  await f.manager.openOrRestoreSession(f.id);
  const previous = f.changes();
  f.usage();
  expect(f.manager.getRuntimeView(f.id)?.contextUsage?.used).toBe(1100);
  expect(f.changes()).toBe(previous + 1);
});

test("worker open receipts cannot roll the gateway back past a newer usage snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-usage-"));
  const config = AppConfigSchema.parse({ telegram: { enabled: false }, session: { dataDir: dir } });
  const fake = new FakeAcpController().createFactory();
  let callbacks: AcpClientOptions["callbacks"];
  const worker = new AcpWorkerServer({
    config, dbPath: ":memory:", socketPath: join(dir, "worker.sock"), quotaProbe: async () => null,
    acpClientFactory(opts) { callbacks = opts.callbacks; return fake(opts); },
  });
  const repo = new BotRepository(worker.db);
  const remote = new RemoteAcpRuntimeAdapter(config, repo, {}, worker.socketPath);
  try {
    const { id } = repo.createSessionRecord({
      chatId: 1, threadId: 1, title: "late usage", workspaceRoot: dir, runtimeId: "codex-native",
      acpSessionId: "original", approvalMode: "ask",
    });
    const manager = worker.sessionManager;
    const open = manager.openOrRestoreSession.bind(manager);
    let tokens = 0;
    manager.openOrRestoreSession = async (sid) => {
      const result = await open(sid);
      callbacks?.onSessionUpdate?.({
        sessionId: "original",
        update: { sessionUpdate: "context_usage", usedTokens: ++tokens, maxTokens: 50000 },
      });
      return result;
    };
    await worker.start();
    await remote.connect();
    for (const method of ["openOrRestoreSession", "reconnectSession"] as const) {
      const res = await remote[method](id);
      expect(res.ok && res.value.contextUsage?.used).toBe(tokens);
      expect(remote.getRuntimeView(id)?.contextUsage?.used).toBe(tokens);
    }
  } finally {
    await remote.disposeAll();
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
