import { describe, expect, test } from "bun:test";
import type { AcpClientOptions, AcpSessionEvent, AcpSessionHandle } from "@yitom/acp-client";
import { normalizeAcpSessionEvent, normalizeSessionUpdate } from "../src/acp/event-normalizer";
import { SessionManager, type AcpClientLike } from "../src/acp/session-manager";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { TurnStreamCoordinator } from "../src/application/turn-stream-coordinator";
import { AppConfigSchema } from "../src/config/schema";
import type { SessionRuntimeSnapshot } from "../src/domain/models";
import type { LiveStreamDeltaDto } from "../src/shared/contracts";

function makeBaseConfig() {
  return AppConfigSchema.parse({
    telegram: { botToken: "test-token", allowedUserIds: [1] },
    workspaces: { defaultWorkspace: process.cwd() },
    runtimes: {
      defaultRuntime: "codex-native",
      enabled: ["codex-native", "claude-native"],
    },
  });
}

function makeRuntimeSnapshot(): SessionRuntimeSnapshot {
  return {
    record: {
      id: "sess-048",
      channel: "telegram",
      externalChatId: "100",
      externalThreadId: "0",
      ownerPrincipalId: "telegram:1",
      channelMetaJson: null,
      chatId: 100,
      ownerUserId: 1,
      threadId: 0,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      acpSessionId: "acp-048",
      title: "0.4.8 test",
      approvalMode: "auto_all",
      codeMode: "on",
      showThinking: true,
      showTools: true,
      configSnapshotJson: null,
      capabilitiesJson: null,
      statusMessageId: null,
      widgetMessageId: null,
      archived: false,
      customTitle: null,
      agentTitle: null,
      titleLocked: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    runtimeName: "Codex Native",
    connectionStatus: "connected",
    isTurnRunning: true,
    capabilities: {
      supportsResume: true,
      supportsLoad: true,
      supportsImages: true,
      supportsCodeMode: true,
      supportsModelSwitch: true,
      supportsThinkingSwitch: true,
      supportsModeSwitch: true,
      supportsQuota: true,
    },
    configOptions: [],
    meta: {
      otherOptions: [],
      modelLabel: "gpt-5.4",
      thinkingLabel: "high",
      modeLabel: "auto",
    },
    availableCommands: [],
    quota: null,
    contextUsage: null,
    lastActivityAt: Date.now(),
  };
}

describe("@yitom/acp-client@0.4.8 integration", () => {
  test("normalizes messageId, agent_message_item, structured retry notices, and promptTokens", () => {
    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg-1",
          content: { type: "text", text: "Hello" },
        },
      }),
    ).toEqual({
      type: "message_delta",
      sessionId: "s1",
      text: "Hello",
      messageId: "msg-1",
    });

    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "msg-1",
          phase: "completed",
          messagePhase: "final_answer",
          text: "Hello world",
        },
      }),
    ).toEqual({
      type: "message_item",
      sessionId: "s1",
      messageId: "msg-1",
      phase: "completed",
      messagePhase: "final_answer",
      text: "Hello world",
    });

    expect(
      normalizeAcpSessionEvent({
        sessionId: "s1",
        raw: {},
        type: "provider_notice",
        kind: "retry",
        message: "Reconnecting to upstream",
        detail: "stream interrupted",
        willRetry: true,
        retryAction: "reset_pending_message",
        attempt: 2,
        maxAttempts: 5,
        code: "stream_disconnected",
      } as AcpSessionEvent),
    ).toEqual({
      type: "notice",
      sessionId: "s1",
      text: "Reconnecting to upstream (stream interrupted) (第 2/5 次重试)",
      level: "retry",
      willRetry: true,
      retryAction: "reset_pending_message",
      attempt: 2,
      maxAttempts: 5,
      code: "stream_disconnected",
    });

    expect(
      normalizeAcpSessionEvent({
        sessionId: "s1",
        raw: {},
        type: "context_usage",
        usedTokens: 12000,
        maxTokens: 200000,
        promptTokens: 11500,
        cachedReadTokens: 8000,
        cachedWriteTokens: 500,
      } as AcpSessionEvent),
    ).toEqual({
      type: "usage_updated",
      sessionId: "s1",
      usage: {
        sessionUpdate: "context_usage",
        usedTokens: 12000,
        maxTokens: 200000,
        promptTokens: 11500,
        cachedReadTokens: 8000,
        cachedWriteTokens: 500,
      },
    });
  });

  test("isolates multi-segment replies by message_item and rolls back interrupted pending fragments on retry", () => {
    const deltas: LiveStreamDeltaDto[] = [];
    const coordinator = new TurnStreamCoordinator({
      view: makeRuntimeSnapshot(),
      userPrompt: "test",
      persistWithinMs: 0,
      onLiveDelta: (payload) => deltas.push(payload),
    });

    coordinator.start();

    // First completed message segment
    coordinator.onEvent({
      type: "message_item",
      sessionId: "s1",
      messageId: "m1",
      phase: "started",
    });
    coordinator.onEvent({
      type: "message_delta",
      sessionId: "s1",
      messageId: "m1",
      text: "First paragraph.",
    });
    coordinator.onEvent({
      type: "message_item",
      sessionId: "s1",
      messageId: "m1",
      phase: "completed",
      text: "First paragraph.",
    });

    // Second message starts streaming, then gets interrupted and reset
    coordinator.onEvent({
      type: "message_item",
      sessionId: "s1",
      messageId: "m2",
      phase: "started",
    });
    coordinator.onEvent({
      type: "message_delta",
      sessionId: "s1",
      messageId: "m2",
      text: "Corrupted partial",
    });
    expect(coordinator.buildSnapshot().answerMarkdown).toBe("First paragraph.\n\nCorrupted partial");

    deltas.length = 0;
    coordinator.onEvent({
      type: "notice",
      sessionId: "s1",
      text: "Reconnecting (第 1/5 次重试)",
      level: "retry",
      willRetry: true,
      retryAction: "reset_pending_message",
      attempt: 1,
      maxAttempts: 5,
    });

    const afterReset = coordinator.buildSnapshot();
    expect(afterReset.answerMarkdown).toBe("First paragraph.");
    expect(afterReset.segments.filter((s) => s.type === "text")).toHaveLength(1);
    expect(afterReset.phase).toBe("thinking");
    // Must emit a full snapshot without incremental answerDelta/thoughtDelta so WS clients replace state
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.answerDelta).toBeUndefined();
    expect(deltas[0]?.thoughtDelta).toBeUndefined();
    expect(deltas[0]?.answerMarkdown).toBe("First paragraph.");
    expect(deltas[0]?.liveNotice?.retryAction).toBe("reset_pending_message");

    // Replayed clean second message arrives as completed item without separate deltas
    coordinator.onEvent({
      type: "message_item",
      sessionId: "s1",
      messageId: "m2-retry",
      phase: "completed",
      text: "Clean final paragraph.",
    });

    const finalSnap = coordinator.buildSnapshot();
    expect(finalSnap.answerMarkdown).toBe("First paragraph.\n\nClean final paragraph.");
    const textSegments = finalSnap.segments.filter((s) => s.type === "text");
    expect(textSegments).toHaveLength(2);
    expect(textSegments[0]?.text).toBe("First paragraph.");
    expect(textSegments[1]?.text).toBe("Clean final paragraph.");
  });

  test("SessionManager records normalized promptTokens in contextUsage and deduplicates agent_message_item", async () => {
    const { repo } = createSqliteRepository(":memory:");
    let capturedOpts: AcpClientOptions | undefined;
    const manager = new SessionManager(makeBaseConfig(), repo, {}, (opts) => {
      capturedOpts = opts;
      let connected = false;
      const fakeHandle = {
        sessionId: "acp-1",
        restoreMethod: "new",
        configOptions: [],
        availableCommands: [],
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
        async disconnect() {
          connected = false;
        },
      };
      return fakeClient;
    });

    const record = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 0,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "Prompt Tokens Test",
    });

    const openRes = await manager.openOrRestoreSession(record.id);
    expect(openRes.ok).toBe(true);

    const received: unknown[] = [];
    const managed = (manager as any).managed.get(record.id);
    managed.activeTurnSink = {
      onEvent: (ev: unknown) => received.push(ev),
    };

    const rawItem = {
      sessionId: "acp-1",
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "item-99",
        phase: "completed",
        text: "Final text",
      },
    };
    capturedOpts?.callbacks?.onSessionEvent?.({
      sessionId: "acp-1",
      raw: rawItem,
      type: "message_item",
      role: "agent",
      messageId: "item-99",
      phase: "completed",
      text: "Final text",
    } as AcpSessionEvent);
    // Raw session/update with same object must be deduplicated
    capturedOpts?.callbacks?.onSessionUpdate?.(rawItem);

    expect(received).toHaveLength(1);

    capturedOpts?.callbacks?.onSessionEvent?.({
      sessionId: "acp-1",
      raw: {},
      type: "context_usage",
      maxTokens: 200000,
      promptTokens: 32000,
      cachedReadTokens: 24000,
    } as AcpSessionEvent);

    expect(manager.getRuntimeView(record.id)?.contextUsage).toEqual({
      used: 32000,
      size: 200000,
      promptTokens: 32000,
      cachedReadTokens: 24000,
    });

    const turnSpend = {
      accounting: "turn_cumulative",
      uncachedInputTokens: 120000,
      cachedReadTokens: 160000,
      cachedWriteTokens: 0,
      outputTokens: 8000,
      reasoningTokens: 2000,
      reasoningIncludedInOutput: true,
      stepCount: 9,
    } as const;
    capturedOpts?.callbacks?.onSessionEvent?.({
      sessionId: "acp-1",
      raw: {},
      type: "context_usage",
      usedTokens: 34000,
      maxTokens: 200000,
      turnSpend,
    });
    expect(manager.getRuntimeView(record.id)?.contextUsage).toEqual({
      used: 34000, size: 200000, turnSpend,
    });
    const finalSpend = { ...turnSpend, outputTokens: 9000 };
    capturedOpts?.callbacks?.onSessionUpdate?.({
      sessionId: "acp-1",
      update: { sessionUpdate: "context_usage", turnSpend: finalSpend },
    });
    expect(manager.getRuntimeView(record.id)?.contextUsage).toEqual({
      used: 34000, size: 200000, turnSpend: finalSpend,
    });
    capturedOpts?.callbacks?.onSessionUpdate?.({
      sessionId: "acp-1",
      update: { sessionUpdate: "context_usage", usedTokens: 1000, turnSpend: { accounting: "invalid" } },
    });
    expect(manager.getRuntimeView(record.id)?.contextUsage).toEqual({ used: 1000 });

    await manager.disposeAll();
  });
});
