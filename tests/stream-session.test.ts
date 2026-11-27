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
});
