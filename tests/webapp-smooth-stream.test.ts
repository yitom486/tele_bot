import { describe, expect, test } from "bun:test";
import {
  computeNextStreamLength,
  snapToSafeCodepointEnd,
} from "../webapp/src/hooks/use-smooth-stream-text";

describe("smooth streaming text helpers", () => {
  test("computeNextStreamLength passes tiny chunks immediately and smoothly paces large bursts", () => {
    expect(computeNextStreamLength(10, 10, 16)).toBe(10);
    expect(computeNextStreamLength(10, 12, 16)).toBe(12);

    // A 60-char Codex burst advances smoothly across ~10-14 frames (~16ms each) instead of slapping all 60 chars at once
    const firstStep = computeNextStreamLength(0, 60, 16);
    expect(firstStep).toBeGreaterThanOrEqual(4);
    expect(firstStep).toBeLessThanOrEqual(12);

    // Converges to full target length monotonically within ~25 frames
    let len = 0;
    let frames = 0;
    while (len < 60 && frames < 40) {
      const next = computeNextStreamLength(len, 60, 16);
      expect(next).toBeGreaterThan(len);
      len = next;
      frames += 1;
    }
    expect(len).toBe(60);
    expect(frames).toBeGreaterThanOrEqual(6);
    expect(frames).toBeLessThanOrEqual(30);
  });

  test("snapToSafeCodepointEnd never slices UTF-16 surrogate pairs in half", () => {
    const text = "hi🎉ok";
    // "hi" = 0..2, "🎉" = 2..4 (high surrogate at 2, low surrogate at 3)
    expect(snapToSafeCodepointEnd(text, 2)).toBe(2);
    expect(snapToSafeCodepointEnd(text, 3)).toBe(4);
    expect(snapToSafeCodepointEnd(text, 4)).toBe(4);
    expect(snapToSafeCodepointEnd(text, 99)).toBe(text.length);
  });
});
