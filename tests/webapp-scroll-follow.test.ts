import { describe, expect, test } from "bun:test";
import { stepFollowSpring, topPullOffset } from "../webapp/src/lib/scroll-follow";

describe("streaming scroll follow", () => {
  test("eases into each line, keeps velocity across bursts and settles without overshooting", () => {
    let frame = stepFollowSpring(300, 0, 324, 16.67);
    expect(frame.top).toBeGreaterThan(300);
    expect(frame.top).toBeLessThan(306);
    const next = stepFollowSpring(frame.top, frame.velocity, 324, 16.67);
    expect(next.top - frame.top).toBeGreaterThan(frame.top - 300);
    for (let index = 0; index < 14; index++) {
      const previous = frame.top;
      frame = stepFollowSpring(frame.top, frame.velocity, 460, 16.67);
      expect(frame.top).toBeGreaterThanOrEqual(previous);
      expect(frame.top).toBeLessThanOrEqual(460);
    }
    expect(frame).toEqual({ top: 460, velocity: 0 });
  });

  test("covers the same distance over equal time at 60 and 120 Hz", () => {
    const advance = (hz: number) => {
      let frame = { top: 0, velocity: 0 };
      for (let index = 0; index < hz / 20; index++) {
        frame = stepFollowSpring(frame.top, frame.velocity, 240, 1000 / hz);
      }
      return frame.top;
    };
    expect(advance(60)).toBeCloseTo(advance(120), 8);
  });

  test("a collapsed tool, a stalled frame and a small remaining gap settle exactly", () => {
    expect(stepFollowSpring(500, 2, 300, 16)).toEqual({ top: 300, velocity: 0 });
    expect(stepFollowSpring(12, 0.8, 16, 16)).toEqual({ top: 16, velocity: 0 });
    expect(stepFollowSpring(0, 0, 500, 2000)).toEqual({ top: 500, velocity: 0 });
  });

  test("top edge resistance increases with drag and caps travel", () => {
    expect(topPullOffset(-10)).toBe(0);
    expect(topPullOffset(80)).toBeGreaterThan(topPullOffset(40));
    expect(topPullOffset(80)).toBeLessThan(2 * topPullOffset(40));
    expect(topPullOffset(1000)).toBeLessThanOrEqual(42);
  });
});

test("live follow limits single-frame jumps, catches up and releases near the edge", () => {
  for (const hz of [60, 120]) {
    let frame = { top: 0, velocity: 0 };
    let peak = 0;
    for (let i = 0; i < hz / 2; i++) {
      const prev = frame.top;
      frame = stepFollowSpring(frame.top, frame.velocity, 144, 1000 / hz, 540);
      expect(frame.top).toBeGreaterThanOrEqual(prev);
      expect(frame.top).toBeLessThanOrEqual(144);
      peak = Math.max(peak, frame.top - prev);
    }
    expect(peak).toBeLessThan(960 / hz);
    expect(frame).toEqual({ top: 144, velocity: 0 });
  }
  expect(stepFollowSpring(0, 0, 1200, 500, 540)).toEqual({ top: 1200, velocity: 0 });
});
