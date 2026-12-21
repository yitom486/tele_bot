import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mergeBootstrapTurns, type MergeableTurnLike } from "../webapp/src/lib/realtime-sync";
import { computeAnchorScrollDelta, firstPositionAfter, pairMessageReplies } from "../webapp/src/lib/scroll-follow";
import {
  createTouchScrubGesture,
  engageTouchScrubOnHold,
  resolveTouchScrubItemId,
  shouldCommitTouchScrub,
  TOUCH_SCRUB_BAILOUT_HORIZONTAL_PX,
  TOUCH_SCRUB_CANCEL_HORIZONTAL_PX,
  TOUCH_SCRUB_MIN_VERTICAL_PX,
  updateTouchScrubOnMove,
} from "../webapp/src/lib/preview-rail-gesture";

interface FakeTurn extends MergeableTurnLike {
  toolsJson?: string;
}

function makeTurn(index: number, overrides: Partial<FakeTurn> = {}): FakeTurn {
  return {
    id: `turn-${index}`,
    updatedAt: 1_000 + index,
    phase: "completed",
    answerMarkdown: `answer-${index}`,
    errorMessage: null,
    toolsJson: `[{"id":"tool-${index}","detail":"${"x".repeat(2000)}"}]`,
    ...overrides,
  };
}

describe("mergeBootstrapTurns", () => {
  test("a delayed progress snapshot cannot replace a final reply received over WebSocket", () => {
    const partial = { id: "turn", phase: "answering", answerMarkdown: "重视产品体验、可" };
    for (const phase of ["done", "stopped", "error", "interrupted"]) {
      const final = { ...partial, phase, answerMarkdown: "重视产品体验、可维护性。" };
      const shorter = { ...final, answerMarkdown: "最终版" };
      expect(mergeBootstrapTurns([final], [partial])).toEqual([final]);
      expect(mergeBootstrapTurns([partial], [shorter])).toEqual([shorter]);
      expect(mergeBootstrapTurns([shorter], [partial])).toEqual([shorter]);
    }
  });

  test("returns incoming turns directly on cold cache", () => {
    const incoming = [makeTurn(30), makeTurn(29), makeTurn(28)];
    expect(mergeBootstrapTurns(undefined, incoming)).toBe(incoming);
    expect(mergeBootstrapTurns([], incoming)).toBe(incoming);
  });

  test("preserves all 30 existing turns and identity reference when incoming bootstrap window has compacted duplicates", () => {
    const existing = Array.from({ length: 30 }, (_, idx) => makeTurn(30 - idx));
    const compactedBootstrap = existing.slice(0, 8).map((turn) => ({
      ...turn,
      toolsJson: '[{"id":"compacted","detail":"truncated"}]',
    }));

    const merged = mergeBootstrapTurns(existing, compactedBootstrap);
    expect(merged).toBe(existing);
    expect(merged).toHaveLength(30);
    expect(merged[0]?.toolsJson?.length).toBeGreaterThan(2000);
  });

  test("prepends new head turn while retaining full 30-turn tail", () => {
    const existing = Array.from({ length: 30 }, (_, idx) => makeTurn(30 - idx));
    const incoming = [
      makeTurn(31),
      ...Array.from({ length: 7 }, (_, idx) => makeTurn(30 - idx)),
    ];

    const merged = mergeBootstrapTurns(existing, incoming);
    expect(merged).toHaveLength(31);
    expect(merged.map((t) => t.id)).toEqual(
      Array.from({ length: 31 }, (_, idx) => `turn-${31 - idx}`),
    );
  });

  test("updates changed head turn in place while preserving older history tail", () => {
    const existing = Array.from({ length: 30 }, (_, idx) => makeTurn(30 - idx));
    const updated30 = makeTurn(30, {
      updatedAt: existing[0]!.updatedAt! + 50,
      phase: "completed",
      answerMarkdown: "updated-30-final",
    });
    const incoming = [updated30, ...existing.slice(1, 8)];

    const merged = mergeBootstrapTurns(existing, incoming);
    expect(merged).toHaveLength(30);
    expect(merged[0]?.answerMarkdown).toBe("updated-30-final");
    expect(merged[29]?.id).toBe("turn-1");
  });
});

describe("long conversation navigation", () => {
  test("finds the first edge strictly past the viewport threshold with logarithmic layout reads", () => {
    const edges = [0, 8, 8, 15, 40];
    for (const threshold of [-1, 0, 7, 8, 9, 40, 100]) {
      const expected = edges.filter((edge) => edge <= threshold).length;
      expect(firstPositionAfter(edges.length, threshold, (i) => edges[i])).toBe(expected);
    }
    let reads = 0;
    expect(firstPositionAfter(2000, 1988, (index) => {
      reads++;
      return index;
    })).toBe(1989);
    expect(reads).toBeLessThanOrEqual(11);
  });

  test("pairs a question only with its own first response and skips non-message rows", () => {
    const rows = ["user", "assistant", "assistant", "user", "user", "tool", "assistant", "user"]
      .map((from) => ({ dataset: { from } }));
    const replies = pairMessageReplies(rows);
    expect(replies.get(rows[0])).toBe(rows[1]);
    expect(replies.get(rows[3])).toBeUndefined();
    expect(replies.get(rows[4])).toBe(rows[6]);
    expect(replies.get(rows[7])).toBeUndefined();
  });
});

describe("computeAnchorScrollDelta", () => {
  test("ignores sub-deadzone jitter and returns signed pixel delta otherwise", () => {
    expect(computeAnchorScrollDelta(120.4, 120, 1)).toBe(0);
    expect(computeAnchorScrollDelta(119.2, 120, 1)).toBe(0);
    expect(computeAnchorScrollDelta(420, 120, 1)).toBe(300);
    expect(computeAnchorScrollDelta(40, 120, 2)).toBe(-80);
  });
});

describe("preview-rail touch scrub state machine", () => {
  const baseParams = {
    pointerId: 1,
    startX: 12,
    startY: 140,
    startTop: 100,
    itemSize: 9,
    ids: Array.from({ length: 10 }, (_, idx) => `item-${idx}`),
  };

  test("does not commit on a quick accidental tap without hold or vertical drag", () => {
    const initial = createTouchScrubGesture(baseParams);
    expect(initial.engaged).toBe(false);
    expect(shouldCommitTouchScrub(initial, true)).toBe(false);
  });

  test("cancels immediately on horizontal swipe", () => {
    const initial = createTouchScrubGesture(baseParams);
    const moved = updateTouchScrubOnMove(
      initial,
      baseParams.startX + TOUCH_SCRUB_CANCEL_HORIZONTAL_PX,
      baseParams.startY + 2,
    );
    expect(moved.cancelled).toBe(true);
    expect(moved.engaged).toBe(false);
    expect(shouldCommitTouchScrub(moved, true)).toBe(false);

    const afterHold = engageTouchScrubOnHold(moved);
    expect(afterHold.cancelled).toBe(true);
    expect(afterHold.engaged).toBe(false);
  });

  test("engages on deliberate vertical scrub and commits target item on release", () => {
    const initial = createTouchScrubGesture(baseParams);
    const scrubY = baseParams.startY + TOUCH_SCRUB_MIN_VERTICAL_PX + 8;
    const moved = updateTouchScrubOnMove(initial, baseParams.startX + 1, scrubY);
    expect(moved.engaged).toBe(true);
    expect(moved.cancelled).toBe(false);
    expect(moved.bailedOut).toBe(false);
    expect(shouldCommitTouchScrub(moved, true)).toBe(true);
    expect(shouldCommitTouchScrub(moved, false)).toBe(false);
    expect(resolveTouchScrubItemId(moved, scrubY)).toBe("item-6");
  });

  test("engages on press-and-hold and supports horizontal bailout to cancel", () => {
    const initial = createTouchScrubGesture(baseParams);
    const held = engageTouchScrubOnHold(initial);
    expect(held.engaged).toBe(true);
    expect(shouldCommitTouchScrub(held, true)).toBe(true);

    const bailed = updateTouchScrubOnMove(
      held,
      baseParams.startX + TOUCH_SCRUB_BAILOUT_HORIZONTAL_PX + 10,
      baseParams.startY + 5,
    );
    expect(bailed.bailedOut).toBe(true);
    expect(shouldCommitTouchScrub(bailed, true)).toBe(false);

    const recovered = updateTouchScrubOnMove(bailed, baseParams.startX + 10, baseParams.startY + 5);
    expect(recovered.bailedOut).toBe(false);
    expect(shouldCommitTouchScrub(recovered, true)).toBe(true);
  });
});

describe("viewport scroll & horizontal containment invariants", () => {
  const rootDir = resolve(import.meta.dir, "..");
  const scrollerSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/agents/message-scroller.tsx"),
    "utf8",
  );
  const threadSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/assistant-ui/elements/thread.aui.tsx"),
    "utf8",
  );
  const cssSrc = readFileSync(resolve(rootDir, "webapp/src/index.css"), "utf8");

  test("locks horizontal viewport overflow and uses dynamic overflow-anchor when reading history", () => {
    expect(scrollerSrc).toContain("overflow-x-hidden overflow-y-auto");
    expect(scrollerSrc).toContain('busy || atLiveEdge ? "[overflow-anchor:none]" : "[overflow-anchor:auto]"');
    expect(cssSrc).toContain("overscroll-behavior-x: none;");
  });

  test("constrains user and assistant message containers so long tokens cannot force horizontal pan", () => {
    expect(threadSrc).toContain("grid-cols-[minmax(48px,1fr)_minmax(0,auto)]");
    expect(threadSrc).toContain("[overflow-wrap:anywhere]");
    expect(cssSrc).toContain('[data-streamdown="inline-code"]');
  });
});
