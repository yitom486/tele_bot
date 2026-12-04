import { useEffect, useState, type FC } from "react";
import { AlertTriangle, RotateCcw, Server, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";
import type { PendingPermissionDto } from "@shared/contracts";

export interface PermissionApprovalBannerProps {
  items: PendingPermissionDto[];
  isSubmitting: boolean;
  onRespond: (token: string, choice: { optionId?: string; cancel?: boolean }) => void;
}

export const PermissionApprovalBanner: FC<PermissionApprovalBannerProps> = ({
  items,
  isSubmitting,
  onRespond,
}) => {
  // Two-step confirmation guard (`token:optionId`) for high-risk ops mutations on mobile
  const [armedKey, setArmedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!armedKey) return;
    const timer = window.setTimeout(() => setArmedKey(null), 5000);
    return () => window.clearTimeout(timer);
  }, [armedKey]);

  if (items.length === 0) return null;

  return (
    <div className="shrink-0 space-y-2">
      {items.map((perm) => {
        const isQuestion = perm.requestKind === "question";
        const risk = perm.opsRisk;
        const isHighRisk = risk?.level === "high";
        const requiresDoubleTap = Boolean(risk?.requiresConfirmTap && !isQuestion);
        const warningText = perm.securityWarning
          ? [perm.securityWarning.title, perm.securityWarning.message].filter(Boolean).join("：")
          : "";

        return (
          <div
            key={perm.token}
            data-slot="permission-approval-card"
            className={cn(
              "animate-in fade-in-0 slide-in-from-top-2 duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none rounded-lg border p-2.5 text-xs space-y-2",
              isHighRisk
                ? "border-destructive/50 bg-destructive/10"
                : "border-amber-500/40 bg-amber-500/10",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={cn(
                  "flex min-w-0 items-center gap-1.5 font-medium",
                  isHighRisk
                    ? "text-destructive"
                    : "text-amber-700 dark:text-amber-200",
                )}
              >
                {isHighRisk ? (
                  <AlertTriangle className="size-4 shrink-0 text-destructive" />
                ) : (
                  <ShieldAlert className="size-4 shrink-0 text-amber-500 dark:text-amber-400" />
                )}
                <span className="truncate">
                  {isQuestion
                    ? "Agent 交互确认："
                    : isHighRisk
                      ? "高危运维审批："
                      : "工具权限审批："}
                  {perm.title}
                </span>
                <Badge
                  variant="outline"
                  className={cn(
                    "shrink-0 text-[10px]",
                    isHighRisk
                      ? "border-destructive/50 bg-destructive/15 text-destructive"
                      : "border-amber-500/40 text-amber-700 dark:text-amber-300",
                  )}
                >
                  {isQuestion ? "需人工选择" : isHighRisk ? "高危 · 需二次确认" : perm.kind}
                </Badge>
              </div>
              <span className="text-[10px] text-muted-foreground">
                也可在对应聊天通道内直接操作
              </span>
            </div>

            {risk && (
              <div
                data-slot="permission-ops-risk"
                className="grid gap-1.5 rounded-md border border-border/70 bg-background/75 p-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant={isHighRisk ? "destructive" : "secondary"}
                    className="h-5 px-1.5 text-[10px]"
                  >
                    {risk.actionLabel}
                  </Badge>
                  {risk.targetHost && (
                    <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                      <Server className="size-3 shrink-0 text-primary" />
                      {risk.targetHost}
                    </span>
                  )}
                </div>
                {risk.impactScope && (
                  <div className="text-foreground/85">
                    <span className="font-medium text-muted-foreground">影响范围：</span>
                    {risk.impactScope}
                  </div>
                )}
                {risk.rollbackHint && (
                  <div className="flex items-start gap-1 text-muted-foreground">
                    <RotateCcw className="mt-0.5 size-3 shrink-0" />
                    <span>
                      <span className="font-medium text-foreground/80">回滚参考：</span>
                      {risk.rollbackHint}
                    </span>
                  </div>
                )}
              </div>
            )}

            {warningText && (
              <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
                ⚠️ {warningText}
              </div>
            )}

            {perm.preview && (
              <pre className="max-h-24 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                {perm.preview}
              </pre>
            )}

            {perm.options.some((o) => Boolean(o.description)) && (
              <div className="space-y-1 rounded bg-background/60 p-2 text-[11px] text-muted-foreground">
                {perm.options
                  .filter((o) => Boolean(o.description))
                  .map((o) => (
                    <div key={o.optionId}>
                      <span className="font-medium text-foreground">{o.name}</span>：{o.description}
                    </div>
                  ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {perm.options.map((opt) => {
                const key = `${perm.token}:${opt.optionId}`;
                const isArmed = requiresDoubleTap && armedKey === key;
                return (
                  <Button
                    key={opt.optionId}
                    size="sm"
                    variant={isArmed ? "destructive" : "default"}
                    className="h-7 px-2.5 text-xs touch-manipulation"
                    disabled={isSubmitting}
                    onClick={() => {
                      if (requiresDoubleTap && !isArmed) {
                        haptic("light");
                        setArmedKey(key);
                        return;
                      }
                      setArmedKey(null);
                      haptic("medium");
                      onRespond(perm.token, { optionId: opt.optionId });
                    }}
                  >
                    {isArmed ? `再次点击确认：${opt.name}` : opt.name}
                  </Button>
                );
              })}
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
                disabled={isSubmitting}
                onClick={() => {
                  setArmedKey(null);
                  haptic("medium");
                  onRespond(perm.token, { cancel: true });
                }}
              >
                拒绝 / 取消
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
};
