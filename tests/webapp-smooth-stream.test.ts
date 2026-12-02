import { describe, expect, test } from "bun:test";
import {
  computeNextStreamPosition,
  snapToSafeCodepointEnd,
} from "../webapp/src/hooks/use-smooth-stream-text";
import {
  getComplexMarkdownRanges,
  paceComplexMarkdown,
} from "../webapp/src/lib/streaming-markdown";

describe("smooth streaming text helpers", () => {
  test("passes tiny chunks immediately and smoothly paces large bursts", () => {
    expect(computeNextStreamPosition(10, 10, 16)).toBe(10);
    expect(computeNextStreamPosition(10, 12, 16)).toBe(12);

    // A 60-char Codex burst advances smoothly across ~10-14 frames (~16ms each) instead of slapping all 60 chars at once
    const firstStep = computeNextStreamPosition(0, 60, 16);
    expect(firstStep).toBeGreaterThanOrEqual(4);
    expect(firstStep).toBeLessThanOrEqual(16);

    // Converges to full target length monotonically within ~25 frames
    let len = 0;
    let frames = 0;
    while (len < 60 && frames < 40) {
      const next = computeNextStreamPosition(len, 60, 16);
      expect(next).toBeGreaterThan(len);
      len = next;
      frames += 1;
    }
    expect(len).toBe(60);
    expect(frames).toBeGreaterThanOrEqual(6);
    expect(frames).toBeLessThanOrEqual(30);
  });

  test("60Hz and 120Hz advance the prose by the same amount over equal time", () => {
    const progress = (hz: number) => {
      let position = 0;
      for (let frame = 0; frame < hz / 10; frame++) {
        position = computeNextStreamPosition(position, 60, 1_000 / hz);
      }
      return position;
    };
    expect(progress(120)).toBeCloseTo(progress(60), 8);
  });

  test("snapToSafeCodepointEnd never slices UTF-16 surrogate pairs in half", () => {
    const text = "hi🎉ok";
    // "hi" = 0..2, "🎉" = 2..4 (high surrogate at 2, low surrogate at 3)
    expect(snapToSafeCodepointEnd(text, 2)).toBe(2);
    expect(snapToSafeCodepointEnd(text, 3)).toBe(4);
    expect(snapToSafeCodepointEnd(text, 4)).toBe(4);
    expect(snapToSafeCodepointEnd(text, 99)).toBe(text.length);
  });

  test("keeps prose smooth while revealing fenced code, tables and diagrams as batches", () => {
    const prose = "普通文字\n\n";
    const code = "```ts\nconst count = 1;\n```\n\n";
    const table = "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n";
    const diagram = "~~~mermaid\ngraph TD\n  A --> B";
    const ranges = getComplexMarkdownRanges(prose + code + table + diagram);
    expect(ranges.map(({ start, end }) => (prose + code + table + diagram).slice(start, end))).toEqual([
      code, table, diagram,
    ]);
    expect(paceComplexMarkdown(ranges, 0, 3, 8)).toBe(3);
    expect(paceComplexMarkdown(ranges, 3, prose.length + 1, 8)).toBe(prose.length);
    expect(paceComplexMarkdown(ranges, prose.length, prose.length + 1, 16)).toBe(prose.length);
    expect(paceComplexMarkdown(ranges, prose.length, prose.length + 1, 33)).toBe(prose.length + code.length);
  });

  test("batches single-column tables", () => {
    const table = "| Name |\n| --- |\n| A |";
    expect(getComplexMarkdownRanges(table)).toEqual([{ start: 0, end: table.length }]);
  });
});
