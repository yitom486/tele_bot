import { describe, expect, test } from "bun:test";
import { AppEventBus } from "../src/application/event-bus";
import { TurnService } from "../src/application/turn-service";
import { TurnStreamCoordinator } from "../src/application/turn-stream-coordinator";
import type { SessionRuntimeSnapshot } from "../src/domain/models";
import type { AgentRuntimePort } from "../src/ports/outbound";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";

function createFakeView(sessionId: string): SessionRuntimeSnapshot {
  return {
    record: {
      id: sessionId,
      channel: "telegram",
      externalChatId: "1",
      externalThreadId: "10",
      ownerPrincipalId: "telegram:1",
      channelMetaJson: null,
      chatId: 1,
      ownerUserId: 1,
      threadId: 10,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      acpSessionId: "acp-1",
      title: "Durable Test",
      approvalMode: "auto_all",
      codeMode: "off",
      showThinking: false,
      showTools: false,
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
    runtimeName: "Antigravity",
    connectionStatus: "connected",
    isTurnRunning: true,
    capabilities: {
      supportsResume: true,
      supportsLoad: true,
      supportsImages: true,
      supportsCodeMode: false,
      supportsModelSwitch: true,
      supportsThinkingSwitch: true,
      supportsModeSwitch: false,
      supportsQuota: true,
    },
    configOptions: [],
    meta: {
      otherOptions: [],
      modelLabel: "TestModel",
      thinkingLabel: "High",
      modeLabel: "—",
    },
    availableCommands: [],
    quota: null,
    contextUsage: null,
    lastActivityAt: Date.now(),
  };
}

describe("Durable turns (deferred progress commits) & persistent prompt queue", () => {
  test("TurnStreamCoordinator flushes in-progress snapshots to SQLite and finalizes the same row without duplicates", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 10,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      title: "deferred",
    });

    const coord = new TurnStreamCoordinator({
      view: createFakeView(session.id),
      userPrompt: "Write a long report",
      repo,
      persistWithinMs: 25,
      thinkingTickMs: 0,
    });

    coord.start();
    coord.onEvent({ type: "thought_delta", sessionId: session.id, text: "Step 1..." });
    coord.onEvent({ type: "message_delta", sessionId: session.id, text: "Partial answer" });

    // Wait for deferred flush window
    await new Promise((r) => setTimeout(r, 60));

    const midTurns = repo.listTurnsBySession(session.id, 10, 0);
    expect(midTurns).toHaveLength(1);
    expect(midTurns[0]?.id).toBe(coord.turnId);
    expect(midTurns[0]?.phase).toBe("answering");
    expect(midTurns[0]?.answerMarkdown).toBe("Partial answer");
    expect(midTurns[0]?.thoughtText).toBe("Step 1...");

    // Finish appends more text and updates the exact same turn row
    coord.onEvent({ type: "message_delta", sessionId: session.id, text: " — completed!" });
    const finalTurn = await coord.finish({ ok: true });
    expect(finalTurn?.id).toBe(coord.turnId);
    expect(finalTurn?.phase).toBe("done");
    expect(finalTurn?.answerMarkdown).toBe("Partial answer — completed!");

    const allTurns = repo.listTurnsBySession(session.id, 10, 0);
    expect(allTurns).toHaveLength(1);
    db.close();
  });

  test("markInterruptedTurns converts crash-abandoned in-progress turns into phase=interrupted preserving partial output", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 11,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      title: "crash-recovery",
    });

    const coord = new TurnStreamCoordinator({
      view: createFakeView(session.id),
      userPrompt: "Long task before crash",
      repo,
      persistWithinMs: 20,
      thinkingTickMs: 0,
    });
    coord.start();
    coord.onEvent({ type: "message_delta", sessionId: session.id, text: "Saved half-way..." });
    await new Promise((r) => setTimeout(r, 50));

    // Simulate abrupt process crash (finish() is never called) -> restart marks interrupted
    const count = repo.markInterruptedTurns();
    expect(count).toBe(1);

    const recovered = repo.listTurnsBySession(session.id, 10, 0);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.phase).toBe("interrupted");
    expect(recovered[0]?.answerMarkdown).toBe("Saved half-way...");
    expect(recovered[0]?.errorMessage).toContain("部分进度");
    db.close();
  });

  test("pending_prompts supports priority steer ordering, requestId idempotency, promote, delete, and startup recovery", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const eventBus = new AppEventBus();
    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 12,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      title: "queue-order",
    });

    // Enqueue 2 follow-ups + duplicate requestId + 1 steer
    const q1 = repo.enqueuePendingPrompt({
      sessionId: session.id,
      requestId: "req-1",
      mode: "follow_up",
      promptText: "First follow-up",
      displayPrompt: "First follow-up",
    });
    expect(q1.deduplicated).toBe(false);

    const q1Dup = repo.enqueuePendingPrompt({
      sessionId: session.id,
      requestId: "req-1",
      mode: "follow_up",
      promptText: "First follow-up retry",
      displayPrompt: "First follow-up retry",
    });
    expect(q1Dup.deduplicated).toBe(true);
    expect(q1Dup.record.id).toBe(q1.record.id);

    const q2 = repo.enqueuePendingPrompt({
      sessionId: session.id,
      mode: "follow_up",
      promptText: "Second follow-up",
      displayPrompt: "Second follow-up",
    });

    const qSteer = repo.enqueuePendingPrompt({
      sessionId: session.id,
      mode: "steer",
      promptText: "Urgent steer",
      displayPrompt: "Urgent steer",
    });

    // Order must be: steer first, then q1, then q2
    const ordered = repo.listPendingPrompts(session.id);
    expect(ordered.map((x) => x.promptText)).toEqual([
      "Urgent steer",
      "First follow-up",
      "Second follow-up",
    ]);

    // Promote q2 above steer
    const promoted = repo.promotePendingPrompt(session.id, q2.record.id);
    expect(promoted?.mode).toBe("steer");
    expect(repo.listPendingPrompts(session.id).map((x) => x.promptText)).toEqual([
      "Second follow-up",
      "Urgent steer",
      "First follow-up",
    ]);

    // Delete qSteer
    expect(repo.deletePendingPrompt(session.id, qSteer.record.id)).toBe(true);
    expect(repo.listPendingPrompts(session.id).map((x) => x.promptText)).toEqual([
      "Second follow-up",
      "First follow-up",
    ]);

    // Startup recovery drains persisted prompts automatically in order
    const executedPrompts: string[] = [];
    const view = createFakeView(session.id);
    const fakeRuntime = {
      openOrRestoreSession: async () => ({ ok: true, value: view }),
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      sendPrompt: async (
        _sid: string,
        prompt: string,
        _opts?: unknown,
        sink?: { onEvent: (ev: any) => void },
      ) => {
        executedPrompts.push(prompt);
        sink?.onEvent({ type: "message_delta", sessionId: session.id, text: `Done: ${prompt}` });
        return { ok: true, value: {} };
      },
      cancelTurn: async () => ({ ok: true, value: undefined }),
    } as unknown as AgentRuntimePort;

    // Seed one stale in-progress turn too
    repo.saveTurnRecord({
      id: "stale-turn-1",
      sessionId: session.id,
      userPrompt: "Before restart",
      answerMarkdown: "Half done",
      thoughtText: "",
      tools: [],
      plan: [],
      modelLabel: "TestModel",
      thinkingLabel: "—",
      modeLabel: "—",
      phase: "answering",
      elapsedSec: 5,
    });

    const turnService = new TurnService({
      repo,
      runtime: fakeRuntime,
      eventBus,
      persistWithinMs: 0,
    });

    const recovered = turnService.recoverOnStartup();
    expect(recovered.interruptedTurns).toBe(1);
    expect(recovered.pendingSessions).toEqual([session.id]);

    // Wait for both recovered queued turns to finish
    for (let i = 0; i < 100; i++) {
      if (!turnService.isSessionTurnRunning(session.id) && repo.listPendingPrompts(session.id).length === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(executedPrompts).toEqual(["Second follow-up", "First follow-up"]);
    expect(repo.getTurnById("stale-turn-1")?.phase).toBe("interrupted");
    db.close();
  });

  test("queued handoff emits bootstrap turn.delta synchronously before queue.updated clears QueueStrip", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const eventBus = new AppEventBus();
    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 13,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/ws",
      title: "zero-gap-handoff",
    });
    const view = createFakeView(session.id);

    const observedEvents: Array<{ type: string; userPrompt?: string; queueLen?: number }> = [];
    eventBus.on((ev) => {
      if (ev.type === "turn.delta") {
        observedEvents.push({ type: "turn.delta", userPrompt: ev.payload.userPrompt });
      } else if (ev.type === "queue.updated") {
        observedEvents.push({ type: "queue.updated", queueLen: ev.items.length });
      }
    });

    let releaseTurn1!: () => void;
    let promptCall = 0;
    const fakeRuntime = {
      openOrRestoreSession: async () => {
        // Simulate slow ACP restore/connect on the queued second turn
        if (promptCall >= 1) {
          await new Promise((r) => setTimeout(r, 35));
        }
        return { ok: true, value: view };
      },
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      sendPrompt: async (
        _sid: string,
        prompt: string,
        _opts?: unknown,
        sink?: { onEvent: (ev: any) => void },
      ) => {
        promptCall += 1;
        if (promptCall === 1) {
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve;
          });
        }
        sink?.onEvent({ type: "message_delta", sessionId: session.id, text: `Reply:${prompt}` });
        return { ok: true, value: {} };
      },
      cancelTurn: async () => ({ ok: true, value: undefined }),
    } as unknown as AgentRuntimePort;

    const turnService = new TurnService({
      repo,
      runtime: fakeRuntime,
      eventBus,
      persistWithinMs: 0,
    });

    const first = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Turn 1",
    });
    expect(first.status).toBe("started");

    const second = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Queued Turn 2",
      whenBusy: "follow_up",
    });
    expect(second.status).toBe("queued");

    // Release Turn 1 and wait for Turn 2 to finish
    releaseTurn1();
    for (let i = 0; i < 100; i++) {
      if (!turnService.isSessionTurnRunning(session.id) && repo.listTurnsBySession(session.id, 10, 0).length === 2) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const turn2DeltaIdx = observedEvents.findIndex(
      (e) => e.type === "turn.delta" && e.userPrompt === "Queued Turn 2",
    );
    const queueClearedIdx = observedEvents.findIndex(
      (e) => e.type === "queue.updated" && e.queueLen === 0,
    );
    expect(turn2DeltaIdx).toBeGreaterThanOrEqual(0);
    expect(queueClearedIdx).toBeGreaterThanOrEqual(0);
    // Bootstrap turn.delta for Turn 2 must arrive BEFORE queue.updated clears QueueStrip
    expect(turn2DeltaIdx).toBeLessThan(queueClearedIdx);
    db.close();
  });
});
