import { useContext, type FC } from "react";
import { Clock, Paperclip, Trash2, X, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";

export const QueueStrip: FC = () => {
  const {
    queuedItems,
    busyFeedback,
    promotingId,
    isSubmittingBusy,
    isTurnRunning,
    isMutatingQueue,
    onSteerQueued,
    onCancelQueued,
    onClearQueue,
  } = useContext(QuickComposerContext);

  const promoted = queuedItems.find((item) => item.id === promotingId);
  const items = promoted ? [promoted, ...queuedItems.filter((item) => item !== promoted)] : queuedItems;
  const feedback = busyFeedback && (
    <div role="status" className="flex min-w-0 items-center gap-2 px-1 text-xs">
      <Badge variant="secondary" className="shrink-0">{busyFeedback.label}</Badge>
      <span className="truncate text-muted-foreground">{busyFeedback.text}</span>
    </div>
  );
  if (items.length === 0) return feedback;

  return (
    <div className="animate-in fade-in-0 slide-in-from-bottom-2 duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none rounded-xl border border-border/80 bg-card/85 px-2.5 py-2 text-xs shadow-xs space-y-1.5">
      {feedback}
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground/90">
          <Clock className="size-3.5 text-primary" />
          <span>持久化排队队列（{queuedItems.length}）</span>
          {!isTurnRunning && (
            <Badge
              variant="outline"
              className="h-4 px-1.5 text-[10px] border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300"
            >
              {items[0]?.status === "retry_wait" ? "等待重试" : items[0]?.status === "auth" ? "等待登录" : "已暂停"}
            </Badge>
          )}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden md:inline text-[10px]">
            {isTurnRunning
              ? "本轮结束后自动按序执行，支持插队或取消"
              : "可点击「立即执行」重试或继续"}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={isMutatingQueue || isSubmittingBusy}
            title="清空全部排队指令"
            className="h-5 px-1.5 gap-1 text-[10px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            onClick={() => {
              haptic("medium");
              onClearQueue();
            }}
          >
            <Trash2 className="size-3" />
            <span>清空队列</span>
          </Button>
        </div>
      </div>

      <div className="space-y-1 max-h-32 overflow-y-auto">
        {items.map((item, idx) => (
          <div
            key={item.id}
            className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2 py-1"
          >
            <Badge
              variant="outline"
              className={
                item === promoted || item.mode === "steer"
                  ? "h-5 shrink-0 px-1.5 text-[10px] border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-300"
                  : "h-5 shrink-0 px-1.5 text-[10px] border-border text-muted-foreground"
              }
            >
              {item === promoted ? "正在插队" : item.mode === "steer" ? "⚡ 插队" : `#${idx + 1}`}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-foreground/90">
              {item.displayPrompt || item.promptText}
            </span>
            {item.attachmentCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground">
                <Paperclip className="size-3" />
                {item.attachmentCount}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isMutatingQueue || isSubmittingBusy}
              title={
                isTurnRunning
                  ? "立即中断当前回复并插队执行本条"
                  : "立即执行本条持久化排队指令"
              }
              className="h-6 shrink-0 px-1.5 text-[11px] text-amber-600 dark:text-amber-400 hover:bg-amber-500/15 hover:text-amber-700 dark:hover:text-amber-300"
              onClick={() => {
                haptic("medium");
                onSteerQueued(item.id);
              }}
            >
              <Zap className="size-3" />
              <span className={isTurnRunning ? "hidden sm:inline" : ""}>
                {isTurnRunning ? "插队" : "立即执行"}
              </span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isMutatingQueue || isSubmittingBusy}
              aria-label="取消本条排队指令"
              title="取消本条排队指令"
              className="h-6 shrink-0 px-1.5 gap-0.5 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                haptic("light");
                onCancelQueued(item.id);
              }}
            >
              <X className="size-3" />
              <span className="hidden sm:inline">取消</span>
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
};
