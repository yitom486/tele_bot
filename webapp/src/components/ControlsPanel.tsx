import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SAMPLE_MS } from "@shared/operations";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import {
  FileSearch,
  GitFork,
  KeyRound,
  Minimize2,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Square,
  Sun,
  Target,
  Zap,
} from "lucide-react";
import { SessionMetricsCard } from "@/components/SessionMetricsCard";
import { ProjectConfigCard } from "@/components/ProjectConfigCard";
import { isAuthErrorMessage, RemoteAuthCard } from "@/components/RemoteAuthCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ModelPicker } from "@/components/ModelPicker";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useSessionMutations, useSessionState } from "@/hooks/use-queries";
import { haptic } from "@/lib/platform";
import { setThemePreference, useTheme, type ThemePreference } from "@/lib/theme";
import { useWorkbenchStore } from "@/stores/workbench-store";
import {
  formatQuotaResetTime,
  formatQuotaStatusLabel,
  formatQuotaWindowTitle,
} from "@shared/quota-format";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const OperationsPanel = lazy(() => import("./OperationsPanel"));

type PanelProps = { sessionId: string | null };

export function ControlsPanel({ sessionId, canViewOperations }: PanelProps & { canViewOperations?: boolean }) {
  return canViewOperations
    ? <OperatorControls sessionId={sessionId} />
    : <SessionControls key={sessionId} sessionId={sessionId} />;
}

function OperatorControls({ sessionId }: PanelProps) {
  const query = useQuery({
    queryKey: ["operations"],
    queryFn: api.operations,
    refetchInterval: SAMPLE_MS,
    retry: false,
    gcTime: 0,
  });
  const report = query.isError ? undefined : query.data;
  const count = report?.nodes.reduce((n, node) => n + node.alerts.filter(a => !a.recoveredAt).length, 0);
  return (
    <Tabs defaultValue={sessionId ? "session" : "operations"} className="h-full min-h-0">
      <TabsList className="w-full shrink-0">
        <TabsTrigger value="session">会话设置</TabsTrigger>
        <TabsTrigger value="operations">
          运维
          {count ? <span className="text-destructive">{count} 项告警</span> : null}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="session" className="min-h-0 flex-1">
        <SessionControls key={sessionId} sessionId={sessionId} />
      </TabsContent>
      <TabsContent value="operations" className="min-h-0 flex-1">
        <Suspense fallback={<p className="text-sm text-muted-foreground">正在加载运维面板…</p>}>
          <OperationsPanel report={report} failed={query.isError} refreshing={query.isFetching}
            onRefresh={() => void query.refetch()} />
        </Suspense>
      </TabsContent>
    </Tabs>
  );
}

function SessionControls({ sessionId }: PanelProps) {
  const stateQuery = useSessionState(sessionId, false);
  const view = stateQuery.data;
  const theme = useTheme();
  const [goalDraft, setGoalDraft] = useState("");
  const [authPanelOpen, setAuthPanelOpen] = useState<boolean | null>(null);
  const authRequired = view?.connectionStatus === "awaiting_auth" || isAuthErrorMessage(view?.lastError);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const {
    updateConfig,
    refreshQuota,
    reconnect,
    compactSession,
    rewindSession,
    forkSession,
    setThreadGoal,
    startCodeReview,
    stopTurn,
  } = useSessionMutations(sessionId);

  if (!sessionId) {
    return (
      <Card className="p-8 text-center text-sm text-muted-foreground">
        请先选择一个会话以调节模型、思考等级、审批策略与配额。
      </Card>
    );
  }

  if (stateQuery.isError && !view) {
    return (
      <ScrollArea className="h-full pr-1">
        <p className="mb-3 text-sm text-muted-foreground">暂时无法加载会话设置。</p>
        <SessionMetricsCard sessionId={sessionId} />
      </ScrollArea>
    );
  }

  if (stateQuery.isLoading || !view) {
    return <Card className="p-8 text-center text-sm text-muted-foreground">加载会话状态中...</Card>;
  }

  const modelOpt = view.meta.modelOption;
  const thinkingOpt = view.meta.thinkingOption;
  const modeOpt = view.meta.modeOption;
  const isOrchestrator = String(modelOpt?.currentValue ?? "")
    .toLowerCase()
    .includes("orchestrator");

  const spend = view.contextUsage?.turnSpend;
  const costUsd = spend?.costUsd ?? view.contextUsage?.costUsd;
  const ctxPct =
    view.contextUsage && view.contextUsage.size
      ? Math.min(100, Math.round((view.contextUsage.used / view.contextUsage.size) * 100))
      : null;

  return (
    <ScrollArea className="h-full pr-1">
      <div className="space-y-3 pb-4">
        {/* Connection & Quick Actions */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="flex items-center gap-2">
              <span>{view.runtimeName}</span>
              <Badge
                variant="outline"
                className={
                  view.isTurnRunning
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                    : view.connectionStatus === "connected"
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400"
                      : "text-muted-foreground"
                }
              >
                {view.isTurnRunning
                  ? "生成中"
                  : view.connectionStatus === "connected"
                    ? "已连接"
                    : view.connectionStatus}
              </Badge>
            </CardTitle>
            <div className="flex items-center gap-1.5">
              {view.isTurnRunning && (
                <Button size="sm" variant="destructive" onClick={() => stopTurn.mutate()}>
                  <Square className="h-3 w-3" /> 停止
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  haptic("light");
                  setAuthPanelOpen(true);
                }}
              >
                <KeyRound className="h-3.5 w-3.5" />
                {authRequired ? "登录" : "账号"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={reconnect.isPending}
                onClick={() => {
                  haptic("medium");
                  reconnect.mutate();
                }}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reconnect.isPending ? "animate-spin" : ""}`} />
                {view.connectionStatus === "idle" ? "连接/唤醒" : "重连"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground space-y-2">
            <div className="space-y-1">
              <div className="truncate">工作区：{view.record.workspaceRoot}</div>
              {view.capabilities.agentName && (
                <div>
                  Agent：{view.capabilities.agentName} {view.capabilities.agentVersion ?? ""}
                </div>
              )}
              {view.lastError && <div className="text-destructive">错误：{view.lastError}</div>}
            </div>
            <RemoteAuthCard
              sessionId={sessionId}
              view={view}
              forceVisible={authPanelOpen === true || /^(antigravity-cli|agy)$/i.test(view.record.runtimeId)}
              dialogOpen={authPanelOpen ?? authRequired}
              onOpen={() => setAuthPanelOpen(true)}
              onClose={() => setAuthPanelOpen(false)}
            />
          </CardContent>
        </Card>

        <SessionMetricsCard key={`metrics-${sessionId}`} sessionId={sessionId} />
        <ProjectConfigCard key={sessionId} sessionId={sessionId} running={view.isTurnRunning} />

        {/* Model / Thinking / Mode */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <Sparkles className="h-4 w-4 text-primary" /> 模型与推理控制
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-xs text-muted-foreground">主模型 ({view.meta.modelLabel})</label>
              {modelOpt?.options?.length ? (
                <ModelPicker
                  options={modelOpt.options}
                  value={String(modelOpt.currentValue ?? "")}
                  label={view.meta.modelLabel}
                  disabled={updateConfig.isPending}
                  variant="full"
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  onValueChange={(val) => {
                    updateConfig.mutate({ configId: modelOpt.configId, value: val });
                  }}
                />
              ) : (
                <div className="text-xs text-muted-foreground">
                  {view.connectionStatus === "idle"
                    ? "点击右上角「连接/唤醒」以读取实时可选模型列表"
                    : "当前运行时未暴露可切换模型列表"}
                </div>
              )}
            </div>

            {thinkingOpt?.options?.length ? (
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">思考等级 (Thinking / Effort)</label>
                <div className="flex flex-wrap gap-1.5">
                  {thinkingOpt.options.map((opt) => {
                    const active = opt.value === String(thinkingOpt.currentValue ?? "");
                    return (
                      <Button
                        key={opt.value}
                        size="sm"
                        variant={active ? "default" : "outline"}
                        disabled={updateConfig.isPending}
                        onClick={() => {
                          haptic("light");
                          updateConfig.mutate({ configId: thinkingOpt.configId, value: opt.value });
                        }}
                      >
                        {opt.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : (
              isOrchestrator && (
                <div className="rounded-md bg-secondary/70 p-2.5 text-[11px] text-muted-foreground">
                  当前 Orchestrator 模式的思考等级由 agy acp 服务端固定；切换到单模型后可自由调节。
                </div>
              )
            )}

            {modeOpt?.options?.length && (
              <div className="space-y-1.5">
                <label className="text-xs text-muted-foreground">运行模式</label>
                <div className="flex flex-wrap gap-1.5">
                  {modeOpt.options.map((opt) => {
                    const active = opt.value === String(modeOpt.currentValue ?? "");
                    return (
                      <Button
                        key={opt.value}
                        size="sm"
                        variant={active ? "default" : "outline"}
                        disabled={updateConfig.isPending}
                        onClick={() => {
                          haptic("light");
                          updateConfig.mutate({ configId: modeOpt.configId, value: opt.value });
                        }}
                      >
                        {opt.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}

            {view.meta.otherOptions.map((opt) => (
              <div key={opt.configId} className="flex items-center justify-between gap-2 pt-1">
                <span className="text-xs">{opt.name}</span>
                {opt.type === "boolean" ? (
                  <Switch
                    checked={opt.currentValue === true || opt.currentValue === "true"}
                    onCheckedChange={(checked) =>
                      updateConfig.mutate({ configId: opt.configId, value: checked })
                    }
                  />
                ) : (
                  <Select
                    value={String(opt.currentValue ?? "")}
                    onValueChange={(val) => {
                      if (val) updateConfig.mutate({ configId: opt.configId, value: val });
                    }}
                  >
                    <SelectTrigger className="w-44 h-8 text-xs">
                      <SelectValue>
                        {opt.options?.find((o) => o.value === String(opt.currentValue ?? ""))?.name ??
                          String(opt.currentValue ?? "")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {(opt.options ?? []).map((o) => (
                        <SelectItem key={o.value} value={o.value}>
                          {o.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Approval & Display Preferences */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <Shield className="h-4 w-4 text-primary" /> 审批策略与气泡显示
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "auto_all", label: "⚡ 全自动" },
                  { id: "auto_readonly", label: "🔍 只读自动" },
                  { id: "ask", label: "🛡️ 人工审批" },
                ] as const
              ).map((item) => (
                <Button
                  key={item.id}
                  size="sm"
                  variant={view.record.approvalMode === item.id ? "default" : "outline"}
                  onClick={() => {
                    haptic("light");
                    updateConfig.mutate({ approvalMode: item.id });
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </div>

            <div className="flex items-center justify-between pt-1">
              <div>
                <div className="text-xs font-medium">聊天中显示思考详情</div>
                <div className="text-[11px] text-muted-foreground">
                  关闭时仅显示状态（完整思考仍可在工作台查看）
                </div>
              </div>
              <Switch
                checked={view.record.showThinking}
                onCheckedChange={(checked) => updateConfig.mutate({ showThinking: checked })}
              />
            </div>

            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-medium">聊天中显示工具详情</div>
                <div className="text-[11px] text-muted-foreground">
                  关闭时仅显示步数状态（工具明细留存在工作台）
                </div>
              </div>
              <Switch
                checked={view.record.showTools}
                onCheckedChange={(checked) => updateConfig.mutate({ showTools: checked })}
              />
            </div>

            {view.capabilities.supportsCodeMode && (
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-xs font-medium">Code Mode (PTC)</div>
                  <div className="text-[11px] text-muted-foreground">重连会话后生效</div>
                </div>
                <Switch
                  checked={view.record.codeMode === "on"}
                  onCheckedChange={(checked) =>
                    updateConfig.mutate({ codeMode: checked ? "on" : "off" })
                  }
                />
              </div>
            )}
          </CardContent>
        </Card>

        {/* Quota & Context Window */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="flex items-center gap-1.5">
              <Zap className="h-4 w-4 text-primary" /> 配额与上下文窗口
            </CardTitle>
            {view.capabilities.supportsQuota && (
              <Button
                size="sm"
                variant="outline"
                disabled={refreshQuota.isPending}
                onClick={() => refreshQuota.mutate()}
              >
                <RefreshCw className={`h-3 w-3 ${refreshQuota.isPending ? "animate-spin" : ""}`} />
                刷新配额
              </Button>
            )}
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {view.contextUsage && (
              <div className="space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">上下文窗口占用</span>
                  <span>
                    {formatTokens(view.contextUsage.used)}
                    {view.contextUsage.size ? ` / ${formatTokens(view.contextUsage.size)} (${ctxPct}%)` : ""}
                  </span>
                </div>
                {ctxPct !== null && (
                  <div className="h-2 rounded-full bg-secondary overflow-hidden">
                    <div className="h-full bg-primary transition-all" style={{ width: `${ctxPct}%` }} />
                  </div>
                )}
                {spend && (
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
                    <span>{spend.accounting === "turn_cumulative" ? "本轮累计" : "单步用量"}</span>
                    <span>
                      输入 {formatTokens(spend.uncachedInputTokens + spend.cachedReadTokens + spend.cachedWriteTokens)}
                    </span>
                    <span>输出 {formatTokens(spend.outputTokens)}</span>
                    {!spend.reasoningIncludedInOutput && spend.reasoningTokens > 0 && (
                      <span>另计推理 {formatTokens(spend.reasoningTokens)}</span>
                    )}
                  </div>
                )}
                {(typeof view.contextUsage.cachedReadTokens === "number" ||
                  typeof costUsd === "number") && (
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                    {typeof view.contextUsage.cachedReadTokens === "number" && (
                      <span>
                        缓存命中：{formatTokens(view.contextUsage.cachedReadTokens)}
                        {typeof view.contextUsage.promptTokens === "number" &&
                        view.contextUsage.promptTokens > 0
                          ? ` (${Math.min(100, Math.round((view.contextUsage.cachedReadTokens / view.contextUsage.promptTokens) * 100))}%)`
                          : ""}
                      </span>
                    )}
                    {typeof costUsd === "number" && (
                      <span>估算费用：${costUsd.toFixed(4)}</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {(view.capabilities.supportsCompact ||
              view.capabilities.supportsRewind ||
              view.capabilities.supportsFork ||
              view.capabilities.supportsCodeReview ||
              view.capabilities.supportsNativeSteer) && (
              <div className="space-y-2 border-t border-border/60 pt-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {view.capabilities.supportsNativeSteer && (
                    <Badge variant="outline" className="text-[10px] border-primary/40 text-primary">
                      ⚡ 支持原地插队 (steer)
                    </Badge>
                  )}
                  {view.capabilities.supportsCompact && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={compactSession.isPending || view.isTurnRunning}
                      onClick={() => {
                        haptic("medium");
                        compactSession.mutate(undefined);
                      }}
                    >
                      <Minimize2 className="h-3 w-3" />
                      {compactSession.isPending ? "压缩中..." : "压缩上下文"}
                    </Button>
                  )}
                  {view.capabilities.supportsRewind && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={rewindSession.isPending || view.isTurnRunning}
                      onClick={() => {
                        haptic("medium");
                        rewindSession.mutate({ numTurns: 1 });
                      }}
                    >
                      <RotateCcw className="h-3 w-3" />
                      {rewindSession.isPending ? "回退中..." : "回退一轮"}
                    </Button>
                  )}
                  {view.capabilities.supportsFork && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={forkSession.isPending || view.isTurnRunning}
                      onClick={() => {
                        haptic("medium");
                        forkSession.mutate(undefined, {
                          onSuccess: (res) => {
                            if (res.session?.id) {
                              selectSession(res.session.id);
                            }
                          },
                        });
                      }}
                    >
                      <GitFork className="h-3 w-3" />
                      {forkSession.isPending ? "分叉中..." : "分叉会话"}
                    </Button>
                  )}
                  {view.capabilities.supportsCodeReview && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={startCodeReview.isPending || view.isTurnRunning}
                      onClick={() => {
                        haptic("medium");
                        startCodeReview.mutate({ type: "uncommittedChanges" });
                      }}
                    >
                      <FileSearch className="h-3 w-3" />
                      {startCodeReview.isPending ? "评审中..." : "代码评审"}
                    </Button>
                  )}
                </div>
                {compactSession.isError && (
                  <div className="text-[11px] text-destructive">
                    压缩失败：{(compactSession.error as Error).message}
                  </div>
                )}
                {rewindSession.isError && (
                  <div className="text-[11px] text-destructive">
                    回退失败：{(rewindSession.error as Error).message}
                  </div>
                )}
                {forkSession.isError && (
                  <div className="text-[11px] text-destructive">
                    分叉失败：{(forkSession.error as Error).message}
                  </div>
                )}
                {startCodeReview.isError && (
                  <div className="text-[11px] text-destructive">
                    代码评审启动失败：{(startCodeReview.error as Error).message}
                  </div>
                )}
              </div>
            )}

            {view.capabilities.supportsThreadGoal && (
              <div className="space-y-2 border-t border-border/60 pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1 font-medium text-foreground">
                    <Target className="h-3.5 w-3.5 text-primary" /> 线程目标 (Thread Goal)
                  </span>
                  {view.threadGoal?.status && (
                    <Badge variant="outline" className="text-[10px]">
                      {view.threadGoal.status}
                    </Badge>
                  )}
                </div>
                {view.threadGoal ? (
                  <div className="rounded-md bg-secondary/60 p-2 text-xs text-foreground">
                    {view.threadGoal.objective}
                  </div>
                ) : (
                  <div className="text-[11px] text-muted-foreground">尚未设置线程目标</div>
                )}
                <div className="flex items-center gap-1.5">
                  <Input
                    value={goalDraft}
                    onChange={(e) => setGoalDraft(e.target.value)}
                    placeholder="输入新的线程目标..."
                    className="h-8 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="default"
                    className="h-8 shrink-0"
                    disabled={setThreadGoal.isPending || !goalDraft.trim()}
                    onClick={() => {
                      const next = goalDraft.trim();
                      if (!next) return;
                      haptic("medium");
                      setThreadGoal.mutate(
                        { objective: next },
                        { onSuccess: () => setGoalDraft("") },
                      );
                    }}
                  >
                    设置
                  </Button>
                  {view.threadGoal && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 shrink-0"
                      disabled={setThreadGoal.isPending}
                      onClick={() => {
                        haptic("light");
                        setThreadGoal.mutate({ clear: true });
                      }}
                    >
                      清除
                    </Button>
                  )}
                </div>
                {setThreadGoal.isError && (
                  <div className="text-[11px] text-destructive">
                    目标操作失败：{(setThreadGoal.error as Error).message}
                  </div>
                )}
              </div>
            )}

            {view.quota && (
              <div className="space-y-2.5 border-t border-border/60 pt-2.5">
                {(view.quota.provider ||
                  view.quota.account?.plan ||
                  view.quota.account?.email ||
                  (view.quota.status && view.quota.status !== "ok")) && (
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="text-[11px] text-muted-foreground truncate">
                      {[view.quota.provider, view.quota.account?.plan, view.quota.account?.email]
                        .filter(Boolean)
                        .join(" · ") || "配额状态"}
                    </div>
                    {view.quota.status && view.quota.status !== "ok" && (
                      <Badge
                        variant={
                          view.quota.status === "exhausted" ||
                          view.quota.status === "unauthorized" ||
                          view.quota.status === "banned"
                            ? "destructive"
                            : "outline"
                        }
                        className={
                          view.quota.status === "warning"
                            ? "text-[10px] border-amber-500/40 text-amber-600 dark:text-amber-400"
                            : "text-[10px] text-muted-foreground"
                        }
                      >
                        {formatQuotaStatusLabel(view.quota.status)}
                      </Badge>
                    )}
                  </div>
                )}

                {view.quota.primaryWindow && (
                  <div className="space-y-1">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground truncate">
                        {formatQuotaWindowTitle(view.quota.primaryWindow)}
                      </span>
                      <span
                        className="shrink-0"
                        title={
                          view.quota.primaryWindow.resetsAt
                            ? String(view.quota.primaryWindow.resetsAt)
                            : undefined
                        }
                      >
                        {view.quota.primaryWindow.percentLeft}% 剩余
                        {view.quota.primaryWindow.resetsAt
                          ? ` · ${formatQuotaResetTime(view.quota.primaryWindow.resetsAt, { compact: true })}`
                          : ""}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-secondary overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 transition-all"
                        style={{
                          width: `${Math.max(0, Math.min(100, view.quota.primaryWindow.percentLeft))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {view.quota.secondaryWindow && (
                  <div className="space-y-1">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground truncate">
                        {formatQuotaWindowTitle(view.quota.secondaryWindow)}
                      </span>
                      <span
                        className="shrink-0"
                        title={
                          view.quota.secondaryWindow.resetsAt
                            ? String(view.quota.secondaryWindow.resetsAt)
                            : undefined
                        }
                      >
                        {view.quota.secondaryWindow.percentLeft}% 剩余
                        {view.quota.secondaryWindow.resetsAt
                          ? ` · ${formatQuotaResetTime(view.quota.secondaryWindow.resetsAt, { compact: true })}`
                          : ""}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-secondary overflow-hidden">
                      <div
                        className="h-full bg-sky-500 transition-all"
                        style={{
                          width: `${Math.max(0, Math.min(100, view.quota.secondaryWindow.percentLeft))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {(view.quota.extraWindows ?? []).map((win, idx) => (
                  <div key={`${win.group ?? ""}:${win.label}:${idx}`} className="space-y-1">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground truncate">
                        {formatQuotaWindowTitle(win)}
                      </span>
                      <span
                        className="shrink-0"
                        title={win.resetsAt ? String(win.resetsAt) : undefined}
                      >
                        {win.percentLeft}% 剩余
                        {win.resetsAt
                          ? ` · ${formatQuotaResetTime(win.resetsAt, { compact: true })}`
                          : ""}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-secondary overflow-hidden">
                      <div
                        className="h-full bg-indigo-500 transition-all"
                        style={{ width: `${Math.max(0, Math.min(100, win.percentLeft))}%` }}
                      />
                    </div>
                  </div>
                ))}

                {view.quota.credits && (
                  <div className="flex justify-between text-[11px]">
                    <span className="text-muted-foreground">积分 / 余额</span>
                    <span>
                      {view.quota.credits.unlimited
                        ? "无限 (unlimited)"
                        : `${view.quota.credits.balance ?? "—"} ${view.quota.credits.currency ?? ""}`.trim()}
                    </span>
                  </div>
                )}

                {view.quota.message && (
                  <div className="rounded-md bg-secondary/60 px-2 py-1.5 text-[11px] text-muted-foreground">
                    {view.quota.message}
                  </div>
                )}
              </div>
            )}

            {!view.quota && !view.contextUsage && (
              <div className="text-muted-foreground">暂未采集到上下文占用或配额数据</div>
            )}
          </CardContent>
        </Card>

        {/* Appearance / Theme */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">界面外观</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="界面主题">
              {(
                [
                  { id: "auto", label: "跟随系统", icon: Monitor },
                  { id: "light", label: "浅色", icon: Sun },
                  { id: "dark", label: "深色", icon: Moon },
                ] satisfies Array<{ id: ThemePreference; label: string; icon: typeof Sun }>
              ).map(({ id, label, icon: Icon }) => {
                const active = theme.preference === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={(event) => {
                      haptic("light");
                      setThemePreference(id, {
                        x: event.clientX,
                        y: event.clientY,
                        element: event.currentTarget,
                      });
                    }}
                    className={`flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium cursor-pointer transition-[color,background-color,box-shadow] duration-150 ${
                      active
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-muted-foreground">
              当前显示：{theme.isDark ? "深色" : "浅色"}
              {theme.preference === "auto" ? "（跟随 Telegram / 系统）" : "（手动固定）"}
            </p>
          </CardContent>
        </Card>
      </div>
    </ScrollArea>
  );
}

export default ControlsPanel;
