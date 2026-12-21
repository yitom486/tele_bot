import { memo, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { TurnPhaseDto } from "@shared/contracts";
export const LiveTurnBadge = memo(function LiveTurnBadge({
  phase,
  toolCount,
  elapsedSec,
}: {
  phase: TurnPhaseDto;
  toolCount: number;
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

  return (
    <Badge variant="outline" className="gap-1 shrink-0 border-primary/40 bg-primary/15 text-primary">
      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
      {phase === "tooling" ? `工具 ${toolCount} 项` : phase === "thinking" ? "思考中" : "生成中"}
      {" · "}
      {Math.max(elapsedSec, localElapsedSec)}s
    </Badge>
  );
});
