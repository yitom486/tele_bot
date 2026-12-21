import { memo, useEffect, useState } from "react";
import { Info } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { TurnNoticeDto } from "@shared/contracts";
export const LiveNoticeBanner = memo(function LiveNoticeBanner({ notice }: { notice: TurnNoticeDto }) {
  const [now, setNow] = useState(() => Date.now());
  const hasFutureReset = typeof notice.resetsAt === "number" && notice.resetsAt > now;

  useEffect(() => {
    if (!notice.resetsAt || notice.resetsAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (notice.resetsAt && current >= notice.resetsAt) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [notice.resetsAt]);

  const remainingSec =
    hasFutureReset && notice.resetsAt ? Math.max(0, Math.ceil((notice.resetsAt - now) / 1000)) : null;
  const isWarning = /rate|limit|warn|retry|exhaust|quota|error/i.test(`${notice.level ?? ""} ${notice.text}`);

  return (
    <div
      data-slot="tele-live-notice-banner"
      className={cn(
        "animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none shrink-0 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px]",
        isWarning
          ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"
          : "border-sky-500/35 bg-sky-500/10 text-sky-800 dark:text-sky-200",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Info className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{notice.text}</span>
      </span>
      {remainingSec !== null && remainingSec > 0 && (
        <Badge
          variant="outline"
          className="h-4 shrink-0 border-current/35 px-1.5 font-mono text-[10px] tabular-nums"
        >
          {remainingSec >= 60
            ? `${Math.floor(remainingSec / 60)}m ${remainingSec % 60}s`
            : `${remainingSec}s`}
        </Badge>
      )}
    </div>
  );
});
