import type { ToolTraceItemDto, TurnRecordDto, TurnSegmentDto } from "@shared/contracts";

export interface PendingQuestionOption {
  index: string;
  label: string;
  recommended: boolean;
}

export interface PendingQuestionSpec {
  turnId: string;
  question: string;
  isMultiSelect: boolean;
  options: PendingQuestionOption[];
}

function parseJsonArray<T>(raw?: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function isPendingAskQuestionTool(t: ToolTraceItemDto): boolean {
  const status = (t.status ?? "").toLowerCase();
  if (status !== "pending" && status !== "in_progress" && status !== "running") {
    return false;
  }
  const title = (t.title ?? "").toLowerCase();
  return title.includes("ask_question") || title.includes("askuserquestion");
}

function stripRecommendedTag(raw: string): { label: string; recommended: boolean } {
  const match = raw.match(/^\(\s*recommended\s*\)\s*/i);
  if (match) {
    return { label: raw.slice(match[0].length).trim(), recommended: true };
  }
  const zhMatch = raw.match(/^（\s*推荐\s*）\s*|^\(\s*推荐\s*\)\s*/);
  if (zhMatch) {
    return { label: raw.slice(zhMatch[0].length).trim(), recommended: true };
  }
  return { label: raw.trim(), recommended: false };
}

/**
 * Parses antigravity-cli / ACP `ask_question` markdown prompts that end the turn with a
 * `pending` `Run ask_question` tool call and numbered option bullets (`- [1] ...`).
 */
export function extractPendingQuestion(turn: TurnRecordDto | undefined): PendingQuestionSpec | null {
  if (!turn || turn.phase !== "done") return null;

  const tools = parseJsonArray<ToolTraceItemDto>(turn.toolsJson);
  if (!tools.some(isPendingAskQuestionTool)) return null;

  // Prefer the last text segment (after `Run ask_question`), falling back to answerMarkdown
  const segments = parseJsonArray<TurnSegmentDto>(turn.segmentsJson);
  let sourceText = "";
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg?.type === "text" && seg.text.trim()) {
      sourceText = seg.text;
      break;
    }
  }
  if (!sourceText) {
    sourceText = turn.answerMarkdown || "";
  }
  if (!sourceText.trim()) return null;

  const lines = sourceText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const options: PendingQuestionOption[] = [];
  const questionLines: string[] = [];

  for (const line of lines) {
    const bracketMatch = line.match(/^(?:[-*•]\s*)?\[(\d+)\]\s+(.+)$/);
    const numberedMatch = !bracketMatch ? line.match(/^(\d+)[.)]\s+(.+)$/) : null;
    const matched = bracketMatch ?? numberedMatch;
    if (matched) {
      const { label, recommended } = stripRecommendedTag(matched[2]);
      if (label) {
        options.push({
          index: matched[1],
          label,
          recommended,
        });
      }
      continue;
    }
    if (options.length === 0) {
      questionLines.push(line);
    }
  }

  if (options.length < 2) return null;

  const question = questionLines.join(" ").trim() || "请选择一个选项继续";
  const isMultiSelect = /多选|select all|multiple|可任选多项/i.test(question);

  return {
    turnId: turn.id,
    question,
    isMultiSelect,
    options,
  };
}
