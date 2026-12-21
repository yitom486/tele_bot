import { describe, expect, test } from "bun:test";
import {
  StreamPacer,
  snapToSafeCodepointEnd,
} from "../webapp/src/lib/stream-pacer";
import {
  getComplexMarkdownRanges,
  paceComplexMarkdown,
} from "../webapp/src/lib/streaming-markdown";

describe("smooth streaming text helpers", () => {
  test("a single burst advances gradually, reaches the end and stays idle", () => {
    const p = new StreamPacer("", 0);
    p.append("流".repeat(60), 100);
    const first = p.advance(116);
    expect(first).toBeGreaterThanOrEqual(4);
    expect(first).toBeLessThanOrEqual(16);
    let end = first;
    for (let i = 2; i <= 20; i++) {
      const next = p.advance(100 + i * 16);
      expect(next).toBeGreaterThanOrEqual(end);
      end = next;
    }
    expect(end).toBe(60);
    expect(p.pending).toBe(false);
  });

  test("60 and 120 Hz show the same prose within one character over equal time", () => {
    const progress = (hz: number) => {
      const p = new StreamPacer("", 0);
      p.append("流".repeat(60), 100);
      let end = 0;
      for (let frame = 1; frame <= hz / 10; frame++) end = p.advance(100 + frame * 1000 / hz);
      return end;
    };
    expect(Math.abs(progress(120) - progress(60))).toBeLessThanOrEqual(1);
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
