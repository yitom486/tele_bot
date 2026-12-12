import { memo, useEffect, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Send,
  Terminal,
  UserCheck,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessionMutations } from "@/hooks/use-queries";
import { api } from "@/lib/api";
import { haptic, openExternalUrl } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { RuntimeAuthStatusDto, SessionRuntimeViewDto } from "@shared/contracts";

export function isAuthErrorMessage(error?: string | null): boolean {
  if (!error) return false;
  return /unauthorized|authentication required|not authenticated|please (?:log|sign) in|token.*expired|re-?authenticate|需要认证|尚未认证|登录过期|重新登录/i.test(
    error,
  );
}

export interface RemoteAuthCardProps {
  sessionId: string;
  view?: SessionRuntimeViewDto | null;
  /** Render even when no flow is active yet (e.g. opened from Controls panel). */
  forceVisible?: boolean;
  onClose?: () => void;
}

/**
 * Universal + specialized remote authentication card.
 * Supports:
 * - Native ACP non-terminal `authenticate(methodId)`
 * - Headless OAuth URL + authorization code paste (`agy login --no-browser`, `claude auth login`)
 * - Headless Device Code (`codex login --device-auth`, `cursor-agent login`)
 * - Interactive CLI fallback jumping straight to the remote PTY Terminal tab (`opencode auth login`, custom CLIs)
 */
export const RemoteAuthCard = memo(function RemoteAuthCard({
  sessionId,
  view,
  forceVisible = false,
  onClose,
}: RemoteAuthCardProps) {
  const flow = useWorkbenchStore((s) => s.authFlows[sessionId] ?? null);
  const upsertAuthFlow = useWorkbenchStore((s) => s.upsertAuthFlow);
  const clearAuthFlow = useWorkbenchStore((s) => s.clearAuthFlow);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const setTerminalDraft = useWorkbenchStore((s) => s.setTerminalDraft);

  const { startRemoteAuth, submitRemoteAuthCode, cancelRemoteAuth, logoutSession, reconnect } =
    useSessionMutations(sessionId);

  const [codeInput, setCodeInput] = useState("");
  const [copiedKey, setCopiedKey] = useState<"url" | "code" | "cmd" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<RuntimeAuthStatusDto | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);

  const needsAuthHint =
    view?.connectionStatus === "awaiting_auth" || isAuthErrorMessage(view?.lastError);

  const refreshAuthStatus = () => {
    setStatusLoading(true);
    void api
      .getAuthStatus(sessionId)
      .then((res) => setAuthStatus(res.status))
      .catch(() => undefined)
      .finally(() => setStatusLoading(false));
  };

  // Sync any in-flight backend flow & probe current signed-in account when card becomes visible
  useEffect(() => {
    if (!forceVisible && !needsAuthHint && !flow) return;
    let cancelled = false;
    void api
      .getAuthFlow(sessionId)
      .then((res) => {
        if (!cancelled && res.flow) {
          upsertAuthFlow(res.flow);
        }
      })
      .catch(() => undefined);
    setStatusLoading(true);
    void api
      .getAuthStatus(sessionId)
      .then((res) => {
        if (!cancelled) setAuthStatus(res.status);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, forceVisible, needsAuthHint, upsertAuthFlow]);

  useEffect(() => {
    if (flow?.status === "succeeded") {
      refreshAuthStatus();
    }
  }, [flow?.status, sessionId]);

  useEffect(() => {
    setCodeInput("");
    setLocalError(null);
  }, [sessionId, flow?.flowId]);

  if (!flow && !forceVisible && !needsAuthHint) {
    return null;
  }

  const copyText = (text: string, key: "url" | "code" | "cmd") => {
    void navigator.clipboard.writeText(text);
    haptic("success");
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
  };

  const handleStart = (opts?: { methodId?: string; logoutFirst?: boolean }) => {
    setLocalError(null);
    haptic("medium");
    startRemoteAuth.mutate(opts, {
      onError: (err) => setLocalError(err instanceof Error ? err.message : "启动远程登录失败"),
    });
  };

  const handleLogout = () => {
    setLocalError(null);
    haptic("medium");
    logoutSession.mutate(undefined, {
      onSuccess: () => {
        clearAuthFlow(sessionId);
        setAuthStatus({ loggedIn: false, checkedAt: Date.now() });
      },
      onError: (err) => setLocalError(err instanceof Error ? err.message : "注销账号失败"),
    });
  };

  const currentAccountLabel =
    authStatus?.accountLabel ??
    view?.quota?.account?.email ??
    view?.quota?.account?.name ??
    undefined;
  const isLoggedIn =
    authStatus !== null ? authStatus.loggedIn : Boolean(currentAccountLabel && !needsAuthHint);

  const handleSubmitCode = () => {
    const trimmed = codeInput.trim();
    if (!trimmed) return;
    setLocalError(null);
    haptic("medium");
    submitRemoteAuthCode.mutate(trimmed, {
      onSuccess: () => setCodeInput(""),
      onError: (err) => setLocalError(err instanceof Error ? err.message : "提交授权码失败"),
    });
  };

  const handleOpenInTerminal = (command: string) => {
    haptic("light");
    setTerminalDraft(sessionId, command);
    setActiveTab("terminal");
  };

  const isRunning =
    flow?.status === "starting" ||
    flow?.status === "awaiting_url_code" ||
    flow?.status === "awaiting_device_code" ||
    flow?.status === "awaiting_acp";
  const isSucceeded = flow?.status === "succeeded";
  const isFailed = flow?.status === "failed";
  const isInteractiveOnly =
    flow?.strategy === "cli_interactive" || flow?.strategy === "unsupported";
  const nonTerminalMethods = (view?.capabilities.authMethods ?? []).filter(
    (m) => m.id && m.type !== "terminal",
  );

  return (
    <div
      data-slot="tele-remote-auth-card"
      className={cn(
        "animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none shrink-0 rounded-lg border p-2.5 text-xs space-y-2",
        isSucceeded
          ? "border-emerald-500/40 bg-emerald-500/10"
          : isFailed
            ? "border-destructive/45 bg-destructive/10"
            : "border-primary/40 bg-primary/[0.07]",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          {isSucceeded ? (
            <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
          ) : isRunning && !isInteractiveOnly ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
          ) : (
            <KeyRound className="size-4 shrink-0 text-primary" />
          )}
          <span className="truncate">
            远端账号登录 · {flow?.runtimeName ?? view?.runtimeName ?? "Agent"}
          </span>
          {flow && (
            <Badge
              variant="outline"
              className={cn(
                "h-4 shrink-0 px-1.5 text-[10px]",
                isSucceeded
                  ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-300"
                  : isFailed
                    ? "border-destructive/40 text-destructive"
                    : "border-primary/40 text-primary",
              )}
            >
              {flow.status === "starting"
                ? "获取链接中"
                : flow.status === "awaiting_url_code"
                  ? "等待粘贴授权码"
                  : flow.status === "awaiting_device_code"
                    ? "等待设备码授权"
                    : flow.status === "awaiting_acp"
                      ? isInteractiveOnly
                        ? "终端向导"
                        : "ACP 认证中"
                      : flow.status === "succeeded"
                        ? "已登录"
                        : flow.status === "cancelled"
                          ? "已取消"
                          : "失败"}
            </Badge>
          )}
        </div>
        {(onClose || flow) && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => {
              if (isRunning && !isInteractiveOnly) {
                cancelRemoteAuth.mutate();
              } else {
                clearAuthFlow(sessionId);
              }
              onClose?.();
            }}
            title="关闭"
          >
            <X className="size-3.5" />
          </Button>
        )}
      </div>

      {/* Current signed-in account strip */}
      {(currentAccountLabel || authStatus !== null || statusLoading) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/75 px-2.5 py-1.5 text-[11px]">
          <span className="flex min-w-0 items-center gap-1.5 text-foreground/90">
            <UserCheck
              className={cn(
                "size-3.5 shrink-0",
                isLoggedIn ? "text-emerald-500" : "text-muted-foreground",
              )}
            />
            <span className="shrink-0 text-muted-foreground">当前账号：</span>
            <span className="min-w-0 truncate font-medium">
              {statusLoading && !currentAccountLabel
                ? "检测中…"
                : isLoggedIn
                  ? currentAccountLabel || "已登录"
                  : "未登录 / 已注销"}
            </span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-5 shrink-0 px-1.5 text-[10px] text-muted-foreground"
            disabled={statusLoading}
            onClick={refreshAuthStatus}
          >
            <RefreshCw className={cn("size-2.5", statusLoading && "animate-spin")} />
            刷新
          </Button>
        </div>
      )}

      {/* Initial idle/expired prompt */}
      {!flow && (
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {needsAuthHint
              ? "检测到当前远端会话登录已失效。你可以直接用当前手机或电脑浏览器替远端主机完成续登，无需访问远端桌面。"
              : isLoggedIn
                ? "点击「切换账号」将自动先注销远端旧账号，再生成新的登录链接，用另一个账号授权后自动重连并刷新额度。"
                : "在当前手机或电脑浏览器中完成授权，自动刷新远端主机上的 Agent 登录凭证并重连会话。"}
          </p>
          {localError && (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive break-words">
              {localError}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {isLoggedIn ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                  disabled={startRemoteAuth.isPending || logoutSession.isPending}
                  onClick={() => handleStart({ logoutFirst: true })}
                >
                  {startRemoteAuth.isPending ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <ArrowLeftRight className="size-3" />
                  )}
                  切换账号
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                  disabled={startRemoteAuth.isPending || logoutSession.isPending}
                  onClick={() => handleStart()}
                >
                  <KeyRound className="size-3" />
                  重新登录
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
                  disabled={startRemoteAuth.isPending || logoutSession.isPending}
                  onClick={handleLogout}
                >
                  {logoutSession.isPending ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <LogOut className="size-3" />
                  )}
                  注销
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                disabled={startRemoteAuth.isPending}
                onClick={() => handleStart()}
              >
                {startRemoteAuth.isPending ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <KeyRound className="size-3" />
                )}
                开始远程登录
              </Button>
            )}
            {nonTerminalMethods.map((m) => (
              <Button
                key={m.id}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs touch-manipulation"
                disabled={startRemoteAuth.isPending}
                onClick={() => handleStart({ methodId: m.id })}
              >
                {m.name || m.id}
              </Button>
            ))}
          </div>
        </div>
      )}

      {/* Active / Finished flow body */}
      {flow && (
        <div className="space-y-2">
          {flow.instruction && (
            <p className="text-[11px] leading-relaxed text-foreground/90">{flow.instruction}</p>
          )}

          {/* Sign-in URL box */}
          {flow.authUrl && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-primary/30 bg-background/85 px-2.5 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                {flow.authUrl}
              </span>
              <Button
                type="button"
                size="sm"
                className="h-7 shrink-0 gap-1 px-2.5 text-xs touch-manipulation"
                onClick={() => {
                  haptic("light");
                  openExternalUrl(flow.authUrl!);
                }}
              >
                <ExternalLink className="size-3" />
                打开登录链接
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 gap-1 px-2 text-xs touch-manipulation"
                onClick={() => copyText(flow.authUrl!, "url")}
              >
                {copiedKey === "url" ? <Check className="size-3" /> : <Copy className="size-3" />}
                复制
              </Button>
            </div>
          )}

          {/* Device Code box (Codex / Cursor) */}
          {flow.deviceCode && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-primary/35 bg-background/90 px-3 py-2">
              <div className="min-w-0">
                <div className="text-[10px] text-muted-foreground">一次性设备码</div>
                <div className="font-mono text-base font-semibold tracking-wider text-foreground select-all">
                  {flow.deviceCode}
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 gap-1 px-2.5 text-xs touch-manipulation"
                onClick={() => copyText(flow.deviceCode!, "code")}
              >
                {copiedKey === "code" ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copiedKey === "code" ? "已复制" : "复制设备码"}
              </Button>
            </div>
          )}

          {/* Code / Callback URL paste box (Antigravity --no-browser / Claude) */}
          {flow.needsCodeInput && flow.status === "awaiting_url_code" && (
            <div className="flex items-center gap-1.5">
              <Input
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSubmitCode();
                  }
                }}
                placeholder="粘贴浏览器获得的授权码或完整回调 URL…"
                className="h-8 flex-1 bg-background font-mono text-xs"
                disabled={submitRemoteAuthCode.isPending}
              />
              <Button
                type="button"
                size="sm"
                className="h-8 shrink-0 gap-1 px-3 text-xs touch-manipulation"
                disabled={!codeInput.trim() || submitRemoteAuthCode.isPending}
                onClick={handleSubmitCode}
              >
                {submitRemoteAuthCode.isPending ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Send className="size-3" />
                )}
                提交
              </Button>
            </div>
          )}

          {/* Interactive CLI / fallback command */}
          {flow.fallbackCommand && (isInteractiveOnly || isFailed) && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-background/80 px-2.5 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                $ {flow.fallbackCommand}
              </code>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 gap-1 px-2.5 text-xs touch-manipulation"
                onClick={() => handleOpenInTerminal(flow.fallbackCommand!)}
              >
                <Terminal className="size-3" />
                去终端登录
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 px-2 text-xs touch-manipulation"
                onClick={() => copyText(flow.fallbackCommand!, "cmd")}
              >
                {copiedKey === "cmd" ? <Check className="size-3" /> : <Copy className="size-3" />}
              </Button>
            </div>
          )}

          {/* Error message */}
          {(flow.error || localError) && (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive break-words">
              {flow.error || localError}
            </div>
          )}

          {/* Footer actions */}
          <div className="flex flex-wrap items-center gap-1.5">
            {isRunning && !isInteractiveOnly && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
                disabled={cancelRemoteAuth.isPending}
                onClick={() => {
                  haptic("light");
                  cancelRemoteAuth.mutate();
                }}
              >
                取消登录
              </Button>
            )}
            {(isFailed || flow.status === "cancelled") && (
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                disabled={startRemoteAuth.isPending}
                onClick={() => handleStart()}
              >
                <RefreshCw className="size-3" />
                重新发起
              </Button>
            )}
            {isSucceeded && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                disabled={reconnect.isPending}
                onClick={() => {
                  haptic("light");
                  reconnect.mutate();
                  clearAuthFlow(sessionId);
                  onClose?.();
                }}
              >
                <RefreshCw className={cn("size-3", reconnect.isPending && "animate-spin")} />
                完成并刷新状态
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
