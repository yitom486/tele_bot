import { describe, expect, test } from "bun:test";
import type { AcpClientOptions } from "@yitom/acp-client";
import { SessionManager, type AcpClientFactory } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import type { McpProviderPort } from "../src/ports/outbound";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import { FakeAcpController } from "./integration/harness";

function setup(providers: McpProviderPort[] = [], decorate?: (factory: AcpClientFactory) => AcpClientFactory) {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const config = AppConfigSchema.parse({ telegram: { botToken: "t", allowedUserIds: [1] } });
  const acp = new FakeAcpController();
  const factory = acp.createFactory();
  const manager = new SessionManager(config, repo, {}, decorate?.(factory) ?? factory, providers);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: process.cwd(), title: "lifecycle",
  });
  return {
    id, manager, acp, repo,
    async [Symbol.asyncDispose]() {
      await manager.disposeAll();
      db.close();
    },
  };
}

describe("ACP session lifecycle", () => {
  test("shutdown releases a late MCP attachment and prevents a late client launch", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let disposed = 0;
    await using h = setup([{
      id: "slow",
      async resolveForSession() {
        started.resolve();
        await resume.promise;
        return { mcpServers: [], dispose() { disposed++; } };
      },
    }]);
    const opening = h.manager.openOrRestoreSession(h.id);
    await started.promise;
    await h.manager.disposeAll();
    resume.resolve();
    expect((await opening).ok).toBe(false);
    expect(disposed).toBe(1);
    expect((await h.manager.openOrRestoreSession(h.id)).ok).toBe(false);
    expect(h.acp.spawned).toHaveLength(0);
  });

  test("a failed session open releases the client and all attachments even if one disposer throws", async () => {
    let disposed = 0;
    await using h = setup([
      { id: "bad", resolveForSession: () => ({ mcpServers: [], dispose() { throw Error("bad"); } }) },
      { id: "good", resolveForSession: () => ({ mcpServers: [], dispose() { disposed++; } }) },
    ], (factory) => (opts) => {
      const client = factory(opts);
      client.createSession = async () => ({ ok: false, error: { code: "INVALID_STATE", message: "failed" } });
      return client;
    });
    expect((await h.manager.openOrRestoreSession(h.id)).ok).toBe(false);
    expect(disposed).toBe(1);
    expect(h.acp.spawned[0].disconnectedReasons).toHaveLength(1);
  });

  test("callbacks from a replaced connection cannot approve requests or change the new session", async () => {
    const callbacks: NonNullable<AcpClientOptions["callbacks"]>[] = [];
    await using h = setup([], (factory) => (opts) => {
      if (opts.callbacks) callbacks.push(opts.callbacks);
      return factory(opts);
    });
    await h.manager.openOrRestoreSession(h.id);
    await h.manager.reconnectSession(h.id);
    expect(callbacks).toHaveLength(2);
    const request = {
      signal: new AbortController().signal,
      params: { options: [{ optionId: "once", kind: "allow_once", name: "Allow" }] },
    };
    expect(await callbacks[0].onPermissionRequest?.(request)).toEqual({ outcome: "cancelled" });
    expect(await callbacks[1].onPermissionRequest?.(request)).toEqual({ outcome: "selected", optionId: "once" });
    callbacks[0].onStatusChange?.("error", "stale");
    expect(h.manager.getRuntimeView(h.id)?.lastError).toBeUndefined();
  });

  test("archiving during createSession discards the late handle and does not persist its ID", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    await using h = setup([], (factory) => (opts) => {
      const client = factory(opts);
      const create = client.createSession.bind(client);
      client.createSession = async () => {
        started.resolve();
        await resume.promise;
        return create();
      };
      return client;
    });
    const opening = h.manager.openOrRestoreSession(h.id);
    await started.promise;
    await h.manager.archiveSession(h.id);
    resume.resolve();
    expect((await opening).ok).toBe(false);
    expect(h.repo.getSessionById(h.id)?.acpSessionId).toBeNull();
  });

  test("a prompt without event callbacks stays busy and cannot be reaped or overlapped", async () => {
    await using h = setup();
    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true };
    const pending = h.manager.sendPrompt(h.id, "working", undefined);
    await h.acp.waitUntilGateEntered();
    try {
      expect(h.manager.getRuntimeView(h.id)?.isTurnRunning).toBe(true);
      h.acp.nextScript = {};
      expect((await h.manager.sendPrompt(h.id, "duplicate", undefined)).ok).toBe(false);
      await h.manager.invalidateRuntimeAuth("codex-native");
      expect(h.acp.spawned[0].disconnectedReasons).toEqual([]);
    } finally {
      h.acp.releaseGate();
      await pending;
    }
    expect(h.manager.getRuntimeView(h.id)?.isTurnRunning).toBe(false);
  });

  test("a retired prompt cannot clear the running flag of a replacement connection", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let first = true;
    await using h = setup([], (factory) => (opts) => {
      const client = factory(opts);
      if (!first) return client;
      first = false;
      const create = client.createSession.bind(client);
      client.createSession = async () => {
        const opened = await create();
        if (opened.ok) {
          opened.value.prompt = async () => {
            started.resolve();
            await finish.promise;
            return { ok: false, error: { code: "CANCELLED", message: "old connection" } };
          };
        }
        return opened;
      };
      return client;
    });
    const old = h.manager.sendPrompt(h.id, "old", undefined);
    await started.promise;
    await h.manager.reconnectSession(h.id);
    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true };
    const current = h.manager.sendPrompt(h.id, "current", undefined);
    await h.acp.waitUntilGateEntered();
    try {
      finish.resolve();
      await old;
      const view = h.manager.getRuntimeView(h.id);
      expect(view?.isTurnRunning).toBe(true);
      expect(view?.lastError).toBeUndefined();
    } finally {
      h.acp.releaseGate();
      await current;
    }
  });

  test("local discovery shares identical probes but respects the workspace list and limit", async () => {
    await using h = setup([], (factory) => (opts) => {
      const client = factory(opts);
      client.listSessions = async (params) => ({
        ok: true,
        value: {
          sessions: params?.cwd ? ["a", "b"].map((sessionId) => ({ sessionId, cwd: params.cwd! })) : [],
          nextCursor: null,
        },
      });
      return client;
    });
    const request = { runtimeId: "codex-native", cwds: ["/first"], limitPerRuntime: 1 };
    const [a, b] = await Promise.all([
      h.manager.listLocalSessions(request),
      h.manager.listLocalSessions(request),
    ]);
    expect(a.items).toEqual(b.items);
    expect(a.items).toHaveLength(1);
    expect(h.acp.spawned).toHaveLength(1);
    expect(h.acp.spawned[0].disconnectedReasons).toHaveLength(1);
    const more = await h.manager.listLocalSessions({ ...request, limitPerRuntime: 2 });
    expect(more.items).toHaveLength(2);
    const other = await h.manager.listLocalSessions({ ...request, cwds: ["/second"] });
    expect(other.items[0].cwd).toBe("/second");
  });

  test("shutdown stops temporary discovery clients and ignores late results", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    await using h = setup([], (factory) => (opts) => {
      const client = factory(opts);
      client.listSessions = async () => {
        started.resolve();
        await finish.promise;
        return { ok: true, value: { sessions: [{ sessionId: "late", cwd: "/test" }], nextCursor: null } };
      };
      return client;
    });
    const request = { runtimeId: "codex-native" };
    const pending = h.manager.listLocalSessions(request);
    await started.promise;
    try {
      await h.manager.disposeAll();
      expect(h.acp.spawned[0].disconnectedReasons).toEqual(["shutdown"]);
      expect((await pending).items).toEqual([]);
    } finally {
      finish.resolve();
    }
    await h.manager.listLocalSessions({ ...request, forceRefresh: true });
    expect(h.acp.spawned).toHaveLength(1);
    expect(h.acp.spawned[0].disconnectedReasons).toHaveLength(1);
  });
});
