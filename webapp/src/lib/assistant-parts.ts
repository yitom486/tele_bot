export interface PartLike {
  readonly type: string;
  readonly text?: string;
}

const MAX_BRIEF_NARRATION_CHARS = 220;

/**
 * Returns true only for short, plain, single-paragraph progress narrations (e.g.
 * "我先看一下相关实现，再补充测试。"). Substantive answers containing headings,
 * fenced code blocks, tables, multi-item lists, multiple paragraphs, or >220 chars
 * are NEVER downgraded to interim narration even if a trailing tool call follows them.
 */
export function isBriefInterimNarrationText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_BRIEF_NARRATION_CHARS) return false;
  if (trimmed.includes("\n\n")) return false;
  if (/```/.test(trimmed)) return false;
  if (/^#{1,6}\s/m.test(trimmed)) return false;
  if (/^\|.+\|/m.test(trimmed)) return false;
  const listLines = trimmed.match(/^\s*(?:[-*+]|\d+\.)\s+/gm);
  if (listLines && listLines.length >= 2) return false;
  return true;
}

/**
 * Computes which `text` part indices in an assistant message are brief interim narrations
 * (plain short progress notes followed by at least one subsequent tool-call or reasoning part).
 */
export function classifyInterimNarrationIndices(parts: readonly PartLike[]): Set<number> {
  const indices = new Set<number>();
  let hasLaterOp = false;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === "tool-call" || part.type === "reasoning") {
      hasLaterOp = true;
    } else if (part.type === "text" && hasLaterOp && isBriefInterimNarrationText(part.text ?? "")) {
      indices.add(i);
    }
  }
  return indices;
}

export interface ChainOfThoughtSummaryStats {
  toolCount: number;
  reasoningCount: number;
  narrationCount: number;
  /** Number of distinct contiguous sub-blocks (e.g., tool-run, reasoning-run, narration). */
  distinctSubBlocks: number;
  /** True if a substantive answer (non-interim text, image, or file) exists after this group. */
  hasSubstantiveAfter: boolean;
}

export function summarizeChainOfThoughtGroup(
  parts: readonly PartLike[],
  indices: readonly number[],
): ChainOfThoughtSummaryStats {
  let toolCount = 0;
  let reasoningCount = 0;
  let narrationCount = 0;
  let distinctSubBlocks = 0;
  let prevKind: string | null = null;
  let maxIndex = -1;

  for (const idx of indices) {
    const part = parts[idx];
    if (!part) continue;
    if (idx > maxIndex) maxIndex = idx;

    let kind: string;
    if (part.type === "tool-call") {
      toolCount += 1;
      kind = "tool";
    } else if (part.type === "reasoning") {
      reasoningCount += 1;
      kind = "reasoning";
    } else if (part.type === "text") {
      narrationCount += 1;
      kind = "narration";
    } else {
      kind = part.type;
    }

    if (kind !== prevKind) {
      distinctSubBlocks += 1;
      prevKind = kind;
    }
  }

  let hasSubstantiveAfter = false;
  if (maxIndex >= 0) {
    const interimSet = classifyInterimNarrationIndices(parts);
    for (let i = maxIndex + 1; i < parts.length; i += 1) {
      const p = parts[i];
      if (!p) continue;
      if (p.type === "image" || p.type === "file") {
        hasSubstantiveAfter = true;
        break;
      }
      if (p.type === "text" && !interimSet.has(i) && (p.text ?? "").trim().length > 0) {
        hasSubstantiveAfter = true;
        break;
      }
    }
  }

  return {
    toolCount,
    reasoningCount,
    narrationCount,
    distinctSubBlocks,
    hasSubstantiveAfter,
  };
}

export function formatChainOfThoughtSummary(
  stats: Pick<ChainOfThoughtSummaryStats, "toolCount" | "reasoningCount" | "narrationCount">,
  isLive: boolean,
): string {
  const details: string[] = [];
  if (stats.reasoningCount > 0) {
    details.push(`${stats.reasoningCount} 段思考`);
  }
  if (stats.toolCount > 0) {
    details.push(`${stats.toolCount} 项工具`);
  }
  if (stats.narrationCount > 0 && details.length === 0) {
    details.push(`${stats.narrationCount} 条进展`);
  }
  const suffix = details.length > 0 ? ` · ${details.join(" · ")}` : "";
  return isLive ? `正在执行过程${suffix}…` : `已完成执行过程${suffix}`;
}
