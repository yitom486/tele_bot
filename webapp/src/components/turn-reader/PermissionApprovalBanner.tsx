import type { FC } from "react";
import { ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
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
  if (items.length === 0) return null;

  return (
    <div className="shrink-0 space-y-2">
      {items.map((perm) => {
        const isQuestion = perm.requestKind === "question";
        const warningText = perm.securityWarning
          ? [perm.securityWarning.title, perm.securityWarning.message].filter(Boolean).join("：")
          : "";
        return (
          <div
            key={perm.token}
            className="animate-in fade-in-0 slide-in-from-top-2 duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-amber-200">
                <ShieldAlert className="size-4 shrink-0 text-amber-400" />
                <span>
                  {isQuestion ? "Agent 交互确认：" : "工具权限审批："}
                  {perm.title}
                </span>
                <Badge variant="outline" className="text-[10px] border-amber-500/40 text-amber-300">
                  {isQuestion ? "需人工选择" : perm.kind}
                </Badge>
              </div>
              <span className="text-[10px] text-muted-foreground">
                也可在对应聊天通道内直接操作
              </span>
            </div>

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
              {perm.options.map((opt) => (
                <Button
                  key={opt.optionId}
                  size="sm"
                  variant="default"
                  className="h-7 px-2.5 text-xs"
                  disabled={isSubmitting}
                  onClick={() => {
                    haptic("medium");
                    onRespond(perm.token, { optionId: opt.optionId });
                  }}
                >
                  {opt.name}
                </Button>
              ))}
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10"
                disabled={isSubmitting}
                onClick={() => {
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
