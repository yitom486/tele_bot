import { memo, useState } from "react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ClipboardListIcon,
  PenLineIcon,
  XIcon,
} from "lucide-react";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";

export interface ProposedPlanBannerProps {
  planText?: string | null;
  isTurnRunning: boolean;
  onApprove: () => void;
  onRequestRevision: () => void;
  onDismiss: () => void;
}

/**
 * Dedicated review banner for ACP `plan_proposed` events (Codex / Claude Plan Mode).
 * Keeps proposed plans visible and actionable instead of burying them inside folded reasoning text.
 */
export const ProposedPlanBanner = memo(function ProposedPlanBanner({
  planText,
  isTurnRunning,
  onApprove,
  onRequestRevision,
  onDismiss,
}: ProposedPlanBannerProps) {
  const [open, setOpen] = useState(true);

  if (!planText?.trim()) return null;

  return (
    <CollapsibleRoot
      data-slot="tele-proposed-plan-banner"
      open={open}
      onOpenChange={setOpen}
      className="animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none shrink-0 rounded-lg border border-primary/35 bg-primary/[0.06] text-xs"
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <CollapsibleTrigger className="group/trigger flex min-w-0 flex-1 items-center gap-2 text-left touch-manipulation">
          <ClipboardListIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">Agent 提议执行计划</span>
          <Badge
            variant="outline"
            className="h-4 shrink-0 border-primary/35 px-1.5 text-[10px] text-primary"
          >
            待审阅
          </Badge>
          <span className="flex-1" />
          <ChevronDownIcon className="size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-150 group-data-open/trigger:rotate-0 group-data-panel-open/trigger:rotate-0" />
        </CollapsibleTrigger>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-5 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={onDismiss}
          title="隐藏计划审阅条"
        >
          <XIcon className="size-3" />
        </Button>
      </div>

      <CollapsibleContent className="overflow-hidden border-t border-primary/20">
        <div className="max-h-48 overflow-y-auto px-2.5 py-2 text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
          {planText}
        </div>
        {!isTurnRunning && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-primary/15 px-2.5 py-2">
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
              onClick={() => {
                haptic("medium");
                onApprove();
              }}
            >
              <CheckCircle2Icon className="size-3.5" />
              批准并执行
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
              onClick={() => {
                haptic("light");
                onRequestRevision();
              }}
            >
              <PenLineIcon className="size-3.5" />
              提修改意见
            </Button>
          </div>
        )}
      </CollapsibleContent>
    </CollapsibleRoot>
  );
});
