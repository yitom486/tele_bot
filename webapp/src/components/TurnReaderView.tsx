import { useCallback, useEffect, useMemo, useState, type FC } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { Check, Copy, Loader2 } from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useSessionMutations, useSessionState, useSessionTurns } from "@/hooks/use-queries";
import { haptic } from "@/lib/telegram";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { ToolTraceItemDto, TurnRecordDto } from "@shared/contracts";

type MessageContentPart = Exclude<ThreadMessageLike["content"], string>[number];

function parseTools(toolsJson: string): ToolTraceItemDto[] {
  if (!toolsJson) return [];
  try {
    return JSON.parse(toolsJson) as ToolTraceItemDto[];
  } catch {
    return [];
  }
}

function buildToolCallPart(t: ToolTraceItemDto): MessageContentPart {
  return {
    type: "tool-call",
    toolCallId: t.id,
    toolName: t.title,
    args: {},
    argsText: t.detail ?? "",
    result: t.approvalNote ? `${t.status} · ${t.approvalNote}` : t.status,
    isError: t.status === "failed",
  };
}

function buildAssistantContent(params: {
  thoughtText: string;
  tools: ToolTraceItemDto[];
  answerMarkdown: string;
  errorMessage?: string | null;
  isStreaming: boolean;
  elapsedSec: number;
}): MessageContentPart[] {
  const parts: MessageContentPart[] = [];

  if (params.thoughtText) {
    parts.push({ type: "reasoning", text: params.thoughtText });
  } else if (params.isStreaming && params.tools.length === 0 && !params.answerMarkdown) {
    parts.push({
      type: "reasoning",
      text: `正在思考并规划任务 (${params.elapsedSec}s)...`,
    });
  }

  for (const t of params.tools) {
    parts.push(buildToolCallPart(t));
  }

  if (params.answerMarkdown) {
    parts.push({ type: "text", text: params.answerMarkdown });
  } else if (!params.isStreaming) {
    parts.push({
      type: "text",
      text: params.errorMessage ? `❌ ${params.errorMessage}` : "_（无正文内容）_",
    });
  }

  return parts;
}

function turnToMessages(turn: TurnRecordDto): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  if (turn.userPrompt) {
    out.push({
      id: `${turn.id}-user`,
      role: "user",
      content: [{ type: "text", text: turn.userPrompt }],
      createdAt: new Date(turn.createdAt),
    });
  }
  const tools = parseTools(turn.toolsJson);
  out.push({
    id: `${turn.id}-assistant`,
    role: "assistant",
    status:
      turn.phase === "stopped"
        ? { type: "incomplete", reason: "cancelled" }
        : { type: "complete", reason: "stop" },
    content: buildAssistantContent({
      thoughtText: turn.thoughtText,
      tools,
      answerMarkdown: turn.answerMarkdown,
      errorMessage: turn.errorMessage,
      isStreaming: false,
      elapsedSec: turn.elapsedSec,
    }),
    createdAt: new Date(turn.createdAt),
  });
  return out;
}

const TeleBotWelcome: FC = () => (
  <div className="aui-thread-welcome-root mb-6 flex flex-col gap-1.5 px-2">
    <p className="text-xl font-semibold tracking-tight">已就绪，输入指令开始对话</p>
    <p className="text-xs text-muted-foreground">
      支持流式思考过程、可折叠工具轨迹、可缩放/全屏 Mermaid 架构图与 KaTeX 数学公式，消息会同步到对应 Telegram 话题。
    </p>
  </div>
);

export function TurnReaderView({ sessionId }: { sessionId: string | null }) {
  const liveStream = useWorkbenchStore((s) => (sessionId ? s.liveStreams[sessionId] : undefined));
  const upsertLiveStream = useWorkbenchStore((s) => s.upsertLiveStream);
  const turnsQuery = useSessionTurns(sessionId);
  const stateQuery = useSessionState(sessionId, false);
  const { sendPrompt, stopTurn } = useSessionMutations(sessionId);
  const [copiedLatest, setCopiedLatest] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (!liveStream) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [Boolean(liveStream)]);

  const liveElapsedSec = liveStream
    ? Math.max(
        liveStream.elapsedSec,
        Math.floor((nowTick - (liveStream.startedAt ?? nowTick)) / 1000),
      )
    : 0;

  const turns = turnsQuery.data ?? [];
  const view = stateQuery.data;

  const messages = useMemo<ThreadMessageLike[]>(() => {
    // listTurns returns newest first; render chronological oldest -> newest
    const ordered = [...turns].reverse();
    const list: ThreadMessageLike[] = [];
    for (const t of ordered) {
      list.push(...turnToMessages(t));
    }

    if (liveStream) {
      if (liveStream.userPrompt) {
        list.push({
          id: `live-${liveStream.sessionId}-user`,
          role: "user",
          content: [{ type: "text", text: liveStream.userPrompt }],
        });
      }
      list.push({
        id: `live-${liveStream.sessionId}-assistant`,
        role: "assistant",
        status: { type: "running" },
        content: buildAssistantContent({
          thoughtText: liveStream.thoughtText,
          tools: liveStream.tools ?? [],
          answerMarkdown: liveStream.answerMarkdown || liveStream.answerPreview,
          isStreaming: true,
          elapsedSec: liveElapsedSec,
        }),
      });
    }

    return list;
  }, [turns, liveStream, liveElapsedSec]);

  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!sessionId) return;
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (!text) return;

      haptic("light");
      upsertLiveStream({
        sessionId,
        userPrompt: text,
        startedAt: Date.now(),
        phase: "thinking",
        elapsedSec: 0,
        thoughtLength: 0,
        thoughtText: "",
        toolCount: 0,
        tools: [],
        answerLength: 0,
        answerMarkdown: "",
        answerPreview: "",
      });
      await sendPrompt.mutateAsync(text);
    },
    [sessionId, upsertLiveStream, sendPrompt],
  );

  const onCancel = useCallback(async () => {
    if (!sessionId) return;
    haptic("medium");
    await stopTurn.mutateAsync();
  }, [sessionId, stopTurn]);

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: Boolean(liveStream),
    convertMessage: (m) => m,
    onNew,
    onCancel,
  });

  if (!sessionId) {
    return (
      <Card className="h-full flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
        请在左侧或「会话」页选择一个隔离会话，或创建新会话开始对话。
      </Card>
    );
  }

  const latestAnswer = liveStream?.answerMarkdown || turns[0]?.answerMarkdown || "";

  return (
    <div className="flex flex-col h-full min-h-0 gap-2">
      {/* Slim status strip */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {view && (
            <>
              <Badge variant="secondary">{view.meta.modelLabel}</Badge>
              {view.meta.thinkingLabel !== "—" && (
                <Badge variant="outline">{view.meta.thinkingLabel}</Badge>
              )}
            </>
          )}
          <span className="text-[11px] text-muted-foreground">{turns.length} 轮记录</span>
          {liveStream && (
            <Badge
              variant="outline"
              className="gap-1 border-primary/40 bg-primary/15 text-primary"
            >
              <Loader2 className="size-3 animate-spin" />
              {liveStream.phase === "tooling"
                ? `工具 ${liveStream.toolCount} 项`
                : liveStream.phase === "thinking"
                  ? "思考中"
                  : "生成中"}{" "}
              · {liveElapsedSec}s
            </Badge>
          )}
        </div>

        {latestAnswer && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => {
              void navigator.clipboard.writeText(latestAnswer);
              haptic("success");
              setCopiedLatest(true);
              setTimeout(() => setCopiedLatest(false), 1500);
            }}
          >
            {copiedLatest ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            复制最新回复
          </Button>
        )}
      </div>

      {/* assistant-ui Thread */}
      <Card className="flex-1 min-h-0 overflow-hidden py-0">
        <AssistantRuntimeProvider runtime={runtime}>
          <Thread components={{ Welcome: TeleBotWelcome }} autoFocus={false} />
        </AssistantRuntimeProvider>
      </Card>
    </div>
  );
}
