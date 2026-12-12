import { memo, useMemo, useState } from "react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleIcon,
  ListChecksIcon,
  Loader2Icon,
} from "lucide-react";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { cn } from "@/lib/utils";
import type { PlanEntryDto } from "@shared/contracts";

function isDoneStatus(status: string): boolean {
  const s = status.toLowerCase();
  return s === "completed" || s === "done";
}

function isActiveStatus(status: string): boolean {
  const s = status.toLowerCase();
  return s === "in_progress" || s === "running" || s === "active";
}

export const LivePlanCard = memo(function LivePlanCard({
  plan,
  isHistorical = false,
}: {
  plan?: PlanEntryDto[];
  isHistorical?: boolean;
}) {
  const [open, setOpen] = useState(false);

  const summary = useMemo(() => {
    if (!plan || plan.length === 0) return null;
    const done = plan.filter((p) => isDoneStatus(p.status)).length;
    const active = plan.find((p) => isActiveStatus(p.status));
    const pct = Math.round((done / plan.length) * 100);
    return { done, total: plan.length, active, pct };
  }, [plan]);

  if (!plan || !summary) return null;

  return (
    <CollapsibleRoot
      data-slot="tele-live-plan-card"
      open={open}
      onOpenChange={setOpen}
      className={cn(
        "shrink-0 rounded-lg border text-xs",
        isHistorical
          ? "border-border/60 bg-card/45"
          : "border-border/80 bg-card/70",
      )}
    >
      <CollapsibleTrigger className="group/trigger flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-muted/30 touch-manipulation">
        <ListChecksIcon
          className={cn(
            "size-3.5 shrink-0",
            isHistorical && summary.done === summary.total
              ? "text-emerald-500"
              : "text-primary",
          )}
        />
        <span className="shrink-0 font-medium text-foreground/90 tabular-nums">
          {isHistorical ? "计划进度" : "任务计划"} {summary.done}/{summary.total}
        </span>
        {summary.active && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            · {summary.active.content}
          </span>
        )}
        {!summary.active && <span className="flex-1" />}
        <div className="hidden sm:block h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-300"
            style={{ width: `${summary.pct}%` }}
          />
        </div>
        <ChevronDownIcon className="size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-150 group-data-open/trigger:rotate-0 group-data-panel-open/trigger:rotate-0" />
      </CollapsibleTrigger>

      <CollapsibleContent className="overflow-hidden border-t border-border/60">
        <ul className="max-h-44 space-y-1 overflow-y-auto px-2.5 py-2">
          {plan.map((item, idx) => {
            const done = isDoneStatus(item.status);
            const active = isActiveStatus(item.status);
            return (
              <li
                key={`${idx}:${item.content.slice(0, 24)}`}
                className="flex items-start gap-2 text-[11px] leading-snug"
              >
                {done ? (
                  <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                ) : active ? (
                  <Loader2Icon className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
                ) : (
                  <CircleIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 break-words",
                    done && "line-through text-muted-foreground",
                    active && "font-medium text-foreground",
                    !done && !active && "text-muted-foreground",
                  )}
                >
                  {item.content}
                </span>
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </CollapsibleRoot>
  );
});
