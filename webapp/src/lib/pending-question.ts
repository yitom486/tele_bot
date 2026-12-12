import type {
  PlanEntryDto,
  ToolTraceItemDto,
  TurnRecordDto,
  TurnSegmentDto,
} from "../../../src/shared/contracts";

export interface PendingQuestionOption {
  index: string;
  label: string;
  recommended: boolean;
}

export interface PendingQuestionItem {
  id: string;
  question: string;
  isMultiSelect: boolean;
  options: PendingQuestionOption[];
}

export interface PendingQuestionSpec {
  turnId: string;
  /** First question text (kept for single-question convenience & compatibility). */
  question: string;
  /** First question multi-select flag (kept for compatibility). */
  isMultiSelect: boolean;
  /** First question options (kept for compatibility). */
  options: PendingQuestionOption[];
  /** All parsed questions (length >= 1). Supports both single and multi-question prompts. */
  questions: PendingQuestionItem[];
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

function isMultiSelectPrompt(question: string): boolean {
  return /多选|select all|multiple|可任选多项|可多选/i.test(question);
}

/**
 * Parses antigravity-cli / ACP `ask_question` markdown prompts that end the turn with a
 * `pending` `Run ask_question` tool call and one or more numbered option groups (`- [1] ...`).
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

  const parsedQuestions: PendingQuestionItem[] = [];
  let currentQuestionLines: string[] = [];
  let currentOptions: PendingQuestionOption[] = [];
  let lastOptionNum = 0;

  const flushCurrent = () => {
    if (currentOptions.length >= 2) {
      const qText = currentQuestionLines.join(" ").trim() || `问题 ${parsedQuestions.length + 1}`;
      parsedQuestions.push({
        id: `q${parsedQuestions.length + 1}`,
        question: qText,
        isMultiSelect: isMultiSelectPrompt(qText),
        options: currentOptions,
      });
    }
    currentQuestionLines = [];
    currentOptions = [];
    lastOptionNum = 0;
  };

  for (const line of lines) {
    const bracketMatch = line.match(/^(?:[-*•]\s*)?\[(\d+)\]\s+(.+)$/);
    const numberedMatch = !bracketMatch ? line.match(/^(\d+)[.)]\s+(.+)$/) : null;
    // Detect explicit question heading like "**1. ...**" or "Q1: ..." or "问题 1：..." (not an option)
    const isExplicitQuestionHeading =
      /^(?:#{1,4}\s+|(?:\*\*|__)?(?:Q\d+|问题\s*\d+|Question\s*\d+)[:：.\s])/i.test(line);
    const matched = isExplicitQuestionHeading ? null : bracketMatch ?? numberedMatch;

    if (matched) {
      const optNum = Number.parseInt(matched[1], 10);
      // If index resets (e.g. back to 1) after an option block already has >= 2 items, start a new question
      if (currentOptions.length >= 2 && Number.isFinite(optNum) && optNum <= lastOptionNum) {
        flushCurrent();
      }
      const { label, recommended } = stripRecommendedTag(matched[2]);
      if (label) {
        currentOptions.push({
          index: matched[1],
          label,
          recommended,
        });
        if (Number.isFinite(optNum)) {
          lastOptionNum = optNum;
        }
      }
      continue;
    }

    // Non-option text after we already collected >= 2 options signals a new question block
    if (currentOptions.length >= 2) {
      // Ignore trailing helper notes like "(可直接输入回复)"
      if (/^[（(].*[）)]$/.test(line)) {
        continue;
      }
      flushCurrent();
    }
    currentQuestionLines.push(line.replace(/^(?:#{1,4}\s+)/, ""));
  }

  flushCurrent();

  if (parsedQuestions.length === 0) return null;

  const first = parsedQuestions[0];
  return {
    turnId: turn.id,
    question: first.question,
    isMultiSelect: first.isMultiSelect,
    options: first.options,
    questions: parsedQuestions,
  };
}

/**
 * Extracts persisted `PlanEntryDto[]` from a completed/interrupted turn's `planJson`.
 */
export function extractTurnPlan(turn: TurnRecordDto | undefined): PlanEntryDto[] {
  if (!turn?.planJson) return [];
  const raw = parseJsonArray<Record<string, unknown>>(turn.planJson);
  const entries: PlanEntryDto[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const content = typeof item.content === "string" ? item.content.trim() : "";
    if (!content) continue;
    const status = typeof item.status === "string" && item.status.trim() ? item.status.trim() : "pending";
    const priority = typeof item.priority === "string" && item.priority.trim() ? item.priority.trim() : undefined;
    entries.push({ content, status, ...(priority ? { priority } : {}) });
  }
  return entries;
}

/**
 * Extracts a persisted `plan_proposed` payload from a turn's `toolsJson` (when emitted by Codex / Claude Plan mode).
 */
export function extractProposedPlan(turn: TurnRecordDto | undefined): string | null {
  if (!turn?.toolsJson) return null;
  const tools = parseJsonArray<ToolTraceItemDto>(turn.toolsJson);
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const t = tools[i];
    if (t?.kind === "plan_proposed" && typeof t.detail === "string" && t.detail.trim()) {
      return t.detail.trim();
    }
  }
  return null;
}
