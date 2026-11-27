import { describe, expect, test } from "bun:test";
import type { Api, RawApi } from "grammy";
import type { SessionRuntimeView } from "../src/acp/session-manager";
import { AppConfigSchema } from "../src/config/schema";
import { ActiveTurnRegistry, TelegramStreamTurn } from "../src/telegram/stream-session";

describe("TelegramStreamTurn heartbeat & stop cancellation", () => {
  test("fires periodic heartbeat during silent thinking and stops cleanly on finish", async () => {
    const draftCalls: unknown[] = [];
    const richMsgCalls: unknown[] = [];
    const chatActions: string[] = [];

    const mockApi = {
      sendRichMessageDraft: async (...args: unknown[]) => {
        draftCalls.push(args);
        return true;
      },
      sendChatAction: async (_chatId: number, action: string) => {
        chatActions.push(action);
        return true;
      },
      sendRichMessage: async (...args: unknown[]) => {
        richMsgCalls.push(args);
        return { message_id: 999 };
      },
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: {
        botToken: "t",
        allowedUserIds: [1],
        streamThrottleMs: 150,
        draftHeartbeatMs: 3000, // minimum allowed by schema is 3000, we'll override below for fast test
      },
    });
    config.telegram.draftHeartbeatMs = 40;
    config.telegram.streamThrottleMs = 20;

    const view = {
      record: {
        id: "sess-1",
        runtimeId: "codex-acp",
        approvalMode: "auto_all",
        showThinking: true,
        showTools: true,
      },
      runtimeName: "ChatGPT",
      meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const registry = new ActiveTurnRegistry();
    let cancelledCount = 0;

    const turn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 2,
      registry,
      onCancelRequested: async () => {
        cancelledCount += 1;
      },
    });

    turn.start();
    expect(registry.findByDraft(100, turn.draftId)).toBeDefined();

    // Wait long enough for initial push + at least 2 heartbeat ticks
    await new Promise((r) => setTimeout(r, 110));
    expect(draftCalls.length).toBeGreaterThanOrEqual(2);
    expect(chatActions).toContain("typing");

    // Simulate MessageGenerationStopped
    const entry = registry.findByDraft(100, turn.draftId);
    await entry?.cancel();
    expect(cancelledCount).toBe(1);

    await turn.finish({ ok: false, error: "cancelled", isCancelled: true });
    expect(registry.findByDraft(100, turn.draftId)).toBeUndefined();
    expect(richMsgCalls.length).toBe(1);

    const callsAfterFinish = draftCalls.length;
    await new Promise((r) => setTimeout(r, 70));
    expect(draftCalls.length).toBe(callsAfterFinish);
  });

  test("continues emitting onLiveDelta and onTurnFinished even when Telegram draft returns unsupported", async () => {
    const mockApi = {
      sendRichMessageDraft: async () => {
        throw new Error("Bad Request: method not found");
      },
      sendChatAction: async () => true,
      sendRichMessage: async () => ({ message_id: 1000 }),
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1] },
    });
    config.telegram.draftHeartbeatMs = 3000;
    config.telegram.streamThrottleMs = 15;

    const view = {
      record: {
        id: "sess-ws",
        runtimeId: "codex-acp",
        approvalMode: "auto_all",
        showThinking: false,
        showTools: false,
      },
      runtimeName: "ChatGPT",
      meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const deltas: unknown[] = [];
    let finishedCount = 0;
    const turn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 2,
      registry: new ActiveTurnRegistry(),
      onCancelRequested: async () => undefined,
      userPrompt: "test prompt",
      onLiveDelta: (p) => deltas.push(p),
      onTurnFinished: () => {
        finishedCount += 1;
      },
    });

    turn.start();
    await new Promise((r) => setTimeout(r, 30));
    turn.onEvent({ type: "thought_delta", sessionId: "sess-ws", text: "thinking step" });
    turn.onEvent({ type: "message_delta", sessionId: "sess-ws", text: "streaming answer" });
    await new Promise((r) => setTimeout(r, 40));

    expect(deltas.length).toBeGreaterThanOrEqual(2);
    const last = deltas[deltas.length - 1] as {
      thoughtText: string;
      answerMarkdown: string;
      userPrompt: string;
    };
    expect(last.thoughtText).toContain("thinking step");
    expect(last.answerMarkdown).toContain("streaming answer");
    expect(last.userPrompt).toBe("test prompt");

    await turn.finish({ ok: true });
    expect(finishedCount).toBe(1);
  });

  test("emits onLiveDelta with 0ms delay independently of streamThrottleMs and treats 429 as rate_limited", async () => {
    let draftCallCount = 0;
    const mockApi = {
      sendRichMessageDraft: async () => {
        draftCallCount += 1;
        if (draftCallCount === 1) {
          throw Object.assign(new Error("Too Many Requests: retry after 1"), {
            error_code: 429,
            parameters: { retry_after: 1 },
          });
        }
        return true;
      },
      sendChatAction: async () => true,
      sendRichMessage: async () => ({ message_id: 1001 }),
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1], streamThrottleMs: 1200 },
    });
    config.telegram.draftHeartbeatMs = 15_000;

    const view = {
      record: {
        id: "sess-instant",
        runtimeId: "codex-acp",
        approvalMode: "auto_all",
        showThinking: true,
        showTools: false,
      },
      runtimeName: "ChatGPT",
      meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const deltas: Array<{
      thoughtDelta?: string;
      answerDelta?: string;
      startedAt?: number;
      answerMarkdown: string;
    }> = [];
    const turn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 2,
      registry: new ActiveTurnRegistry(),
      onCancelRequested: async () => undefined,
      userPrompt: "instant test",
      onLiveDelta: (p) => deltas.push(p),
    });

    turn.start();
    // Initial start snapshot delivered synchronously (0ms)
    expect(deltas).toHaveLength(1);
    expect(deltas[0].startedAt).toBeGreaterThan(0);

    // Token arrives immediately while Telegram draft throttle (1200ms) & 429 cooldown have NOT elapsed
    turn.onEvent({ type: "thought_delta", sessionId: "sess-instant", text: "step 1" });
    turn.onEvent({ type: "message_delta", sessionId: "sess-instant", text: "Hello " });
    turn.onEvent({ type: "message_delta", sessionId: "sess-instant", text: "world!" });

    // Zero debounce: all 3 token events emitted synchronously to Mini App WS pipeline!
    expect(deltas).toHaveLength(4);
    expect(deltas[1].thoughtDelta).toBe("step 1");
    expect(deltas[2].answerDelta).toBe("Hello ");
    expect(deltas[3].answerDelta).toBe("world!");
    expect(deltas[3].answerMarkdown).toBe("Hello world!");

    await turn.finish({ ok: true });
    // Draft must NOT have been permanently marked unsupported by the initial 429
    expect((turn as any).draftUnsupported).toBe(false);
  });
});
