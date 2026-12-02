import { parseMarkdownIntoBlocks } from "streamdown";

export interface MarkdownBlockRange {
  start: number;
  end: number;
}

const FENCE_LINE = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d+[.)])[ \t]+)*(?:```|~~~)/m;
const TABLE_RULE = /^[ \t]*(?:>[ \t]*)*(?:\|[ \t]*:?-+:?|:?-+:?[ \t]*\|)/m;
const BLOCK_MATH = /^[ \t]*(?:>[ \t]*)*(?:\$\$|\\\[)/m;
const COMPLEX_BLOCK_INTERVAL_MS = 32;

/** Use Streamdown's boundaries for pacing; the renderer still owns Markdown parsing. */
export function getComplexMarkdownRanges(markdown: string): MarkdownBlockRange[] {
  const isComplex = (block: string) =>
    FENCE_LINE.test(block) || TABLE_RULE.test(block) || BLOCK_MATH.test(block);
  if (!isComplex(markdown)) return [];

  const ranges: MarkdownBlockRange[] = [];
  let start = 0;
  for (const block of parseMarkdownIntoBlocks(markdown)) {
    // The lexer can normalize source whitespace. Use offsets only on exact source slices.
    if (!markdown.startsWith(block, start)) return [];
    const end = start + block.length;
    if (isComplex(block)) ranges.push({ start, end });
    start = end;
  }
  return start === markdown.length ? ranges : [];
}

export function paceComplexMarkdown(
  ranges: readonly MarkdownBlockRange[],
  visibleLength: number,
  nextPosition: number,
  msSincePaint: number,
): number {
  for (const { start, end } of ranges) {
    if (end <= visibleLength) continue;
    if (start > nextPosition) break;
    if (start > visibleLength) return start;
    return msSincePaint >= COMPLEX_BLOCK_INTERVAL_MS ? end : visibleLength;
  }
  return nextPosition;
}
