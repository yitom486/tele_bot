import { describe, expect, test } from "bun:test";
import { summarizeTools } from "../src/shared/tool-activity";
import { AppEventBus } from "../src/application/event-bus";
import { TurnService } from "../src/application/turn-service";
import { TurnStreamCoordinator } from "../src/application/turn-stream-coordinator";
import type { SessionRuntimeSnapshot } from "../src/domain/models";
import type { AgentRuntimePort, WorkspaceFsPort } from "../src/ports/outbound";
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

  test.each(["idle", "busy"])("a late failed steer preserves the next turn when %s", async (state) => {
    const hasSuccessor = state === "busy";
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const { id } = repo.createSessionRecord({
      chatId: 1, threadId: 15, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "late-steer",
    });
    const view = createFakeView(id);
    view.capabilities.supportsNativeSteer = true;
    const first = Promise.withResolvers<void>();
    const successor = Promise.withResolvers<void>();
    const steer = Promise.withResolvers<void>();
    const prompts: string[] = [];
    let cancellations = 0;
    const service = new TurnService({
      repo, eventBus: new AppEventBus(), persistWithinMs: 0,
      runtime: {
        openOrRestoreSession: async () => ({ ok: true, value: view }),
        getRuntimeView: () => view,
        ensureInitialAutoTitle: () => undefined,
        sendPrompt: async (_id: string, prompt: string) => {
          prompts.push(prompt);
          if (prompt === "first") await first.promise;
          if (prompt === "successor") await successor.promise;
          return { ok: true, value: {} };
        },
        steerPrompt: async () => {
          await steer.promise;
          return { ok: false, error: { code: "INVALID_STATE", message: "turn finished" } };
        },
        cancelTurn: async () => { cancellations++; },
      } as unknown as AgentRuntimePort,
    });
    try {
      const running = service.executeTurn({ sessionId: id, promptText: "first" });
      const submitted = service.submitPrompt({ sessionId: id, promptText: "next", whenBusy: "steer" });
      if (hasSuccessor) {
        await service.submitPrompt({ sessionId: id, promptText: "successor" });
      }
      first.resolve();
      await running;
      steer.resolve();
      const result = await submitted;
      successor.resolve();
      expect(result.status).toBe(hasSuccessor ? "queued" : "started");
      expect(await service.waitForDrain(1000)).toBe(true);
      expect(prompts).toEqual(hasSuccessor ? ["first", "successor", "next"] : ["first", "next"]);
      expect(cancellations).toBe(0);
      expect(service.listQueuedPrompts(id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("concurrent duplicate uploads start once and cannot enqueue a second turn", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const { id } = repo.createSessionRecord({
      chatId: 1,
      threadId: 16,
      runtimeId: "codex-native",
      workspaceRoot: "/tmp/ws",
      title: "concurrent-attachments",
    });
    const view = createFakeView(id);
    const release = Promise.withResolvers<void>();
    const service = new TurnService({
      repo,
      eventBus: new AppEventBus(),
      persistWithinMs: 0,
      workspace: {
        resolveSessionAttachment: async () => ({
          id: "image", kind: "image", fileName: "pic.png", mimeType: "image/png",
          absPath: "/tmp/ws/pic.png", relPath: "pic.png", size: 1, data: Buffer.from([1]),
        }),
      } as unknown as WorkspaceFsPort,
      runtime: {
        openOrRestoreSession: async () => ({ ok: true, value: view }),
        getRuntimeView: () => view,
        ensureInitialAutoTitle: () => undefined,
        sendPrompt: async () => {
          await release.promise;
          return { ok: true, value: {} };
        },
      } as unknown as AgentRuntimePort,
    });
    try {
      const prompt = { sessionId: id, requestId: "same", promptText: "image", attachmentIds: ["image"] };
      const results = await Promise.all([service.submitPrompt(prompt), service.submitPrompt(prompt)]);
      expect(results).toEqual([{ status: "started" }, { status: "started", deduplicated: true }]);
      expect(service.listQueuedPrompts(id)).toHaveLength(0);
    } finally {
      release.resolve();
      await service.waitForDrain(1000);
      db.close();
    }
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

  test("rejects unresolved/local attachmentIds fail-fast, hydrates queued attachments, and forwards images to native steer", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const eventBus = new AppEventBus();
    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 14,
      runtimeId: "codex-native",
      workspaceRoot: "/tmp/ws",
      title: "queue-attachments",
    });

    const view = createFakeView(session.id);
    view.capabilities.supportsImages = true;
    view.capabilities.supportsNativeSteer = true;

    const fakeImageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const fakeWorkspace = {
      resolveSessionAttachment: async (_wsRoot: string, attId: string) => {
        if (attId === "att_valid_img_1") {
          return {
            id: "att_valid_img_1",
            kind: "image" as const,
            absPath: "/tmp/ws/.tele_bot_uploads/att_valid_img_1__shot.jpg",
            relPath: ".tele_bot_uploads/att_valid_img_1__shot.jpg",
            fileName: "shot.jpg",
            mimeType: "image/jpeg",
            size: fakeImageBytes.byteLength,
            data: fakeImageBytes,
          };
        }
        return null;
      },
    };

    const bootstrapDeltas: Array<{ userPrompt: string; attachmentIds: string[] }> = [];
    eventBus.on((ev) => {
      if (ev.type === "turn.delta") {
        bootstrapDeltas.push({
          userPrompt: ev.payload.userPrompt,
          attachmentIds: (ev.payload.attachments ?? []).map((a) => a.id),
        });
      }
    });

    let releaseTurn1!: () => void;
    let promptCall = 0;
    const sentPromptImages: number[] = [];
    const steeredCalls: Array<{ prompt: string; imageCount: number }> = [];

    const fakeRuntime = {
      openOrRestoreSession: async () => ({ ok: true, value: view }),
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      steerPrompt: async (
        _sid: string,
        prompt: string,
        opts?: { images?: Array<{ mimeType: string; data: string }> },
      ) => {
        steeredCalls.push({ prompt, imageCount: opts?.images?.length ?? 0 });
        return { ok: true, value: undefined };
      },
      sendPrompt: async (
        _sid: string,
        prompt: string,
        opts?: { images?: Array<{ mimeType: string; data: string }> },
        sink?: { onEvent: (ev: any) => void },
      ) => {
        promptCall += 1;
        sentPromptImages.push(opts?.images?.length ?? 0);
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
      workspace: fakeWorkspace as any,
      persistWithinMs: 0,
    });

    // Start Turn 1 (held open)
    const first = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Turn 1",
    });
    expect(first.status).toBe("started");

    // 1. Unresolved client local-... ID must be rejected immediately (never silently dropped in queue)
    const bad = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Broken image queue",
      attachmentIds: ["local-179626-1"],
      whenBusy: "follow_up",
    });
    expect(bad).toEqual({
      status: "rejected",
      reason: "invalid_attachment",
      message: "部分附件尚未上传完成或已失效，请等待上传完成后重试",
    });
    expect(turnService.listQueuedPrompts(session.id)).toHaveLength(0);

    // 2. Native steer WITH valid attachmentIds must forward resolved inline image directly to steerPrompt
    const steered = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Look at this screenshot now",
      attachmentIds: ["att_valid_img_1"],
      whenBusy: "steer",
    });
    expect(steered).toEqual({ status: "steered" });
    expect(steeredCalls).toEqual([{ prompt: "Look at this screenshot now", imageCount: 1 }]);

    // 3. Follow-up queue WITH valid attachmentIds must hydrate attachments on enqueue, emit on bootstrap delta, and avoid duplication
    const queued = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "Check comment UI",
      attachmentIds: ["att_valid_img_1"],
      whenBusy: "follow_up",
    });
    expect(queued.status).toBe("queued");
    if (queued.status === "queued") {
      expect(queued.item.attachmentCount).toBe(1);
    }

    releaseTurn1();
    for (let i = 0; i < 100; i++) {
      if (!turnService.isSessionTurnRunning(session.id) && repo.listTurnsBySession(session.id, 10, 0).length === 2) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Bootstrap delta for dequeued Turn 2 immediately included the hydrated attachment
    const turn2Bootstrap = bootstrapDeltas.find((d) => d.userPrompt === "Check comment UI");
    expect(turn2Bootstrap?.attachmentIds).toEqual(["att_valid_img_1"]);

    // ACP sendPrompt received the inline image for Turn 2
    expect(sentPromptImages).toEqual([0, 1]);

    // Saved turn record has exactly 1 attachment (no duplication!)
    const turns = repo.listTurnsBySession(session.id, 10, 0);
    const savedTurn2 = turns.find((t) => t.userPrompt === "Check comment UI");
    expect(savedTurn2).toBeDefined();
    const parsedAtts = JSON.parse(savedTurn2!.attachmentsJson ?? "[]") as Array<{ id: string }>;
    expect(parsedAtts.map((a) => a.id)).toEqual(["att_valid_img_1"]);

    db.close();
  });
});

test("a failed open preserves all queued prompts and pauses the session before dispatch", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "retry",
  });
  let opens = 0;
  const service = new TurnService({
    repo, eventBus: new AppEventBus(),
    runtime: {
      async openOrRestoreSession() {
        opens++;
        return { ok: false, error: { code: "OFFLINE", message: "offline" } };
      },
    } as unknown as AgentRuntimePort,
  });
  try {
    for (const text of ["a", "b", "c"]) {
      repo.enqueuePendingPrompt({ sessionId: id, mode: "follow_up", requestId: text, promptText: text, displayPrompt: text });
    }
    service.recoverOnStartup();
    expect(await service.waitForDrain(500)).toBe(true);
    expect(service.listQueuedPrompts(id).map(item => item.promptText)).toEqual(["a", "b", "c"]);
    expect(opens).toBe(1);
    expect(service.listTurns(id)).toHaveLength(0);
  } finally {
    service.beginDrain();
    db.close();
  }
});

test("claim survives a failed transaction and restart, dispatched work cannot return to the queue", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "claim",
  });
  const { record } = repo.enqueuePendingPrompt({ sessionId: id, mode: "follow_up", promptText: "once", displayPrompt: "once" });
  const turn = new TurnStreamCoordinator({ view: createFakeView(id), userPrompt: "once" }).snapshotInput();
  expect(repo.claimPendingPrompt(id, record.id, turn.id)).toBe(true);
  expect(repo.claimPendingPrompt(id, record.id, "other")).toBe(false);
  expect(repo.clearPendingPrompts(id)).toBe(0);
  db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
  expect(() => repo.commitPendingClaim(turn, 100)).toThrow("disk fault");
  db.exec("DROP TRIGGER reject_write");
  repo.recoverPendingClaims();
  expect(repo.listPendingPrompts(id)[0]?.id).toBe(record.id);
  expect(repo.claimPendingPrompt(id, record.id, "new")).toBe(true);
  expect(repo.commitPendingClaim(turn, 100)).toBe(false);
  expect(repo.commitPendingClaim({ ...turn, id: "new" }, 100)).toBe(true);
  const service = new TurnService({ repo, eventBus: new AppEventBus(), runtime: {} as AgentRuntimePort });
  expect(service.recoverOnStartup().interruptedTurns).toBe(1);
  expect(service.listQueuedPrompts(id)).toEqual([]);
  expect(service.listTurns(id)[0]).toMatchObject({ id: "new", phase: "interrupted", userPrompt: "once" });
  db.close();
});

test("login resumes a blocked head and missing attachments are never sent as text", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "login",
  });
  const view = createFakeView(id);
  let authenticated = false;
  const sent: string[] = [];
  const service = new TurnService({
    repo, eventBus: new AppEventBus(),
    workspace: { resolveSessionAttachment: async () => null } as unknown as WorkspaceFsPort,
    runtime: {
      openOrRestoreSession: async () => authenticated ? { ok: true, value: view }
        : { ok: false, error: { code: "UNAUTHORIZED", message: "login" } },
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      sendPrompt: async (_id: string, text: string) => {
        expect(repo.listTurnsBySession(id, 10, 0)[0]?.phase).toBe("thinking");
        sent.push(text);
        return { ok: true };
      },
    } as unknown as AgentRuntimePort,
  });
  for (const text of ["first", "missing", "last"]) {
    repo.enqueuePendingPrompt({ sessionId: id, promptText: text, displayPrompt: text, mode: "follow_up",
      attachmentIds: text === "missing" ? ["gone"] : [] });
  }
  service.recoverOnStartup();
  await service.waitForDrain(500);
  expect(service.listQueuedPrompts(id)[0]?.status).toBe("auth");
  expect(sent).toEqual([]);
  authenticated = true;
  service.resumeAfterAuth(id);
  await service.waitForDrain(500);
  expect(sent).toEqual(["first"]);
  expect(service.listQueuedPrompts(id).map(item => item.promptText)).toEqual(["missing", "last"]);
  expect(repo.peekPendingPrompt(id)?.lastError).toBe("attachment");
  db.close();
});

test("an uncertain Worker receipt is interrupted and never automatically submitted twice", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "uncertain",
  });
  const view = createFakeView(id);
  let attempts = 0;
  const service = new TurnService({
    repo, eventBus: new AppEventBus(),
    runtime: {
      openOrRestoreSession: async () => ({ ok: true, value: view }),
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      startDetachedTurn: async () => {
        attempts++;
        return { ok: false, error: { code: "WORKER_UNAVAILABLE", message: "receipt lost" } };
      },
      subscribeTurn: async () => () => {},
    } as unknown as AgentRuntimePort,
  });
  repo.enqueuePendingPrompt({ sessionId: id, mode: "follow_up", promptText: "once", displayPrompt: "once" });
  service.recoverOnStartup();
  await service.waitForDrain(500);
  service.recoverFromSnapshot([]);
  expect(attempts).toBe(1);
  expect(service.listTurns(id)[0]?.phase).toBe("interrupted");
  db.close();
});

test("stop during retry wait persists across restarts and manual promotion resumes once", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "stop retry",
  });
  const view = createFakeView(id);
  let attempts = 0;
  const runtime = {
    openOrRestoreSession: async () => ++attempts === 1
      ? { ok: false, error: { code: "OFFLINE", message: "offline" } }
      : { ok: true, value: view },
    getRuntimeView: () => view,
    ensureInitialAutoTitle: () => undefined,
    cancelTurn: async () => ({ ok: true }),
    sendPrompt: async () => ({ ok: true }),
  } as unknown as AgentRuntimePort;
  const { record } = repo.enqueuePendingPrompt({ sessionId: id, mode: "follow_up", promptText: "recover", displayPrompt: "recover" });
  const first = new TurnService({ repo, eventBus: new AppEventBus(), runtime });
  first.recoverOnStartup();
  await first.waitForDrain(500);
  expect(first.listQueuedPrompts(id)[0]?.status).toBe("retry_wait");
  await first.cancelTurn(id);
  first.beginDrain();
  expect(repo.peekPendingPrompt(id)?.nextAttemptAt).toBeNull();
  const second = new TurnService({ repo, eventBus: new AppEventBus(), runtime });
  second.recoverOnStartup();
  expect(attempts).toBe(1);
  await second.promoteQueuedPrompt(id, record.id);
  await second.waitForDrain(500);
  expect(attempts).toBe(2);
  expect(second.listTurns(id).map(turn => turn.phase)).toEqual(["done"]);
  db.close();
});

test("automatic retry after an offline open sends exactly once and preserves FIFO", async () => {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const { id } = repo.createSessionRecord({
    chatId: 1, threadId: 1, runtimeId: "codex-native", workspaceRoot: "/tmp/ws", title: "retry order",
  });
  const view = createFakeView(id);
  let attempts = 0;
  const sent: string[] = [];
  const done = Promise.withResolvers<void>();
  const service = new TurnService({
    repo, eventBus: new AppEventBus(),
    runtime: {
      openOrRestoreSession: async () => ++attempts === 1
        ? { ok: false, error: { code: "OFFLINE", message: "offline" } }
        : { ok: true, value: view },
      getRuntimeView: () => view,
      ensureInitialAutoTitle: () => undefined,
      sendPrompt: async (_id: string, prompt: string) => {
        sent.push(prompt);
        if (sent.length === 2) done.resolve();
        return { ok: true };
      },
    } as unknown as AgentRuntimePort,
  });
  try {
    for (const text of ["first", "second"]) {
      repo.enqueuePendingPrompt({ sessionId: id, mode: "follow_up", promptText: text, displayPrompt: text });
    }
    service.recoverOnStartup();
    await service.waitForDrain(500);
    expect(repo.peekPendingPrompt(id)?.state).toBe("retry_wait");
    service.recoverFromSnapshot([]);
    expect(attempts).toBe(1);
    await done.promise;
    await service.waitForDrain(500);
    expect(sent).toEqual(["first", "second"]);
    expect(attempts).toBe(3);
    expect(service.listQueuedPrompts(id)).toEqual([]);
  } finally {
    service.beginDrain();
    db.close();
  }
});

test("tool concurrency survives replay, terminal duplicates and non-tool trace entries", async () => {
  const sessionId = "parallel";
  const coord = new TurnStreamCoordinator({ view: createFakeView(sessionId) });
  coord.setBroadcastSuppressed(true);
  coord.onAutoApproved({ id: "approved", optionId: "once" });
  const emit = (toolCallId: string, status: string, observedAt: number) =>
    coord.onEvent({ type: "tool_call_update", sessionId, toolCallId, status, observedAt });
  emit("A", "pending", 500);
  emit("A", "in_progress", 1000);
  emit("A", "in_progress", 1100);
  emit("B", "in_progress", 1300);
  emit("B", "failed", 1600);
  emit("C", "in_progress", 1600);
  emit("B", "in_progress", 1700);
  emit("A", "completed", 2000);
  emit("A", "completed", 2700);
  emit("D", "completed", 2800);
  coord.onEvent({ type: "plan_proposed", sessionId, text: "next" });
  coord.onEvent({ type: "subagent_update", sessionId, agentId: "sub", state: "running" });
  const { tools } = coord.buildSnapshot();
  expect(summarizeTools(tools)).toEqual({
    total: 4, running: 1, pending: 0, peak: 2, completed: 2, failed: 1, cancelled: 0,
  });
  expect(tools.find(t => t.id === "A")).toMatchObject({ startedAt: 1000, durationMs: 1000, concurrencyAtStart: 1 });
  expect(tools.find(t => t.id === "B")).toMatchObject({ status: "failed", durationMs: 300, concurrencyAtStart: 2 });
  expect(tools.find(t => t.id === "C")?.concurrencyAtStart).toBe(2);
  expect(tools.find(t => t.id === "D")?.durationMs).toBeUndefined();
  expect(tools.find(t => t.id === "approved")?.startedAt).toBeUndefined();
  await coord.finish({ ok: false, isCancelled: true, error: "stop" });
  expect(coord.buildSnapshot().tools.find(t => t.id === "C")?.status).toBe("cancelled");
});

test("a successful turn can leave an Antigravity question pending without reporting an interruption", async () => {
  const sessionId = "question";
  const coord = new TurnStreamCoordinator({ view: createFakeView(sessionId) });
  coord.onEvent({ type: "tool_call_update", sessionId, toolCallId: "Q", title: "Run ask_question", status: "pending" });
  await coord.finish({ ok: true });
  expect(coord.buildSnapshot().tools[0].status).toBe("pending");
});

test("an approval counts exactly once when a matching execution arrives", async () => {
  const sessionId = "approval";
  const counts: number[] = [];
  const coord = new TurnStreamCoordinator({
    view: createFakeView(sessionId),
    onLiveDelta: ({ toolCount, tools }) => {
      expect(toolCount).toBe(summarizeTools(tools ?? []).total);
      counts.push(toolCount);
    },
  });
  coord.onAutoApproved({ id: "T", optionId: "once" });
  expect(counts.at(-1)).toBe(0);
  coord.onEvent({ type: "tool_call", sessionId, toolCallId: "T", title: "read", status: "in_progress" });
  coord.onEvent({ type: "tool_call_update", sessionId, toolCallId: "T", status: "completed" });
  coord.onEvent({ type: "subagent_update", sessionId, agentId: "sub", state: "running" });
  coord.onEvent({ type: "plan_proposed", sessionId, text: "next" });
  expect(counts.at(-1)).toBe(1);
  await coord.finish({ ok: true });
});
