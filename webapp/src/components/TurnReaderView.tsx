import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Loader2, Send, Square, Wrench, Brain, ListChecks } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSessionMutations, useSessionTurns, useTurnDetail } from "@/hooks/use-queries";
import { haptic } from "@/lib/telegram";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { MarkdownView } from "./MarkdownView";

interface ToolTraceItem {
  id: string;
  title: string;
  kind?: string;
  status: string;
  approvalNote?: string;
  detail?: string;
}

interface PlanTraceItem {
  content: string;
  status: string;
  priority?: string;
}

export function TurnReaderView({ sessionId }: { sessionId: string | null }) {
  const selectedTurnId = useWorkbenchStore((s) => s.selectedTurnId);
  const selectTurn = useWorkbenchStore((s) => s.selectTurn);
  const liveStream = useWorkbenchStore((s) => (sessionId ? s.liveStreams[sessionId] : undefined));

  const turnsQuery = useSessionTurns(sessionId);
  const turns = turnsQuery.data ?? [];

  useEffect(() => {
    if (!selectedTurnId && turns.length > 0) {
      selectTurn(turns[0].id);
    }
  }, [selectedTurnId, turns, selectTurn]);

  const activeTurnId = selectedTurnId ?? turns[0]?.id ?? null;
  const turnDetailQuery = useTurnDetail(activeTurnId);
  const activeTurn =
    turnDetailQuery.data?.turn ?? turns.find((t) => t.id === activeTurnId) ?? null;

  const { sendPrompt, stopTurn } = useSessionMutations(sessionId);
  const [promptInput, setPromptInput] = useState("");
  const [copied, setCopied] = useState(false);

  const tools = useMemo<ToolTraceItem[]>(() => {
    if (!activeTurn?.toolsJson) return [];
    try {
      return JSON.parse(activeTurn.toolsJson) as ToolTraceItem[];
    } catch {
      return [];
    }
  }, [activeTurn?.toolsJson]);

  const plan = useMemo<PlanTraceItem[]>(() => {
    if (!activeTurn?.planJson) return [];
    try {
      return JSON.parse(activeTurn.planJson) as PlanTraceItem[];
    } catch {
      return [];
    }
  }, [activeTurn?.planJson]);

  const handleSend = () => {
    const clean = promptInput.trim();
    if (!clean || !sessionId) return;
    haptic("light");
    setPromptInput("");
    sendPrompt.mutate(clean);
  };

  if (!sessionId) {
    return (
      <Card className="h-full flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
        请在左侧或「会话」页选择一个隔离会话，或发送新消息开始对话。
      </Card>
    );
  }

  return (
    <div className="flex flex-col h-full gap-3">
      {/* Live stream banner */}
      {liveStream && (
        <Card className="border-primary/40 bg-primary/10">
          <CardContent className="p-3 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-primary">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>
                  {liveStream.phase === "tooling"
                    ? `正在调用工具 (${liveStream.toolCount} 项)`
                    : liveStream.phase === "thinking"
                      ? `深度思考中 (${liveStream.thoughtLength} 字)`
                      : "正在流式生成回复"}
                  · {liveStream.elapsedSec}s
                </span>
              </div>
              <Button
                size="sm"
                variant="destructive"
                onClick={() => {
                  haptic("medium");
                  stopTurn.mutate();
                }}
              >
                <Square className="h-3 w-3" /> 停止
              </Button>
            </div>
            {liveStream.answerPreview && (
              <div className="max-h-48 overflow-y-auto rounded-md border border-border bg-card/70 p-2.5 text-xs">
                <MarkdownView markdown={liveStream.answerPreview} />
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Turn selector & metadata bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {turns.length > 0 ? (
            <Select value={activeTurn?.id ?? ""} onValueChange={(v) => selectTurn(v)}>
              <SelectTrigger className="max-w-md h-8 text-xs">
                <SelectValue placeholder="选择历史轮次报告" />
              </SelectTrigger>
              <SelectContent>
                {turns.map((t, idx) => (
                  <SelectItem key={t.id} value={t.id}>
                    #{turns.length - idx} · {t.userPrompt.slice(0, 32) || "(无提示词)"} ({t.elapsedSec}s)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="text-xs text-muted-foreground">暂无已保存轮次</span>
          )}
          {activeTurn && (
            <div className="hidden sm:flex items-center gap-1.5">
              <Badge variant="secondary">{activeTurn.modelLabel}</Badge>
              {activeTurn.thinkingLabel !== "—" && (
                <Badge variant="outline">{activeTurn.thinkingLabel}</Badge>
              )}
              <Badge variant="outline">{activeTurn.elapsedSec}s</Badge>
            </div>
          )}
        </div>

        {activeTurn && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void navigator.clipboard.writeText(activeTurn.answerMarkdown);
              haptic("success");
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            复制 Markdown
          </Button>
        )}
      </div>

      {/* Turn Content */}
      <Card className="flex-1 min-h-0 flex flex-col">
        <CardContent className="flex-1 min-h-0 p-3 sm:p-4 flex flex-col">
          {!activeTurn ? (
            <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
              发送第一条消息后，完整 Markdown、可缩放 Mermaid 架构图、思考过程和工具轨迹会保存在这里。
            </div>
          ) : (
            <Tabs defaultValue="answer" className="flex-1 min-h-0 flex flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border">
                <TabsList>
                  <TabsTrigger value="answer">正文报告</TabsTrigger>
                  <TabsTrigger value="thought" className="gap-1">
                    <Brain className="h-3 w-3" /> 思考 ({activeTurn.thoughtText.length})
                  </TabsTrigger>
                  <TabsTrigger value="tools" className="gap-1">
                    <Wrench className="h-3 w-3" /> 工具 ({tools.length})
                  </TabsTrigger>
                  {plan.length > 0 && (
                    <TabsTrigger value="plan" className="gap-1">
                      <ListChecks className="h-3 w-3" /> 计划 ({plan.length})
                    </TabsTrigger>
                  )}
                </TabsList>
                {activeTurn.errorMessage && (
                  <Badge variant="destructive">{activeTurn.errorMessage}</Badge>
                )}
              </div>

              <TabsContent value="answer" className="flex-1 min-h-0 mt-2">
                <ScrollArea className="h-full pr-2">
                  {activeTurn.userPrompt && (
                    <div className="mb-4 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs">
                      <span className="font-semibold text-primary">提问：</span>
                      <span className="whitespace-pre-wrap">{activeTurn.userPrompt}</span>
                    </div>
                  )}
                  <MarkdownView markdown={activeTurn.answerMarkdown || "_（无正文内容）_"} />
                </ScrollArea>
              </TabsContent>

              <TabsContent value="thought" className="flex-1 min-h-0 mt-2">
                <ScrollArea className="h-full pr-2">
                  {activeTurn.thoughtText ? (
                    <pre className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground font-mono">
                      {activeTurn.thoughtText}
                    </pre>
                  ) : (
                    <div className="text-xs text-muted-foreground py-6 text-center">
                      该轮未记录思考文本
                    </div>
                  )}
                </ScrollArea>
              </TabsContent>

              <TabsContent value="tools" className="flex-1 min-h-0 mt-2">
                <ScrollArea className="h-full pr-2">
                  {tools.length === 0 ? (
                    <div className="text-xs text-muted-foreground py-6 text-center">
                      该轮未调用工具
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {tools.map((t, i) => (
                        <div
                          key={`${t.id}-${i}`}
                          className="rounded-lg border border-border bg-secondary/40 p-2.5 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="font-medium truncate">
                              {i + 1}. {t.title}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {t.kind && <Badge variant="outline">{t.kind}</Badge>}
                              <Badge
                                variant={
                                  t.status === "completed"
                                    ? "success"
                                    : t.status === "failed"
                                      ? "destructive"
                                      : "warning"
                                }
                              >
                                {t.status}
                              </Badge>
                            </div>
                          </div>
                          {t.detail && (
                            <div className="mt-1 text-[11px] text-muted-foreground break-all">
                              {t.detail}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </ScrollArea>
              </TabsContent>

              {plan.length > 0 && (
                <TabsContent value="plan" className="flex-1 min-h-0 mt-2">
                  <ScrollArea className="h-full pr-2">
                    <div className="space-y-2">
                      {plan.map((p, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
                        >
                          <span>{p.content}</span>
                          <Badge variant={p.status === "completed" ? "success" : "secondary"}>
                            {p.status}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </TabsContent>
              )}
            </Tabs>
          )}
        </CardContent>
      </Card>

      {/* Bottom quick prompt input */}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          handleSend();
        }}
      >
        <Input
          placeholder="在此向当前会话发送新指令（同时同步到 Telegram 话题）..."
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
        />
        <Button type="submit" disabled={!promptInput.trim() || sendPrompt.isPending}>
          <Send className="h-4 w-4" /> 发送
        </Button>
      </form>
    </div>
  );
}
