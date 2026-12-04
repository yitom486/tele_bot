import { memo, useContext, useEffect, useState } from "react";
import { CheckIcon, HelpCircleIcon, SendIcon } from "lucide-react";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";

/**
 * Interactive single-select / multi-select card rendered right above the composer when
 * the latest assistant turn paused with a pending `ask_question` tool call.
 */
export const PendingQuestionCard = memo(function PendingQuestionCard() {
  const { pendingQuestion, isTurnRunning, onSubmitPendingQuestion } =
    useContext(QuickComposerContext);
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setSelected([]);
    setSubmitting(false);
  }, [pendingQuestion?.turnId]);

  if (!pendingQuestion || isTurnRunning) return null;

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

  const handleOptionClick = (index: string) => {
    if (submitting) return;
    if (!pendingQuestion.isMultiSelect) {
      void submitAnswer(index);
      return;
    }
    haptic("light");
    setSelected((prev) =>
      prev.includes(index) ? prev.filter((item) => item !== index) : [...prev, index],
    );
  };

  const handleConfirmMulti = () => {
    if (selected.length === 0) return;
    const ordered = pendingQuestion.options
      .map((o) => o.index)
      .filter((idx) => selected.includes(idx));
    void submitAnswer(ordered.join(", "));
  };

  return (
    <div
      data-slot="tele-pending-question-card"
      className="animate-in fade-in-0 slide-in-from-bottom-2 duration-200 motion-reduce:animate-none mb-2 rounded-xl border border-primary/35 bg-primary/[0.06] p-2.5 text-xs shadow-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <HelpCircleIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">等待你的选择</span>
          <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] border-primary/35 text-primary">
            {pendingQuestion.isMultiSelect ? "可多选" : "点选即发送"}
          </Badge>
        </div>
        <span className="shrink-0 text-[10px] text-muted-foreground">
          也可直接在下方打字回复
        </span>
      </div>

      <div className="max-h-44 space-y-1.5 overflow-y-auto overscroll-contain pr-0.5">
        {pendingQuestion.options.map((opt) => {
          const isChecked = selected.includes(opt.index);
          return (
            <button
              key={opt.index}
              type="button"
              disabled={submitting}
              onClick={() => handleOptionClick(opt.index)}
              className={cn(
                "flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors active:scale-[0.99] touch-manipulation",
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
      </div>

      {pendingQuestion.isMultiSelect && (
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            {selected.length > 0 ? `已选 ${selected.length} 项` : "点击上方选项进行多选"}
          </span>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1 px-3 text-xs touch-manipulation"
            disabled={selected.length === 0 || submitting}
            onClick={handleConfirmMulti}
          >
            <SendIcon className="size-3" />
            发送所选
          </Button>
        </div>
      )}
    </div>
  );
});
