import { memo, useContext, useEffect, useState } from "react";
import { CheckIcon, HelpCircleIcon, PenLineIcon, SendIcon } from "lucide-react";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";

/**
 * Interactive single-select / multi-select / multi-question card rendered right above the
 * composer when the latest assistant turn paused with a pending `ask_question` tool call.
 */
export const PendingQuestionCard = memo(function PendingQuestionCard() {
  const { pendingQuestion, isTurnRunning, onSubmitPendingQuestion } =
    useContext(QuickComposerContext);
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customOpenByQ, setCustomOpenByQ] = useState<Record<string, boolean>>({});
  const [customTextByQ, setCustomTextByQ] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setSelectedByQ({});
    setCustomOpenByQ({});
    setCustomTextByQ({});
    setSubmitting(false);
  }, [pendingQuestion?.turnId]);

  if (!pendingQuestion || isTurnRunning) return null;

  const questions = pendingQuestion.questions;
  const isMultiQuestion = questions.length > 1;
  const firstQ = questions[0];

  const submitAnswer = async (text: string) => {
    if (submitting || !text.trim()) return;
    setSubmitting(true);
    haptic("medium");
    try {
      await onSubmitPendingQuestion(text);
    } finally {
      setSubmitting(false);
    }
  };

  const handleOptionClick = (qId: string, optIndex: string, isMultiSelect: boolean) => {
    if (submitting) return;
    // Fast single-tap send when there is only 1 single-select question and custom input isn't open
    if (!isMultiQuestion && !isMultiSelect && !customOpenByQ[qId]) {
      void submitAnswer(optIndex);
      return;
    }
    haptic("light");
    setSelectedByQ((prev) => {
      const current = prev[qId] ?? [];
      if (!isMultiSelect) {
        return { ...prev, [qId]: [optIndex] };
      }
      const next = current.includes(optIndex)
        ? current.filter((item) => item !== optIndex)
        : [...current, optIndex];
      return { ...prev, [qId]: next };
    });
  };

  const getQuestionAnswerSummary = (qId: string): string | null => {
    const q = questions.find((item) => item.id === qId);
    if (!q) return null;
    const selected = selectedByQ[qId] ?? [];
    const ordered = q.options
      .map((o) => o.index)
      .filter((idx) => selected.includes(idx));
    const custom = (customTextByQ[qId] ?? "").trim();
    const parts = [...ordered, ...(custom ? [custom] : [])];
    return parts.length > 0 ? parts.join(", ") : null;
  };

  const answeredCount = questions.filter((q) => Boolean(getQuestionAnswerSummary(q.id))).length;
  const showSubmitBar =
    isMultiQuestion || firstQ.isMultiSelect || Boolean(customOpenByQ[firstQ.id]);

  const handleConfirmSubmit = () => {
    if (answeredCount === 0) return;
    if (!isMultiQuestion) {
      const answer = getQuestionAnswerSummary(firstQ.id);
      if (answer) void submitAnswer(answer);
      return;
    }
    const lines: string[] = [];
    questions.forEach((q, idx) => {
      const ans = getQuestionAnswerSummary(q.id);
      if (ans) {
        lines.push(`${idx + 1}. ${ans}`);
      }
    });
    if (lines.length > 0) {
      void submitAnswer(lines.join("\n"));
    }
  };

  return (
    <div
      data-slot="tele-pending-question-card"
      className="animate-in fade-in-0 slide-in-from-bottom-2 duration-200 motion-reduce:animate-none mb-2 rounded-xl border border-primary/35 bg-primary/[0.06] p-2.5 text-xs shadow-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <HelpCircleIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">
            {isMultiQuestion ? `等待回答 ${questions.length} 个问题` : "等待你的选择"}
          </span>
          <Badge
            variant="outline"
            className="h-4 shrink-0 px-1.5 text-[10px] border-primary/35 text-primary"
          >
            {isMultiQuestion
              ? `已答 ${answeredCount}/${questions.length}`
              : firstQ.isMultiSelect
                ? "可多选"
                : "点选即发送"}
          </Badge>
        </div>
        <span className="hidden sm:inline shrink-0 text-[10px] text-muted-foreground">
          也可直接在下方打字回复
        </span>
      </div>

      <div className="max-h-56 space-y-2.5 overflow-y-auto overscroll-contain pr-0.5">
        {questions.map((q, qIdx) => {
          const selected = selectedByQ[q.id] ?? [];
          const customOpen = Boolean(customOpenByQ[q.id]);
          const customText = customTextByQ[q.id] ?? "";
          return (
            <div
              key={q.id}
              className={cn(
                "space-y-1.5",
                isMultiQuestion && qIdx > 0 && "border-t border-border/50 pt-2",
              )}
            >
              {isMultiQuestion && (
                <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-foreground/90">
                  <span className="min-w-0 flex-1 break-words">
                    <span className="me-1 text-primary tabular-nums">{qIdx + 1}.</span>
                    {q.question}
                  </span>
                  {q.isMultiSelect && (
                    <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px]">
                      多选
                    </Badge>
                  )}
                </div>
              )}

              <div className="space-y-1">
                {q.options.map((opt) => {
                  const isChecked = selected.includes(opt.index);
                  return (
                    <button
                      key={`${q.id}:${opt.index}`}
                      type="button"
                      disabled={submitting}
                      onClick={() => handleOptionClick(q.id, opt.index, q.isMultiSelect)}
                      className={cn(
                        "flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors active:scale-[0.99] touch-manipulation",
                        isChecked
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border/80 bg-background/85 text-foreground/90 hover:border-primary/45 hover:bg-background",
                        submitting && "opacity-60",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-4.5 shrink-0 items-center justify-center rounded text-[10px] font-semibold tabular-nums",
                          isChecked
                            ? "bg-primary text-primary-foreground"
                            : "border border-border bg-muted/60 text-muted-foreground",
                        )}
                      >
                        {isChecked ? <CheckIcon className="size-3" /> : opt.index}
                      </span>
                      <span className="min-w-0 flex-1 leading-snug break-words">
                        {opt.label}
                        {opt.recommended && (
                          <Badge
                            variant="secondary"
                            className="ms-1.5 inline-flex h-4 align-middle px-1.5 text-[10px] text-primary"
                          >
                            推荐
                          </Badge>
                        )}
                      </span>
                    </button>
                  );
                })}

                {!customOpen ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      haptic("light");
                      setCustomOpenByQ((prev) => ({ ...prev, [q.id]: true }));
                    }}
                    className="flex w-full items-center gap-1.5 rounded-lg border border-dashed border-border/80 bg-background/50 px-2.5 py-1.5 text-[11px] text-muted-foreground hover:border-primary/45 hover:text-foreground touch-manipulation"
                  >
                    <PenLineIcon className="size-3 shrink-0" />
                    <span>其他 / 自定义回答…</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <Input
                      value={customText}
                      onChange={(e) =>
                        setCustomTextByQ((prev) => ({ ...prev, [q.id]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !isMultiQuestion) {
                          e.preventDefault();
                          handleConfirmSubmit();
                        }
                      }}
                      placeholder="输入自定义回答…"
                      className="h-7 flex-1 bg-background text-xs"
                      disabled={submitting}
                    />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {showSubmitBar && (
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/40 pt-2">
          <span className="text-[11px] text-muted-foreground">
            {isMultiQuestion
              ? `已回答 ${answeredCount} / ${questions.length} 题`
              : answeredCount > 0
                ? "确认无误后点击发送"
                : "请选择选项或输入自定义内容"}
          </span>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1 px-3 text-xs touch-manipulation"
            disabled={answeredCount === 0 || submitting}
            onClick={handleConfirmSubmit}
          >
            <SendIcon className="size-3" />
            {isMultiQuestion ? `提交回答 (${answeredCount}/${questions.length})` : "发送所选"}
          </Button>
        </div>
      )}
    </div>
  );
});
