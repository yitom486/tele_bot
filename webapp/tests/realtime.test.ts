import { afterEach, expect, test } from "bun:test";
import { confirmPromptReceipt } from "../src/lib/prompt-receipt";
import { WebRtcInterruptedError } from "../src/lib/webrtc-transport";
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

test("an interrupted prompt can be confirmed before or after the HTTP failure without replay", async () => {
  for (const early of [true, false]) {
    let calls = 0;
    const accept = () => store.getState().applyRealtimeSnapshot({
      type: "hello", ok: true, activeStreams: [{ ...stream("new"), requestId: "req" }],
    });
    const result = await confirmPromptReceipt("background", "req", async () => {
      calls++;
      if (early) {
        accept();
        store.getState().clearLiveStream("background");
      } else {
        setTimeout(accept, 5);
      }
      throw new WebRtcInterruptedError();
    }, 100);
    expect(result).toMatchObject({ accepted: true, queued: false });
    expect(calls).toBe(1);
  }
});

test("other sessions, duplicate text and real server errors cannot confirm a lost receipt", async () => {
  await expect(confirmPromptReceipt("background", "req", async () => {
    store.getState().applyRealtimeSnapshot({
      type: "hello", ok: true, activeStreams: [
        { ...stream("other"), requestId: "different" },
        { ...stream("same"), sessionId: "elsewhere", requestId: "req" },
      ],
    });
    throw new WebRtcInterruptedError();
  }, 10)).rejects.toThrow("请先核对");
  await expect(confirmPromptReceipt("background", "req", async () => {
    store.getState().upsertLiveStream({ ...stream("new"), requestId: "req" });
    throw new Error("拒绝访问");
  }, 10)).rejects.toThrow("拒绝访问");
});

test("a confirmed queue receipt does not resurrect an item that already started", async () => {
  const receipt = await confirmPromptReceipt("background", "queued-request", async () => {
    const state = store.getState();
    state.setSessionQueuedPrompts("background", [{
      sessionId: "background", requestId: "queued-request", id: "queue-item", mode: "follow_up",
      promptText: "one", displayPrompt: "one", attachmentCount: 0, priority: 0, createdAt: 1,
    }]);
    state.setSessionQueuedPrompts("background", []);
    throw new WebRtcInterruptedError();
  }, 50);
  expect(receipt).toEqual({ ok: true, accepted: true, queued: true, status: "queued" });
  expect(store.getState().queuedPrompts.background ?? []).toEqual([]);
});
