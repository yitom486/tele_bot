import { describe, expect, test } from "bun:test";
import type { QueuedPromptDto } from "@shared/contracts";
import {
  resolveToolCallResult,
  shouldClearLiveStream,
  sortQueuedPrompts,
  upsertQueuedPromptList,
} from "../webapp/src/lib/queue-state";

function makeQueueItem(overrides: Partial<QueuedPromptDto>): QueuedPromptDto {
  return {
    id: overrides.id ?? "q-1",
    sessionId: overrides.sessionId ?? "s-1",
    requestId: overrides.requestId ?? null,
    mode: overrides.mode ?? "follow_up",
    priority: overrides.priority ?? 0,
    promptText: overrides.promptText ?? "hello",
    displayPrompt: overrides.displayPrompt ?? "hello",
    attachmentCount: overrides.attachmentCount ?? 0,
    createdAt: overrides.createdAt ?? 1000,
  };
}

describe("WebApp queue reconciliation & running tool shimmer state", () => {
  test("resolveToolCallResult omits result for active running/pending tools during streaming so shimmer activates", () => {
    expect(resolveToolCallResult({ status: "running" }, true)).toBeUndefined();
    expect(resolveToolCallResult({ status: "in_progress" }, true)).toBeUndefined();
    expect(resolveToolCallResult({ status: "pending" }, true)).toBeUndefined();
    expect(resolveToolCallResult({ status: "done" }, true)).toBe("done");
    expect(resolveToolCallResult({ status: "failed" }, true)).toBe("failed");
    expect(resolveToolCallResult({ status: "done", approvalNote: "auto" }, true)).toBe(
      "done · auto",
    );

    // Historical / completed turns must never stay spinning even if status was left running
    expect(resolveToolCallResult({ status: "running" }, false)).toBe("running");
    expect(resolveToolCallResult({ status: "pending" }, false)).toBe("pending");
  });

  test("upsertQueuedPromptList deduplicates by id/requestId and orders steer before follow-up", () => {
    const a = makeQueueItem({ id: "q1", requestId: "r1", priority: 0, createdAt: 100 });
    const b = makeQueueItem({ id: "q2", requestId: "r2", priority: 0, createdAt: 200 });
    const steer = makeQueueItem({
      id: "q3",
      requestId: "r3",
      mode: "steer",
      priority: 1,
      createdAt: 300,
    });

    let list = upsertQueuedPromptList([], b);
    list = upsertQueuedPromptList(list, a);
    list = upsertQueuedPromptList(list, steer);
    expect(list.map((x) => x.id)).toEqual(["q3", "q1", "q2"]);

    // Duplicate requestId replaces older item cleanly without duplicating
    const bRetry = makeQueueItem({
      id: "q2-dup",
      requestId: "r2",
      priority: 0,
      createdAt: 200,
      displayPrompt: "updated",
    });
    list = upsertQueuedPromptList(list, bRetry);
    expect(list).toHaveLength(3);
    expect(sortQueuedPrompts(list).find((x) => x.requestId === "r2")?.displayPrompt).toBe(
      "updated",
    );
  });

  test("shouldClearLiveStream protects newly handed-off Turn 2 from stale Turn 1 cleanup", () => {
    expect(
      shouldClearLiveStream(
        { turnId: "turn-2", startedAt: 2000 },
        { expectedTurnId: "turn-1", maxStartedAt: 1500 },
      ),
    ).toBe(false);

    // Bootstrap Turn 2 (turnId not assigned yet) with newer startedAt must not be wiped by Turn 1
    expect(
      shouldClearLiveStream(
        { turnId: undefined, startedAt: 2000 },
        { expectedTurnId: "turn-1", maxStartedAt: 1500 },
      ),
    ).toBe(false);

    // Matching Turn 1 clears cleanly
    expect(
      shouldClearLiveStream(
        { turnId: "turn-1", startedAt: 1000 },
        { expectedTurnId: "turn-1", maxStartedAt: 1500 },
      ),
    ).toBe(true);
  });
});
