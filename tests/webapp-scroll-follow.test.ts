import { describe, expect, test } from "bun:test";
import { getNextFollowScrollTop } from "../webapp/src/lib/scroll-follow";

describe("streaming scroll follow", () => {
  test("moves partway toward new content and keeps up when more content arrives", () => {
    const first = getNextFollowScrollTop(300, 324, 16.67);
    expect(first).toBeGreaterThan(300);
    expect(first).toBeLessThan(324);

    let position = first;
    for (let index = 0; index < 14; index++) {
      position = getNextFollowScrollTop(position, 460, 16.67);
    }
    expect(position).toBe(460);
  });

  test("covers the same distance over equal time at 60 and 120 Hz", () => {
    const advance = (hz: number) => {
      let position = 0;
      for (let index = 0; index < hz / 20; index++) {
        position = getNextFollowScrollTop(position, 240, 1000 / hz);
      }
      return position;
    };
    expect(advance(60)).toBeCloseTo(advance(120), 8);
  });
});
