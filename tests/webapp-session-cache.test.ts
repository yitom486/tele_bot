import { describe, expect, test } from "bun:test";
import type { TurnRecordDto } from "../src/shared/contracts";
import { compactTurnsForCache } from "../webapp/src/lib/session-cache";
import { pruneLruSessions, touchLruSession } from "../webapp/src/lib/session-lru";

function makeTurn(id: string, answerLen = 20): TurnRecordDto {
  return {
    id,
    sessionId: "s1",
    userPrompt: `prompt-${id}`,
    answerMarkdown: "a".repeat(answerLen),
    thoughtText: "t".repeat(10),
    toolsJson: "[]",
    planJson: "[]",
    modelLabel: "m",
    thinkingLabel: "—",
    modeLabel: "default",
    phase: "done",
    elapsedSec: 1,
    errorMessage: null,
    createdAt: Date.now(),
  };
}

describe("session-lru keep-alive pool", () => {
  test("promotes selected session to MRU and evicts oldest beyond maxSlots", () => {
    let slots: string[] = [];
    slots = touchLruSession(slots, "s1", 3);
    slots = touchLruSession(slots, "s2", 3);
    slots = touchLruSession(slots, "s3", 3);
    expect(slots).toEqual(["s3", "s2", "s1"]);

    // Touching s1 moves it to front without eviction
    slots = touchLruSession(slots, "s1", 3);
    expect(slots).toEqual(["s1", "s3", "s2"]);

    // Adding s4 evicts least recently used (s2)
    slots = touchLruSession(slots, "s4", 3);
    expect(slots).toEqual(["s4", "s1", "s3"]);

    // Touching current MRU returns exact same array reference (no wasted React re-render)
    const same = touchLruSession(slots, "s4", 3);
    expect(same).toBe(slots);
  });

  test("prunes archived/removed sessions while keeping valid ones in order", () => {
    const slots = ["s4", "s1", "s3"];
    const pruned = pruneLruSessions(slots, new Set(["s4", "s3"]));
    expect(pruned).toEqual(["s4", "s3"]);

    // No-op prune preserves reference equality
    expect(pruneLruSessions(pruned, new Set(["s4", "s3", "s9"]))).toBe(pruned);
  });
});

describe("session-cache compaction", () => {
  test("limits cached turns per session to 10 and bounds oversized markdown/tools", () => {
    const turns = Array.from({ length: 15 }, (_, i) => makeTurn(`t-${i}`, i === 0 ? 50_000 : 100));
    turns[0].toolsJson = "x".repeat(20_000);
    const compacted = compactTurnsForCache(turns);

    expect(compacted.length).toBe(10);
    expect(compacted[0].id).toBe("t-0");
    expect(compacted[0].answerMarkdown.length).toBeLessThanOrEqual(16_000);
    expect(compacted[0].toolsJson).toBe("[]");
  });
});
