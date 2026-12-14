import { afterEach, expect, test } from "bun:test";
import { computeReconnectInvalidations, reconnectDelay } from "../src/lib/realtime-sync";
import { useWorkbenchStore as store, type LiveStreamState } from "../src/stores/workbench-store";

afterEach(() => store.setState(store.getInitialState(), true));

function stream(turnId: string): LiveStreamState {
  return {
    sessionId: "background", turnId, userPrompt: "prompt", phase: "answering", elapsedSec: 1,
    thoughtLength: 0, thoughtText: "", toolCount: 0, answerLength: 0, answerMarkdown: "", answerPreview: "",
  };
}

test("reconnect refreshes a background session that advanced to another turn while offline", () => {
  const sync = computeReconnectInvalidations({
    isReconnect: true,
    previousStreams: [stream("old"), { sessionId: "legacy", startedAt: 1 }, { sessionId: "same", turnId: "t" }],
    nextActiveStreams: [stream("new"), { sessionId: "legacy", startedAt: 2 }, { sessionId: "same", turnId: "t" }],
    selectedSessionId: "reading",
  });
  expect(sync.sessionIdsToRefresh).toEqual(["reading", "background", "legacy"]);
});

test("a new turn never inherits the last turn's plan or text in a batched update", () => {
  store.getState().batchUpsertLiveStreams([
    { ...stream("old"), proposedPlan: "old plan", answerMarkdown: "old answer" },
    { ...stream("new"), incremental: true, answerDelta: "new answer" },
  ]);
  const live = store.getState().liveStreams.background;
  expect(live.answerMarkdown).toBe("new answer");
  expect(live.proposedPlan).toBeUndefined();
});

test("hello atomically replaces live state and blocks a late queue read even for an unseen session", () => {
  const before = store.getState();
  const snapshots: boolean[] = [];
  const unsubscribe = store.subscribe((state) => snapshots.push(state.wsConnected));
  try {
    before.applyRealtimeSnapshot({ type: "hello", ok: true, activeStreams: [stream("active")] });
    expect(snapshots).toEqual([true]);
    const queued = {
      sessionId: "previously-empty", id: "old", mode: "follow_up" as const, priority: 0,
      promptText: "old", displayPrompt: "old", attachmentCount: 0, createdAt: 1,
    };
    before.reconcileSessionQueuedPrompts(queued.sessionId, [queued], 0, before.snapshotRevision);
    expect(store.getState().queuedPrompts).toEqual({});
    const current = store.getState();
    current.reconcileSessionQueuedPrompts(queued.sessionId, [queued], 0, current.snapshotRevision);
    expect(store.getState().queuedPrompts[queued.sessionId]).toEqual([queued]);
    current.applyRealtimeSnapshot({ type: "hello", ok: true });
    expect(store.getState().queuedPrompts).toEqual({});
    expect(store.getState().liveStreams).toEqual({});
  } finally {
    unsubscribe();
  }
});

test("repeated handshake failures back off with jitter and a bounded delay", () => {
  expect(reconnectDelay(0, 500, 0.5)).toBe(500);
  expect(reconnectDelay(1, 500, 0.5)).toBe(1000);
  expect(reconnectDelay(2, 2500, 0)).toBeLessThan(reconnectDelay(2, 2500, 1));
  expect(reconnectDelay(100, 2500, 1)).toBeLessThanOrEqual(30_000);
});
