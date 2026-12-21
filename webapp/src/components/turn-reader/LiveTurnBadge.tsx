import { memo, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatToolActivity, summarizeTools } from "@shared/tool-activity";
import type { ToolTraceItemDto, TurnPhaseDto } from "@shared/contracts";
export const LiveTurnBadge = memo(function LiveTurnBadge({
  phase,
  tools,
  elapsedSec,
}: {
  phase: TurnPhaseDto;
  tools?: ToolTraceItemDto[];
  elapsedSec: number;
}) {
  const [localElapsedSec, setLocalElapsedSec] = useState(elapsedSec);
  useEffect(() => {
    const receivedAt = performance.now();
    const timer = window.setInterval(() => {
      const estimate = elapsedSec + Math.floor((performance.now() - receivedAt) / 1000);
      setLocalElapsedSec((previous) => Math.max(previous, estimate));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [elapsedSec]);

  const stats = summarizeTools(tools ?? []);
  const label = stats.running ? `${stats.running} 项执行中` : stats.pending ? `${stats.pending} 项待执行`
    : phase === "answering" ? "生成中" : phase === "thinking" ? "思考中" : "处理中";

  return (
    <Badge
      variant="outline"
      data-slot="tele-tool-activity"
      title={formatToolActivity(stats) || label}
      className="gap-1 shrink-0 border-primary/40 bg-primary/15 text-primary tabular-nums"
    >
      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
      {label}
      {stats.peak > 0 && <span className="hidden sm:inline">· 峰值 {stats.peak}</span>}
      {" · "}
      {Math.max(elapsedSec, localElapsedSec)}s
    </Badge>
  );
});
