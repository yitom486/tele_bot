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

  test("coalesces in-flight draft calls (single-flight), ticks live thinking timer, and omits reply_parameters inside topics", async () => {
    let releaseDraft!: () => void;
    let draftCallCount = 0;
    const draftTexts: string[] = [];
    const finalRichOptions: unknown[] = [];

    const mockApi = {
      sendRichMessageDraft: async (_chatId: number, _draftId: number, rich: { markdown?: string }) => {
        draftCallCount += 1;
        draftTexts.push(rich.markdown ?? "");
        if (draftCallCount === 1) {
          await new Promise<void>((r) => {
            releaseDraft = r;
          });
        }
        return true;
      },
      sendChatAction: async () => true,
      sendRichMessage: async (_chatId: number, _rich: unknown, opts: unknown) => {
        finalRichOptions.push(opts);
        return { message_id: 2001 };
      },
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1], streamThrottleMs: 50 },
    });
    config.telegram.draftHeartbeatMs = 15_000;

    const view = {
      record: {
        id: "sess-sf",
        runtimeId: "codex-acp",
        approvalMode: "auto_all",
        showThinking: false,
        showTools: false,
      },
      runtimeName: "ChatGPT",
      meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const topicTurn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 55,
      replyToMessageId: 88,
      registry: new ActiveTurnRegistry(),
      onCancelRequested: async () => undefined,
    });

    topicTurn.start();
    // 1st call is immediately in-flight with initial thinking label (no 0s)
    expect(draftCallCount).toBe(1);
    expect(draftTexts[0]).toContain("💭 思考中…");
    expect(draftTexts[0]).not.toContain("(0s)");

    // While 1st draft HTTP call is still in-flight, several chunks arrive:
    // they must NOT pile up onto a sequential queue!
    topicTurn.onEvent({ type: "message_delta", sessionId: "sess-sf", text: "One " });
    await new Promise((r) => setTimeout(r, 70));
    topicTurn.onEvent({ type: "message_delta", sessionId: "sess-sf", text: "Two " });
    topicTurn.onEvent({ type: "message_delta", sessionId: "sess-sf", text: "Three" });
    expect(draftCallCount).toBe(1);

    // Release in-flight request -> pending flush fires once with the latest coalesced text
    releaseDraft();
    await new Promise((r) => setTimeout(r, 90));
    expect(draftCallCount).toBe(2);
    expect(draftTexts[1]).toContain("One Two Three");

    await topicTurn.finish({ ok: true });
    // Topic (threadId > 0) omits reply_parameters to prevent top jump during draft replacement
    expect((finalRichOptions[0] as { reply_parameters?: unknown }).reply_parameters).toBeUndefined();

    // Flat chat (threadId === 0) keeps reply_parameters
    const flatTurn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 0,
      replyToMessageId: 99,
      registry: new ActiveTurnRegistry(),
      onCancelRequested: async () => undefined,
    });
    flatTurn.start();
    await flatTurn.finish({ ok: true });
    expect((finalRichOptions[1] as { reply_parameters?: { message_id: number } }).reply_parameters).toEqual({
      message_id: 99,
    });
  });

  test("builds append-only chronological segments with incremental segmentDelta and persists them", async () => {
    const mockApi = {
      sendRichMessageDraft: async () => true,
      sendRichMessage: async () => ({ message_id: 201 }),
      sendMessage: async () => ({ message_id: 201 }),
      sendChatAction: async () => true,
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1], streamThrottleMs: 100 },
    });
    config.telegram.draftHeartbeatMs = 15_000;

    const view = {
      record: {
        id: "sess-seg",
        runtimeId: "antigravity-cli",
        approvalMode: "auto_all",
        showThinking: false,
        showTools: false,
      },
      runtimeName: "Antigravity",
      meta: { modelLabel: "Gemini 4 Neon", thinkingLabel: "High", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const deltas: Array<{
      segments?: Array<{ type: string; id: string; text?: string; toolCallId?: string }>;
      segmentDelta?: { index: number; id: string; type: string; delta: string };
    }> = [];
    let savedSegments: unknown = null;

    const fakeRepo = {
      saveTurnRecord(input: { segments?: unknown }) {
        savedSegments = input.segments;
        return { id: "turn-seg-1", ...input } as any;
      },
    } as any;

    const turn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 55,
      registry: new ActiveTurnRegistry(),
      repo: fakeRepo,
      onCancelRequested: async () => undefined,
      onLiveDelta: (p) => deltas.push({ segments: p.segments, segmentDelta: p.segmentDelta }),
    });

    turn.start();
    turn.onEvent({ type: "thought_delta", sessionId: "sess-seg", text: "分析问题" });
    turn.onEvent({ type: "message_delta", sessionId: "sess-seg", text: "我先查看" });
    turn.onEvent({ type: "message_delta", sessionId: "sess-seg", text: "一下" });
    turn.onEvent({
      type: "tool_call",
      sessionId: "sess-seg",
      toolCallId: "tc-1",
      title: "read_file",
      kind: "read",
      status: "in_progress",
    });
    turn.onEvent({
      type: "tool_call_update",
      sessionId: "sess-seg",
      toolCallId: "tc-1",
      status: "completed",
    });
    turn.onEvent({ type: "message_delta", sessionId: "sess-seg", text: "查完了" });

    // deltas[0] is initial turn.start(); deltas[1] is thought; deltas[2] starts text seg; deltas[3] appends to text seg
    expect(deltas[2].segmentDelta).toEqual({
      index: 1,
      id: "seg-text-2",
      type: "text",
      delta: "我先查看",
    });
    expect(deltas[3].segmentDelta).toEqual({
      index: 1,
      id: "seg-text-2",
      type: "text",
      delta: "一下",
    });

    // Final live segments preserve exact append-only chronological order without shifting earlier indices
    const lastSegs = deltas[deltas.length - 1].segments!;
    expect(lastSegs).toEqual([
      { type: "thought", id: "seg-thought-1", text: "分析问题" },
      { type: "text", id: "seg-text-2", text: "我先查看一下" },
      { type: "tool", id: "seg-tool-tc-1", toolCallId: "tc-1" },
      { type: "text", id: "seg-text-3", text: "查完了" },
    ]);

    await turn.finish({ ok: true });
    expect(savedSegments).toEqual(lastSegs);
  });

  test("handles Codex/Claude interleaved narration -> tool -> thought -> answer without gluing paragraphs or locking phase", async () => {
    const phases: string[] = [];
    let finalAnswer = "";
    const mockApi = {
      sendRichMessageDraft: async () => true,
      sendChatAction: async () => true,
      sendRichMessage: async () => ({ message_id: 2100 }),
    } as unknown as Api<RawApi>;

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [1], streamThrottleMs: 50 },
    });
    const view = {
      record: {
        id: "sess-codex-interleave",
        runtimeId: "codex-acp",
        approvalMode: "auto_all",
        showThinking: true,
        showTools: true,
      },
      runtimeName: "ChatGPT",
      meta: { modelLabel: "codex/gpt-6.2-sol", thinkingLabel: "high", modeLabel: "auto" },
    } as unknown as SessionRuntimeView;

    const turn = new TelegramStreamTurn({
      api: mockApi,
      config,
      view,
      chatId: 100,
      threadId: 12,
      registry: new ActiveTurnRegistry(),
      onCancelRequested: async () => undefined,
      onLiveDelta: (delta) => {
        phases.push(delta.phase);
      },
      onTurnFinished: (saved) => {
        finalAnswer = saved?.answerMarkdown ?? "";
      },
      repo: {
        saveTurnRecord: (input: { answerMarkdown: string }) => {
          finalAnswer = input.answerMarkdown;
          return { ...input, id: "t-interleave", createdAt: Date.now() };
        },
      } as unknown as ConstructorParameters<typeof TelegramStreamTurn>[0]["repo"],
    });

    turn.start();
    turn.onEvent({ type: "message_delta", sessionId: "sess-codex-interleave", text: "我会先检查本地改动。" });
    turn.onEvent({
      type: "tool_call",
      sessionId: "sess-codex-interleave",
      toolCallId: "exec-1",
      title: "git status",
      kind: "execute",
      status: "in_progress",
    });
    turn.onEvent({ type: "thought_delta", sessionId: "sess-codex-interleave", text: "Checking diff" });
    turn.onEvent({
      type: "tool_call_update",
      sessionId: "sess-codex-interleave",
      toolCallId: "exec-1",
      status: "completed",
    });
    turn.onEvent({ type: "message_delta", sessionId: "sess-codex-interleave", text: "检查完成，没有回归。" });

    await turn.finish({ ok: true });

    // Phase must dynamically transition back to tooling and thinking even after opening narration
    expect(phases).toContain("answering");
    expect(phases).toContain("tooling");
    expect(phases).toContain("thinking");
    // Paragraphs separated by tool/thought segments must not glue together without spacing
    expect(finalAnswer).toBe("我会先检查本地改动。\n\n检查完成，没有回归。");
  });
});
