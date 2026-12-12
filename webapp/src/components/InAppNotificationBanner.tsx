import { useEffect } from "react";
import { AlertCircle, CheckCircle2, HelpCircle, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useWorkbenchStore, type InAppNotificationItem } from "@/stores/workbench-store";

const AUTO_DISMISS_MS = 7_000;

function NotificationRow({
  item,
  onJump,
  onDismiss,
}: {
  item: InAppNotificationItem;
  onJump: (item: InAppNotificationItem) => void;
  onDismiss: (id: string) => void;
}) {
  // Auto-dismiss routine completed replies after 7s; keep permissions, questions, and errors pinned
  useEffect(() => {
    if (item.kind !== "done") return;
    const timer = window.setTimeout(() => onDismiss(item.id), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [item.id, item.kind, onDismiss]);

  const isAlert = item.kind === "permission" || item.kind === "error";
  const isQuestion = item.kind === "question";

  const Icon =
    item.kind === "permission"
      ? ShieldAlert
      : item.kind === "question"
        ? HelpCircle
        : item.kind === "error"
          ? AlertCircle
          : CheckCircle2;

  const badgeLabel =
    item.kind === "permission"
      ? "待审批"
      : item.kind === "question"
        ? "待选择"
        : item.kind === "error"
          ? "出错"
          : "新回复";

  return (
    <div
      data-slot="in-app-notification"
      className={cn(
        "animate-in fade-in-0 slide-in-from-top-2 duration-200 motion-reduce:animate-none flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs shadow-sm backdrop-blur-md",
        isAlert
          ? "border-amber-500/45 bg-amber-500/15 text-foreground"
          : isQuestion
            ? "border-primary/45 bg-primary/12 text-foreground"
            : "border-emerald-500/35 bg-card/95 text-foreground",
      )}
    >
      <button
        type="button"
        onClick={() => onJump(item)}
        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer touch-manipulation"
      >
        <Icon
          className={cn(
            "size-4 shrink-0",
            item.kind === "permission"
              ? "text-amber-500"
              : item.kind === "error"
                ? "text-destructive"
                : item.kind === "question"
                  ? "text-primary"
                  : "text-emerald-500",
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 font-semibold">{badgeLabel}</span>
            <span className="truncate font-medium text-foreground/90">{item.sessionTitle}</span>
          </div>
          {item.summary && (
            <p className="truncate text-[11px] text-muted-foreground">{item.summary}</p>
          )}
        </div>
        <span className="shrink-0 text-[11px] font-medium text-primary">查看</span>
      </button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label="关闭通知"
        onClick={() => onDismiss(item.id)}
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}

export function InAppNotificationBanner() {
  const items = useWorkbenchStore((s) => s.inAppNotifications);
  const dismiss = useWorkbenchStore((s) => s.dismissInAppNotification);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);

  if (items.length === 0) return null;

  const visible = items.slice(0, 2);

  return (
    <div
      role="status"
      aria-live="polite"
      className="shrink-0 px-2.5 sm:px-4 pt-1.5 space-y-1.5 max-w-6xl w-full mx-auto"
    >
      {visible.map((item) => (
        <NotificationRow
          key={item.id}
          item={item}
          onJump={(target) => {
            haptic("light");
            selectSession(target.sessionId);
            setActiveTab("reader");
            dismiss(target.id);
          }}
          onDismiss={dismiss}
        />
      ))}
    </div>
  );
}
