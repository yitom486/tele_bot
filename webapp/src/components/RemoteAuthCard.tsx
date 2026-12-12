import { memo, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isAuthRequiredMessage } from "@shared/acp-format";
import {
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ClipboardPaste,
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
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessionMutations } from "@/hooks/use-queries";
import { copyTextToClipboard, readTextFromClipboard } from "@/lib/markdown-to-plain";
import { api } from "@/lib/api";
import { haptic, openExternalUrl } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { RuntimeAuthStatusDto, SessionRuntimeViewDto } from "@shared/contracts";

export const isAuthErrorMessage = isAuthRequiredMessage;

export interface RemoteAuthCardProps {
  sessionId: string;
  view?: SessionRuntimeViewDto | null;
  /** Render even when no flow is active yet (e.g. opened from Controls panel). */
  forceVisible?: boolean;
  dialogOpen?: boolean;
  onOpen?: () => void;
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
  dialogOpen,
  onOpen,
  onClose,
}: RemoteAuthCardProps) {
  const flow = useWorkbenchStore((s) => s.authFlows[sessionId] ?? null);
  const upsertAuthFlow = useWorkbenchStore((s) => s.upsertAuthFlow);
  const clearAuthFlow = useWorkbenchStore((s) => s.clearAuthFlow);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const setTerminalDraft = useWorkbenchStore((s) => s.setTerminalDraft);

  const qc = useQueryClient();
  const { startRemoteAuth, submitRemoteAuthCode, cancelRemoteAuth, logoutSession, reconnect, refreshQuota } =
    useSessionMutations(sessionId);

  const linkInput = useRef<HTMLInputElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const [codeInput, setCodeInput] = useState("");
  const [copiedKey, setCopiedKey] = useState<"url" | "code" | "cmd" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<RuntimeAuthStatusDto | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [clipboardBusy, setClipboardBusy] = useState(false);

  const needsAuthHint =
    view?.connectionStatus === "awaiting_auth" || isAuthErrorMessage(view?.lastError);

  const refreshAuthStatus = async (opts?: { reconnectIfIdle?: boolean }) => {
    setStatusLoading(true);
    setLocalError(null);
    try {
      if (opts?.reconnectIfIdle && !view?.isTurnRunning) {
        await reconnect.mutateAsync().catch(() => undefined);
      }
      const res = await api.getAuthStatus(sessionId);
      setAuthStatus(res.status);
      if (res.status?.synced) {
        void qc.invalidateQueries({ queryKey: ["session-state", sessionId] });
        void qc.invalidateQueries({ queryKey: ["sessions"] });
      }
      // Quota probing can take ~10s on Antigravity; let it update the session
      // view in the background instead of blocking the status badge.
      void refreshQuota.mutateAsync().catch(() => undefined);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : "检测远端登录状态失败，请点击刷新重试。",
      );
    } finally {
      setStatusLoading(false);
    }
  };

  const quotaProbeKeyRef = useRef<string | null>(null);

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
    return () => { cancelled = true; };
  }, [sessionId, forceVisible, needsAuthHint, upsertAuthFlow]);

  useEffect(() => {
    if (!forceVisible && !needsAuthHint && !flow) return;
    let cancelled = false;
    setAuthStatus(null);
    setStatusLoading(true);
    setLocalError(null);
    void api
      .getAuthStatus(sessionId)
      .then((res) => {
        if (!cancelled) {
          setAuthStatus(res.status);
          if (res.status?.synced) {
            void qc.invalidateQueries({ queryKey: ["session-state", sessionId] });
            void qc.invalidateQueries({ queryKey: ["sessions"] });
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalError(
            err instanceof Error ? err.message : "检测远端登录状态失败，请点击刷新重试。",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, forceVisible, needsAuthHint, flow?.status]);

  // Pull quota/account data from the live ACP session once per card open when
  // it is connected but has no quota snapshot yet. Antigravity's CLI probe can
  // take ~10s, so this runs in the background and updates via the session query.
  useEffect(() => {
    if (!forceVisible && !needsAuthHint && !flow) return;
    if (view?.connectionStatus !== "connected" || view?.quota) return;
    const key = `${sessionId}:${flow?.flowId ?? "idle"}`;
    if (quotaProbeKeyRef.current === key) return;
    quotaProbeKeyRef.current = key;
    void refreshQuota.mutateAsync().catch(() => undefined);
  }, [sessionId, forceVisible, needsAuthHint, flow?.flowId, view?.connectionStatus, view?.quota, refreshQuota]);

  useEffect(() => {
    setCodeInput("");
    setLocalError(null);
  }, [sessionId, flow?.flowId]);

  useEffect(() => {
    if (flow?.status === "awaiting_url_code" && flow.needsCodeInput) {
      codeInputRef.current?.focus({ preventScroll: true });
    }
  }, [flow?.status, flow?.needsCodeInput, flow?.flowId]);

  if (!flow && !forceVisible && !needsAuthHint) {
    return null;
  }

  const copyText = async (text: string, key: "url" | "code" | "cmd") => {
    if (!(await copyTextToClipboard(text))) {
      setLocalError("剪贴板不可用，请长按或选中文字手动复制。");
      return;
    }
    setLocalError(null);
    haptic("success");
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
  };

  const handleStart = (opts?: { methodId?: string; logoutFirst?: boolean }) => {
    setLocalError(null);
    haptic("medium");
    onOpen?.();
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
        void qc.invalidateQueries({ queryKey: ["session-state", sessionId] });
        void qc.invalidateQueries({ queryKey: ["sessions"] });
      },
      onError: (err) => setLocalError(err instanceof Error ? err.message : "注销账号失败"),
    });
  };

  const acpAccountLabel =
    view?.quota?.account?.email ?? view?.quota?.account?.name ?? authStatus?.acpAccountLabel;
  const cliAccountLabel = authStatus?.cliAccountLabel ?? authStatus?.accountLabel;
  const currentAccountLabel = acpAccountLabel ?? cliAccountLabel;
  const accountsDiffer = Boolean(
    acpAccountLabel && cliAccountLabel && acpAccountLabel !== cliAccountLabel,
  );
  const isLoggedIn = Boolean(
    acpAccountLabel ||
      authStatus?.loggedIn ||
      (authStatus === null && currentAccountLabel && !needsAuthHint),
  );

  const submitCodeValue = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setLocalError(null);
    haptic("medium");
    try {
      await submitRemoteAuthCode.mutateAsync(trimmed);
      setCodeInput("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "提交授权码失败");
    }
  };

  const handleSubmitCode = () => {
    void submitCodeValue(codeInput);
  };

  const handlePasteAndSubmit = async () => {
    setLocalError(null);
    haptic("light");
    setClipboardBusy(true);
    try {
      const text = await readTextFromClipboard();
      if (!text?.trim()) {
        setLocalError("未能读取剪贴板。请长按输入框手动粘贴授权码或完整回调 URL。");
        codeInputRef.current?.focus({ preventScroll: true });
        return;
      }
      setCodeInput(text.trim());
      await submitCodeValue(text);
    } finally {
      setClipboardBusy(false);
    }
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
  const isAntigravity = /^(antigravity-cli|agy)$/i.test(view?.record.runtimeId ?? flow?.runtimeId ?? "");
  const isSucceeded = flow?.status === "succeeded";
  const isFailed = flow?.status === "failed";
  const isInteractiveOnly =
    flow?.strategy === "cli_interactive" || flow?.strategy === "unsupported";
  const nonTerminalMethods = (view?.capabilities.authMethods ?? []).filter(
    (m) => !isAntigravity && m.id && m.type !== "terminal",
  );

  const card = (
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
                  ? flow.needsCodeInput ? "等待粘贴授权码" : "验证中"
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
        {!forceVisible && (onClose || flow) && (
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
      {(isAntigravity || currentAccountLabel || authStatus !== null || statusLoading) && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/75 px-2.5 py-1.5 text-[11px]">
            <span className="flex min-w-0 items-center gap-1.5 text-foreground/90">
              <UserCheck
                className={cn(
                  "size-3.5 shrink-0",
                  isLoggedIn ? "text-emerald-500" : "text-muted-foreground",
                )}
              />
              <span className="shrink-0 text-muted-foreground">ACP / CLI 账号：</span>
              <span className="min-w-0 truncate font-medium">
                {statusLoading
                  ? "检测中…"
                  : isLoggedIn
                    ? currentAccountLabel || "已登录"
                    : authStatus?.error
                      ? "检测失败，点刷新重试"
                      : authStatus
                        ? "未登录 / 已登出"
                        : "状态未知，可刷新或直接登录"}
              </span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 shrink-0 px-1.5 text-[10px] text-muted-foreground"
              disabled={statusLoading}
              onClick={() => void refreshAuthStatus({ reconnectIfIdle: true })}
            >
              <RefreshCw className={cn("size-2.5", statusLoading && "animate-spin")} />
              重连并检测
            </Button>
          </div>
          {accountsDiffer && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-700 dark:text-amber-300">
              ACP 当前使用 <span className="font-medium">{acpAccountLabel}</span>，CLI 检测到{" "}
              <span className="font-medium">{cliAccountLabel}</span>。以 ACP 为准；如需切换请点「切换账号」并在本卡片完成授权。
            </div>
          )}
          {!accountsDiffer && (authStatus?.stale || authStatus?.error) && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-700 dark:text-amber-300">
              {authStatus?.error || "状态刷新暂时失败，显示上次已知结果。"}
            </div>
          )}
        </div>
      )}

      {/* Initial idle/expired prompt */}
      {!isRunning && (
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {needsAuthHint
              ? "检测到当前远端会话登录已失效。你可以直接用当前手机或电脑浏览器替远端主机完成续登，无需访问远端桌面。"
              : isLoggedIn
                ? "选择「切换账号」后，用另一个账号授权，完成后自动重连并刷新额度。"
                : "在当前手机或电脑浏览器中完成授权，自动刷新远端主机上的 Agent 登录凭证并重连会话。"}
          </p>
          {isAntigravity && (
            <>
              <p className="text-[11px]">切换将先注销远端账号，可能影响共用该账号的其他会话。</p>
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                卡片读取的是 ACP/CLI 实际使用的凭证；Antigravity 桌面端或 TUI 的独立登录不会自动同步，请用本卡片完成切换。
              </p>
            </>
          )}
          {!flow && localError && (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive break-words">
              {localError}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {isLoggedIn || isAntigravity ? (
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
                  {isLoggedIn ? "重新登录" : "使用 Google 登录"}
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
                  登出
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                disabled={startRemoteAuth.isPending || statusLoading}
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
          {flow.instruction && (flow.status !== "succeeded" || isSucceeded) && (
            <p className="whitespace-pre-line text-[11px] leading-relaxed text-foreground/90">{flow.instruction}</p>
          )}

          {/* Sign-in URL box */}
          {isRunning && flow.authUrl && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-primary/30 bg-background/85 px-2.5 py-2">
              <Input ref={linkInput} readOnly aria-label="登录链接" value={flow.authUrl}
                className="w-full select-text font-mono text-xs"
                onClick={(event) => event.currentTarget.select()} />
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
                onClick={() => {
                  linkInput.current?.focus({ preventScroll: true });
                  linkInput.current?.select();
                  void copyText(flow.authUrl!, "url");
                }}
              >
                {copiedKey === "url" ? <Check className="size-3" /> : <Copy className="size-3" />}
                复制链接到本机
              </Button>
            </div>
          )}

          {/* Device Code box (Codex / Cursor) */}
          {isRunning && flow.deviceCode && (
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
            <div className="space-y-1.5">
              <Input
                ref={codeInputRef}
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSubmitCode();
                  }
                }}
                placeholder="粘贴授权码，或回调页完整 URL（含 code=…）…"
                aria-label="授权码或回调 URL"
                className="h-8 w-full bg-background font-mono text-xs"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                disabled={submitRemoteAuthCode.isPending || clipboardBusy}
              />
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 min-w-0 flex-1 gap-1 px-2.5 text-xs touch-manipulation"
                  disabled={submitRemoteAuthCode.isPending || clipboardBusy}
                  onClick={() => void handlePasteAndSubmit()}
                >
                  {clipboardBusy ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <ClipboardPaste className="size-3" />
                  )}
                  <span className="truncate">读取剪贴板并提交</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 shrink-0 gap-1 px-3 text-xs touch-manipulation"
                  disabled={!codeInput.trim() || submitRemoteAuthCode.isPending || clipboardBusy}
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
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                远端不会弹出浏览器：请在本机完成授权后，把授权码或完整回调 URL 带回这里。
              </p>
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

          {/* Raw CLI output tail on failure or plan selection */}
          {flow.outputTail &&
            (isFailed || (flow.needsCodeInput && /select a plan/i.test(flow.outputTail))) && (
              <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all rounded border border-border/60 bg-background/80 px-2 py-1.5 font-mono text-[10px] text-muted-foreground">
                {flow.outputTail}
              </pre>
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
            {isInteractiveOnly && (isFailed || flow.status === "cancelled") && (
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
                disabled={startRemoteAuth.isPending || statusLoading}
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

  if (!dialogOpen) return card;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose?.(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogTitle className="pr-8">{view?.runtimeName} · 登录与切换账号</DialogTitle>
        {card}
      </DialogContent>
    </Dialog>
  );
});
