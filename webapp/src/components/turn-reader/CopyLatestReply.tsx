import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { formatFileCitations } from "@shared/file-citations";
import { Button } from "@/components/ui/button";
import { copyTextToClipboard } from "@/lib/markdown-to-plain";
import { haptic } from "@/lib/platform";

export function CopyLatestReply({ markdown }: { markdown: string }) {
  const [status, setStatus] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(null), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  return (
    <Button size="sm" variant="ghost" className="h-6 shrink-0 px-2 text-[11px] sm:h-7 sm:text-xs"
      onClick={async () => {
        const ok = await copyTextToClipboard(formatFileCitations(markdown));
        haptic(ok ? "success" : "error");
        setStatus(ok ? "copied" : "failed");
      }}>
      {status === "copied" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {status === "failed" ? "复制失败，重试" : "复制最新回复"}
    </Button>
  );
}
