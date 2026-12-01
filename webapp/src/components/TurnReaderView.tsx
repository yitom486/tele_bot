import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type MutableRefObject,
} from "react";
import {
  AssistantRuntimeProvider,
  useAui,
  useAuiState,
  useExternalStoreRuntime,
  type AppendMessage,
  type CompleteAttachment,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  ImageOff,
  ListPlus,
  Loader2,
  Paperclip,
  ShieldAlert,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useQueryClient } from "@tanstack/react-query";
import { useSessionMutations, useSessionState, useSessionTurns } from "@/hooks/use-queries";
import { probeRealtimeConnection } from "@/hooks/use-realtime";
import { api, buildAttachmentUrl } from "@/lib/api";
import { createTeleBotAttachmentAdapter } from "@/lib/attachment-adapter";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type {
  ApprovalModeDto,
  PendingPermissionDto,
  PromptBusyModeDto,
  QueuedPromptDto,
  SessionRuntimeViewDto,
  ToolTraceItemDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnRecordDto,
  TurnSegmentDto,
} from "@shared/contracts";

type MessageContentPart = Exclude<ThreadMessageLike["content"], string>[number];

const PAGE_SIZE = 30;

function parseJsonArray<T>(raw?: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function toCompleteAttachments(
  sessionId: string,
  attachments: TurnAttachmentDto[],
): CompleteAttachment[] {
  return attachments.map((att) => {
    if (att.kind === "image") {
      return {
        id: att.id,
        type: "image",
        name: att.name,
        contentType: att.mimeType,
        status: { type: "complete" },
        content: [
          {
            type: "image",
            image: buildAttachmentUrl(sessionId, att.id),
            filename: att.name,
          },
        ],
      };
    }
    return {
      id: att.id,
      type: "file",
      name: att.name,
      contentType: att.mimeType,
      status: { type: "complete" },
      content: [
        {
          type: "file",
          data: buildAttachmentUrl(sessionId, att.id, { download: true }),
          mimeType: att.mimeType,
          filename: att.name,
        },
      ],
    };
  });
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
  sessionId: string;
  thoughtText: string;
  tools: ToolTraceItemDto[];
  answerMarkdown: string;
  outputImages?: TurnOutputImageDto[];
  segments?: TurnSegmentDto[];
  errorMessage?: string | null;
  isStreaming: boolean;
}): MessageContentPart[] {
  const parts: MessageContentPart[] = [];

  if (params.segments && params.segments.length > 0) {
    const toolById = new Map(params.tools.map((t) => [t.id, t]));
    const renderedToolIds = new Set<string>();
    const renderedImageIds = new Set<string>();

    for (const seg of params.segments) {
      if (seg.type === "thought") {
        if (seg.text.trim()) {
          parts.push({
            type: "reasoning",
            id: seg.id,
            text: seg.text,
          } as MessageContentPart);
        }
      } else if (seg.type === "text") {
        if (seg.text.trim()) {
          parts.push({
            type: "text",
            id: seg.id,
            text: seg.text,
          } as MessageContentPart);
        }
      } else if (seg.type === "tool") {
        const tool = toolById.get(seg.toolCallId);
        if (tool) {
          renderedToolIds.add(tool.id);
          parts.push(buildToolCallPart(tool));
        }
      } else if (seg.type === "image") {
        renderedImageIds.add(seg.image.id);
        parts.push({
          type: "image",
          id: seg.id,
          image: buildAttachmentUrl(params.sessionId, seg.image.id),
          filename: seg.image.name,
        } as MessageContentPart);
      }
    }

    for (const t of params.tools) {
      if (!renderedToolIds.has(t.id)) {
        parts.push(buildToolCallPart(t));
      }
    }
    for (const img of params.outputImages ?? []) {
      if (!renderedImageIds.has(img.id)) {
        parts.push({
          type: "image",
          id: `out-img-${img.id}`,
          image: buildAttachmentUrl(params.sessionId, img.id),
          filename: img.name,
        } as MessageContentPart);
      }
    }

    if (parts.length === 0) {
      if (params.isStreaming) {
        parts.push({
          type: "reasoning",
          id: "reasoning-main",
          text: "正在思考并规划任务，请稍候…",
        } as MessageContentPart);
      } else {
        parts.push({
          type: "text",
          id: "answer-main",
          text: params.errorMessage ? `❌ ${params.errorMessage}` : "_（无正文内容）_",
        } as MessageContentPart);
      }
    }
    return parts;
  }

  // Legacy fallback for historical turns or older servers without chronological segments
  if (params.thoughtText) {
    parts.push({
      type: "reasoning",
      id: "reasoning-main",
      text: params.thoughtText,
    } as MessageContentPart);
  } else if (params.isStreaming && params.tools.length === 0 && !params.answerMarkdown) {
    parts.push({
      type: "reasoning",
      id: "reasoning-main",
      text: "正在思考并规划任务，请稍候…",
    } as MessageContentPart);
  }

  for (const t of params.tools) {
    parts.push(buildToolCallPart(t));
  }

  if (params.answerMarkdown) {
    parts.push({
      type: "text",
      id: "answer-main",
      text: params.answerMarkdown,
    } as MessageContentPart);
  } else if (!params.isStreaming && !(params.outputImages?.length)) {
    parts.push({
      type: "text",
      id: "answer-main",
      text: params.errorMessage ? `❌ ${params.errorMessage}` : "_（无正文内容）_",
    } as MessageContentPart);
  }

  for (const img of params.outputImages ?? []) {
    parts.push({
      type: "image",
      id: `out-img-${img.id}`,
      image: buildAttachmentUrl(params.sessionId, img.id),
      filename: img.name,
    } as MessageContentPart);
  }

  return parts;
}

function turnToMessages(turn: TurnRecordDto, sessionId: string): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  const attachments = parseJsonArray<TurnAttachmentDto>(turn.attachmentsJson);
  const outputImages = parseJsonArray<TurnOutputImageDto>(turn.outputImagesJson);

  if (turn.userPrompt || attachments.length > 0) {
    out.push({
      id: `${turn.id}-user`,
      role: "user",
      content: turn.userPrompt ? [{ type: "text", text: turn.userPrompt }] : [],
      ...(attachments.length > 0
        ? { attachments: toCompleteAttachments(sessionId, attachments) }
        : {}),
      createdAt: new Date(turn.createdAt),
    });
  }

  const tools = parseJsonArray<ToolTraceItemDto>(turn.toolsJson);
  const segments = parseJsonArray<TurnSegmentDto>(turn.segmentsJson);
  const assistantParts = buildAssistantContent({
    sessionId,
    thoughtText: turn.thoughtText,
    tools,
    answerMarkdown: turn.answerMarkdown,
    outputImages,
    segments,
    errorMessage: turn.errorMessage,
    isStreaming: false,
  });
  if (turn.phase === "interrupted") {
    assistantParts.push({
      type: "text",
      id: `${turn.id}-interrupted-note`,
      text: `\n\n> ⚠️ ${turn.errorMessage || "服务意外中断，已保留中断前落盘的部分进度"}`,
    } as MessageContentPart);
  }
  out.push({
    id: `${turn.id}-assistant`,
    role: "assistant",
    status:
      turn.phase === "stopped" || turn.phase === "interrupted"
        ? { type: "incomplete", reason: "cancelled" }
        : { type: "complete", reason: "stop" },
    content: assistantParts,
    createdAt: new Date(turn.createdAt),
  });
  return out;
}

function nextApprovalMode(current: ApprovalModeDto): ApprovalModeDto {
  if (current === "auto_all") return "auto_readonly";
  if (current === "auto_readonly") return "ask";
  return "auto_all";
}

function approvalShortLabel(mode: ApprovalModeDto): string {
  if (mode === "auto_all") return "⚡ 自动";
  if (mode === "auto_readonly") return "🔍 只读";
  return "🛡️ 审批";
}

const TeleBotWelcome: FC = () => (
  <div className="aui-thread-welcome-root mb-6 flex flex-col gap-1.5 px-2">
    <p className="text-xl font-semibold tracking-tight">已就绪，输入指令或上传图片/文件开始对话</p>
    <p className="text-xs text-muted-foreground">
      支持点击 + 上传、拖拽文件或直接 Ctrl+V 粘贴截图；流式思考、工具轨迹、可缩放 Mermaid 图表与 KaTeX 公式会自动同步到对应会话通道。
    </p>
  </div>
);

/**
 * Restores each session's Zustand-persisted composer draft on mount / session switch
 * and handles external snippet drafts (e.g. from WorkspaceExplorer "引用到对话") and
 * keyboard-triggered busy submit (Enter = follow_up, Ctrl/Cmd+Enter = steer).
 *
 * Draft writes happen synchronously inside `onComposerTextChange` (`onChange` / `onCompositionEnd`),
 * NEVER inside an effect cleanup — eliminating React StrictMode & tab-unmount wipe races.
 */
const ComposerDraftBridge: FC<{
  sessionId: string;
  busySubmitTriggerRef: MutableRefObject<((mode: "follow_up" | "steer") => void) | null>;
}> = ({ sessionId, busySubmitTriggerRef }) => {
  const aui = useAui();
  const { onBusySubmit } = useContext(QuickComposerContext);
  const pendingDraft = useWorkbenchStore((s) => s.pendingComposerDraft);
  const setPendingDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);

  const auiRef = useRef(aui);
  auiRef.current = aui;

  // Hydrate saved draft whenever the active session mounts or changes
  useEffect(() => {
    const saved = useWorkbenchStore.getState().composerDrafts[sessionId] ?? "";
    if (auiRef.current.composer().getState().text !== saved) {
      auiRef.current.composer().setText(saved);
    }
  }, [sessionId]);

  // Register Enter-key busy submit handler so keyboard Enter queues / Ctrl+Enter steers
  useEffect(() => {
    busySubmitTriggerRef.current = (mode) => {
      const state = auiRef.current.composer().getState();
      const text = state.text.trim();
      const attachmentIds = state.attachments.map((a) => a.id).filter(Boolean);
      if (!text && attachmentIds.length === 0) return;
      haptic(mode === "steer" ? "medium" : "light");
      void onBusySubmit(mode, text, attachmentIds).then((ok) => {
        if (ok) {
          auiRef.current.composer().reset();
        }
      });
    };
    return () => {
      busySubmitTriggerRef.current = null;
    };
  }, [busySubmitTriggerRef, onBusySubmit]);

  // Consume external snippet drafts (e.g. "引用到对话")
  useEffect(() => {
    if (!pendingDraft) return;
    try {
      const current = auiRef.current.composer().getState().text;
      const merged = current.trim() ? `${current.trimEnd()}\n${pendingDraft}` : pendingDraft;
      auiRef.current.composer().setText(merged);
      setComposerDraft(sessionId, merged);
    } finally {
      setPendingDraft(null);
    }
  }, [pendingDraft, sessionId, setComposerDraft, setPendingDraft]);

  return null;
};

interface QuickComposerContextValue {
  view: SessionRuntimeViewDto | undefined;
  isUpdating: boolean;
  isSubmittingBusy: boolean;
  isMutatingQueue: boolean;
  uploadStatus: { state: "uploading" | "done" | "error"; label?: string } | null;
  queuedItems: QueuedPromptDto[];
  onUpdateConfig: (payload: {
    configId?: string;
    value?: string | boolean;
    approvalMode?: ApprovalModeDto;
  }) => void;
  onBusySubmit: (
    mode: PromptBusyModeDto,
    text: string,
    attachmentIds: string[],
  ) => Promise<boolean>;
  onSteerQueued: (queueId: string) => void;
  onCancelQueued: (queueId: string) => void;
}

const QuickComposerContext = createContext<QuickComposerContextValue>({
  view: undefined,
  isUpdating: false,
  isSubmittingBusy: false,
  isMutatingQueue: false,
  uploadStatus: null,
  queuedItems: [],
  onUpdateConfig: () => undefined,
  onBusySubmit: async () => false,
  onSteerQueued: () => undefined,
  onCancelQueued: () => undefined,
});

const StableComposerExtra: FC = () => {
  const { view, isUpdating, uploadStatus, onUpdateConfig } = useContext(QuickComposerContext);
  const hasPendingImage = useAuiState((s) =>
    s.composer.attachments.some((a) => a.type === "image"),
  );

  if (!view && !uploadStatus) return null;

  const modelOpt = view?.meta.modelOption;
  const thinkingOpt = view?.meta.thinkingOption;
  const approvalMode = view?.record.approvalMode;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {modelOpt?.options?.length ? (
        <Select
          value={String(modelOpt.currentValue ?? "")}
          disabled={isUpdating}
          onValueChange={(val) => {
            if (!val) return;
            haptic("light");
            onUpdateConfig({ configId: modelOpt.configId, value: val });
          }}
        >
          <SelectTrigger className="h-7 shrink-0 max-w-[118px] sm:max-w-[180px] gap-1 border-border/70 bg-background/60 px-1.5 sm:px-2 text-[11px]">
            <Sparkles className="size-3 shrink-0 text-primary" />
            <SelectValue>{view?.meta.modelLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {modelOpt.options.map((o) => (
              <SelectItem key={o.value} value={o.value} className="text-xs">
                {o.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      {thinkingOpt?.options?.length ? (
        <Select
          value={String(thinkingOpt.currentValue ?? "")}
          disabled={isUpdating}
          onValueChange={(val) => {
            if (!val) return;
            haptic("light");
            onUpdateConfig({ configId: thinkingOpt.configId, value: val });
          }}
        >
          <SelectTrigger className="h-7 shrink-0 max-w-[74px] sm:max-w-[96px] gap-1 border-border/70 bg-background/60 px-1.5 text-[11px]">
            <SelectValue>{view?.meta.thinkingLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {thinkingOpt.options.map((o) => (
              <SelectItem key={o.value} value={o.value} className="text-xs">
                {o.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      {approvalMode && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={isUpdating}
          className="h-7 shrink-0 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          title="点击切换工具审批策略"
          onClick={() => {
            haptic("light");
            onUpdateConfig({ approvalMode: nextApprovalMode(approvalMode) });
          }}
        >
          {approvalShortLabel(approvalMode)}
        </Button>
      )}

      {uploadStatus?.state === "uploading" && (
        <Badge
          variant="outline"
          className="h-6 shrink-0 gap-1 border-primary/40 bg-primary/15 px-1.5 text-[10px] text-primary"
        >
          <Loader2 className="size-3 animate-spin" />
          {uploadStatus.label || "上传中..."}
        </Badge>
      )}

      {uploadStatus?.state === "error" && (
        <Badge
          variant="outline"
          className="h-6 shrink-0 gap-1 border-destructive/40 bg-destructive/15 px-1.5 text-[10px] text-destructive"
        >
          <AlertCircle className="size-3" />
          {uploadStatus.label || "上传失败"}
        </Badge>
      )}

      {hasPendingImage && view && !view.capabilities.supportsImages && (
        <Badge
          variant="outline"
          className="h-6 shrink-0 gap-1 border-amber-500/40 bg-amber-500/15 px-1.5 text-[10px] text-amber-300"
          title="当前运行时不支持原生多模态识图，图片将保存至工作区目录并以路径引用传递给 Agent"
        >
          <ImageOff className="size-3" /> 将以文件传递
        </Badge>
      )}
    </div>
  );
};

const StableComposerTop: FC = () => {
  const { queuedItems, isMutatingQueue, onSteerQueued, onCancelQueued } =
    useContext(QuickComposerContext);

  if (queuedItems.length === 0) return null;

  return (
    <div className="rounded-xl border border-border/80 bg-card/85 px-2.5 py-2 text-xs shadow-xs space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground/90">
          <Clock className="size-3.5 text-primary" />
          <span>持久化排队队列（{queuedItems.length}）</span>
        </span>
        <span className="hidden sm:inline text-[10px]">本轮结束后自动按序执行，支持立即插队</span>
      </div>

      <div className="space-y-1 max-h-32 overflow-y-auto">
        {queuedItems.map((item, idx) => (
          <div
            key={item.id}
            className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2 py-1"
          >
            <Badge
              variant="outline"
              className={
                item.mode === "steer"
                  ? "h-5 shrink-0 px-1.5 text-[10px] border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-300"
                  : "h-5 shrink-0 px-1.5 text-[10px] border-border text-muted-foreground"
              }
            >
              {item.mode === "steer" ? "⚡ 插队" : `#${idx + 1}`}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-foreground/90">
              {item.displayPrompt || item.promptText}
            </span>
            {item.attachmentCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground">
                <Paperclip className="size-3" />
                {item.attachmentCount}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isMutatingQueue}
              title="立即中断当前回复并插队执行本条"
              className="h-6 shrink-0 px-1.5 text-[11px] text-amber-600 dark:text-amber-400 hover:bg-amber-500/15 hover:text-amber-700 dark:hover:text-amber-300"
              onClick={() => {
                haptic("medium");
                onSteerQueued(item.id);
              }}
            >
              <Zap className="size-3" />
              <span className="hidden sm:inline">插队</span>
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={isMutatingQueue}
              title="撤回本条排队指令"
              className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
              onClick={() => {
                haptic("light");
                onCancelQueued(item.id);
              }}
            >
              <X className="size-3" />
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
};

const StableComposerBusyActions: FC = () => {
  const aui = useAui();
  const { isSubmittingBusy, onBusySubmit } = useContext(QuickComposerContext);
  const canQueue = useAuiState(
    (s) => s.composer.text.trim().length > 0 || s.composer.attachments.length > 0,
  );

  const submitWithMode = async (mode: "follow_up" | "steer") => {
    const state = aui.composer().getState();
    const text = state.text.trim();
    const attachmentIds = state.attachments.map((a) => a.id).filter(Boolean);
    if (!text && attachmentIds.length === 0) return;
    haptic(mode === "steer" ? "medium" : "light");
    const ok = await onBusySubmit(mode, text, attachmentIds);
    if (ok) {
      aui.composer().reset();
    }
  };

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={canQueue ? "secondary" : "ghost"}
        disabled={!canQueue || isSubmittingBusy}
        title="加入排队：本轮回复完成后自动执行（输入后直接回车也可排队）"
        className="h-7 shrink-0 gap-1 rounded-full px-2 text-[11px]"
        onClick={() => void submitWithMode("follow_up")}
      >
        <ListPlus className="size-3.5" />
        <span>排队</span>
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!canQueue || isSubmittingBusy}
        title="立即中断当前任务并插队优先执行（ACP cancel + 队头优先）"
        className="h-7 shrink-0 gap-1 rounded-full border-amber-500/40 bg-amber-500/15 px-2 text-[11px] text-amber-600 dark:text-amber-300 hover:bg-amber-500/25 disabled:opacity-45"
        onClick={() => void submitWithMode("steer")}
      >
        <Zap className="size-3.5" />
        <span>插队</span>
      </Button>
    </>
  );
};

const THREAD_COMPONENTS = {
  Welcome: TeleBotWelcome,
  ComposerExtra: StableComposerExtra,
  ComposerTop: StableComposerTop,
  ComposerBusyActions: StableComposerBusyActions,
};

interface PermissionApprovalBannerProps {
  items: PendingPermissionDto[];
  isSubmitting: boolean;
  onRespond: (token: string, choice: { optionId?: string; cancel?: boolean }) => void;
}

const PermissionApprovalBanner: FC<PermissionApprovalBannerProps> = ({
  items,
  isSubmitting,
  onRespond,
}) => {
  if (items.length === 0) return null;

  return (
    <div className="shrink-0 space-y-2">
      {items.map((perm) => (
        <div
          key={perm.token}
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-amber-200">
              <ShieldAlert className="size-4 shrink-0 text-amber-400" />
              <span>工具权限审批：{perm.title}</span>
              <Badge variant="outline" className="text-[10px] border-amber-500/40 text-amber-300">
                {perm.kind}
              </Badge>
            </div>
            <span className="text-[10px] text-muted-foreground">
              也可在对应聊天通道内直接操作
            </span>
          </div>

          {perm.preview && (
            <pre className="max-h-24 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
              {perm.preview}
            </pre>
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
      ))}
    </div>
  );
};

export function TurnReaderView({ sessionId }: { sessionId: string | null }) {
  const qc = useQueryClient();
  const liveStream = useWorkbenchStore((s) => (sessionId ? s.liveStreams[sessionId] : undefined));
  const upsertLiveStream = useWorkbenchStore((s) => s.upsertLiveStream);
  const clearLiveStream = useWorkbenchStore((s) => s.clearLiveStream);
  const pendingPermissionsMap = useWorkbenchStore((s) => s.pendingPermissions);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const removePendingPermission = useWorkbenchStore((s) => s.removePendingPermission);
  const queuedPromptsMap = useWorkbenchStore((s) => s.queuedPrompts);
  const setSessionQueuedPrompts = useWorkbenchStore((s) => s.setSessionQueuedPrompts);
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);
  const clearComposerDraft = useWorkbenchStore((s) => s.clearComposerDraft);
  const busySubmitTriggerRef = useRef<((mode: "follow_up" | "steer") => void) | null>(null);

  const turnsQuery = useSessionTurns(sessionId);
  const stateQuery = useSessionState(sessionId, false);
  const {
    sendPrompt,
    stopTurn,
    updateConfig,
    respondPermission,
    cancelQueuedPrompt,
    steerQueuedPrompt,
  } = useSessionMutations(sessionId);

  const [copiedLatest, setCopiedLatest] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [sendError, setSendError] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState<{
    state: "uploading" | "done" | "error";
    label?: string;
  } | null>(null);
  const [olderTurns, setOlderTurns] = useState<TurnRecordDto[]>([]);
  const [exhaustedEarlier, setExhaustedEarlier] = useState(false);
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0);
  const updateConfigMutateRef = useRef(updateConfig.mutate);
  updateConfigMutateRef.current = updateConfig.mutate;

  // Reset per-session pagination & error state when switching sessions
  useEffect(() => {
    setOlderTurns([]);
    setExhaustedEarlier(false);
    setSendError(null);
    setUploadStatus(null);
  }, [sessionId]);

  // Sync any pending permissions & queued prompts on session mount / switch (in case WS missed an event)
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void api
      .listPermissions(sessionId)
      .then((res) => {
        if (cancelled) return;
        for (const p of res.permissions) {
          upsertPendingPermission(p);
        }
      })
      .catch(() => undefined);
    void api
      .listQueue(sessionId)
      .then((res) => {
        if (cancelled) return;
        setSessionQueuedPrompts(sessionId, res.items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId, upsertPendingPermission, setSessionQueuedPrompts]);

  useEffect(() => {
    if (!liveStream) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [Boolean(liveStream)]);

  // Watchdog: if a live stream receives no WS updates for 15s (e.g. half-open mobile socket),
  // probe the WS and verify backend running state via REST so completed replies never get stuck.
  const lastLiveUpdateRef = useRef<number>(Date.now());
  const liveProgressKey = liveStream
    ? `${liveStream.turnId ?? ""}:${liveStream.phase}:${liveStream.elapsedSec}:${liveStream.thoughtLength}:${liveStream.answerLength}:${liveStream.toolCount}`
    : "";

  useEffect(() => {
    if (liveStream) {
      lastLiveUpdateRef.current = Date.now();
    }
  }, [liveProgressKey, Boolean(liveStream)]);

  useEffect(() => {
    if (!sessionId || !liveStream) return;
    let cancelled = false;
    const watchdog = window.setInterval(() => {
      if (cancelled) return;
      if (Date.now() - lastLiveUpdateRef.current < 15_000) return;
      probeRealtimeConnection(3000);
      void api
        .getSessionState(sessionId, false)
        .then((res) => {
          if (cancelled) return;
          if (!res.view.isTurnRunning) {
            void qc
              .refetchQueries({ queryKey: ["session-turns", sessionId] })
              .finally(() => {
                if (!cancelled) clearLiveStream(sessionId);
              });
            void qc.invalidateQueries({ queryKey: ["sessions"] });
          } else {
            lastLiveUpdateRef.current = Date.now();
          }
        })
        .catch(() => undefined);
    }, 8_000);
    return () => {
      cancelled = true;
      window.clearInterval(watchdog);
    };
  }, [sessionId, Boolean(liveStream), qc, clearLiveStream]);

  const liveElapsedSec = liveStream
    ? Math.max(
        liveStream.elapsedSec,
        Math.floor((nowTick - (liveStream.startedAt ?? nowTick)) / 1000),
      )
    : 0;

  const latestTurns = turnsQuery.data ?? [];
  const allTurns = useMemo(() => {
    if (olderTurns.length === 0) return latestTurns;
    const seen = new Set(latestTurns.map((t) => t.id));
    return [...latestTurns, ...olderTurns.filter((t) => !seen.has(t.id))];
  }, [latestTurns, olderTurns]);

  const view = stateQuery.data;

  const sessionPermissions = useMemo(
    () =>
      sessionId
        ? Object.values(pendingPermissionsMap)
            .filter((p) => p.sessionId === sessionId)
            .sort((a, b) => a.createdAt - b.createdAt)
        : [],
    [pendingPermissionsMap, sessionId],
  );

  const attachmentHandle = useMemo(
    () =>
      sessionId
        ? createTeleBotAttachmentAdapter(sessionId, {
            onStatus: (st) => {
              setUploadStatus(st);
              if (st?.state === "error" && st.label) {
                setSendError(st.label);
              }
            },
          })
        : null,
    [sessionId],
  );

  const queuedItems = useMemo(
    () => (sessionId ? queuedPromptsMap[sessionId] ?? [] : []),
    [queuedPromptsMap, sessionId],
  );

  const messages = useMemo<ThreadMessageLike[]>(() => {
    if (!sessionId) return [];
    // listTurns returns newest first; render chronological oldest -> newest
    const ordered = [...allTurns]
      .filter((t) => !(liveStream?.turnId && t.id === liveStream.turnId))
      .reverse();
    const list: ThreadMessageLike[] = [];
    for (const t of ordered) {
      list.push(...turnToMessages(t, sessionId));
    }

    if (liveStream) {
      const liveAttachments = liveStream.attachments ?? [];
      if (liveStream.userPrompt || liveAttachments.length > 0) {
        list.push({
          id: `live-${liveStream.sessionId}-user`,
          role: "user",
          content: liveStream.userPrompt ? [{ type: "text", text: liveStream.userPrompt }] : [],
          ...(liveAttachments.length > 0
            ? { attachments: toCompleteAttachments(sessionId, liveAttachments) }
            : {}),
        });
      }
      list.push({
        id: `live-${liveStream.sessionId}-assistant`,
        role: "assistant",
        status: { type: "running" },
        content: buildAssistantContent({
          sessionId,
          thoughtText: liveStream.thoughtText,
          tools: liveStream.tools ?? [],
          answerMarkdown: liveStream.answerMarkdown || liveStream.answerPreview,
          outputImages: liveStream.outputImages,
          segments: liveStream.segments,
          isStreaming: true,
        }),
      });
    }

    return list;
  }, [sessionId, allTurns, liveStream]);

  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!sessionId) return;
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();

      const completeAttachments = message.attachments ?? [];
      const attachmentIds = completeAttachments.map((a) => a.id).filter(Boolean);
      const attachmentDtos: TurnAttachmentDto[] = completeAttachments.map((a) => {
        const cached = attachmentHandle?.getUploadedByServerId(a.id);
        if (cached) return cached;
        return {
          id: a.id,
          kind: a.type === "image" ? "image" : "file",
          name: a.name,
          mimeType: a.contentType || "application/octet-stream",
          size: 0,
          relPath: "",
        };
      });

      if (!text && attachmentIds.length === 0) return;

      const displayPrompt =
        text ||
        (attachmentDtos.some((a) => a.kind === "image") ? "请查看附图" : "请查看附件");

      const wasRunning = Boolean(useWorkbenchStore.getState().liveStreams[sessionId]);
      const requestId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      setSendError(null);
      haptic("light");
      clearComposerDraft(sessionId);
      probeRealtimeConnection(3000);

      if (!wasRunning) {
        setScrollToBottomSignal((n) => n + 1);
        upsertLiveStream({
          sessionId,
          userPrompt: displayPrompt,
          attachments: attachmentDtos.length > 0 ? attachmentDtos : undefined,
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
      }

      try {
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          requestId,
          whenBusy: "follow_up",
        });
        if (res.queued && !wasRunning) {
          clearLiveStream(sessionId);
        }
      } catch (err) {
        if (!wasRunning) {
          clearLiveStream(sessionId);
        }
        const msg = err instanceof Error ? err.message : "发送失败，请重试";
        setSendError(msg);
      }
    },
    [sessionId, attachmentHandle, upsertLiveStream, clearLiveStream, clearComposerDraft, sendPrompt],
  );

  const handleBusySubmit = useCallback(
    async (mode: PromptBusyModeDto, text: string, attachmentIds: string[]): Promise<boolean> => {
      if (!sessionId) return false;
      const requestId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setSendError(null);
      try {
        const res = await sendPrompt.mutateAsync({
          prompt: text,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          requestId,
          whenBusy: mode,
        });
        clearComposerDraft(sessionId);
        if (res.queued && res.item) {
          const prev = useWorkbenchStore.getState().queuedPrompts[sessionId] ?? [];
          if (!prev.some((i) => i.id === res.item!.id)) {
            setSessionQueuedPrompts(
              sessionId,
              mode === "steer" ? [res.item, ...prev] : [...prev, res.item],
            );
          }
        }
        return true;
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "加入队列失败，请重试");
        return false;
      }
    },
    [sessionId, sendPrompt, clearComposerDraft, setSessionQueuedPrompts],
  );

  const handleSteerQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void steerQueuedPrompt
        .mutateAsync(queueId)
        .then((res) => {
          setSessionQueuedPrompts(sessionId, res.items);
        })
        .catch((err) => {
          setSendError(err instanceof Error ? err.message : "插队失败，请重试");
        });
    },
    [sessionId, steerQueuedPrompt, setSessionQueuedPrompts],
  );

  const handleCancelQueued = useCallback(
    (queueId: string) => {
      if (!sessionId) return;
      setSendError(null);
      void cancelQueuedPrompt
        .mutateAsync(queueId)
        .then((res) => {
          setSessionQueuedPrompts(sessionId, res.items);
        })
        .catch((err) => {
          setSendError(err instanceof Error ? err.message : "撤回排队指令失败");
        });
    },
    [sessionId, cancelQueuedPrompt, setSessionQueuedPrompts],
  );

  const onCancel = useCallback(async () => {
    if (!sessionId) return;
    haptic("medium");
    await stopTurn.mutateAsync();
  }, [sessionId, stopTurn]);

  const hasEarlier = !exhaustedEarlier && latestTurns.length >= PAGE_SIZE;

  const onLoadEarlier = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.listTurns(sessionId, {
      limit: PAGE_SIZE,
      offset: allTurns.length,
    });
    if (res.turns.length < PAGE_SIZE) {
      setExhaustedEarlier(true);
    }
    if (res.turns.length > 0) {
      setOlderTurns((prev) => {
        const seen = new Set(prev.map((t) => t.id));
        return [...prev, ...res.turns.filter((t) => !seen.has(t.id))];
      });
    }
  }, [sessionId, allTurns.length]);

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: Boolean(liveStream),
    hasEarlier,
    onLoadEarlier,
    convertMessage: (m) => m,
    onNew,
    onCancel,
    adapters: attachmentHandle ? { attachments: attachmentHandle.adapter } : undefined,
  });

  const handleQuickUpdateConfig = useCallback(
    (payload: {
      configId?: string;
      value?: string | boolean;
      approvalMode?: ApprovalModeDto;
    }) => {
      updateConfigMutateRef.current(payload);
    },
    [],
  );

  const quickComposerValue = useMemo<QuickComposerContextValue>(
    () => ({
      view,
      isUpdating: updateConfig.isPending,
      isSubmittingBusy: sendPrompt.isPending,
      isMutatingQueue: cancelQueuedPrompt.isPending || steerQueuedPrompt.isPending,
      uploadStatus,
      queuedItems,
      onUpdateConfig: handleQuickUpdateConfig,
      onBusySubmit: handleBusySubmit,
      onSteerQueued: handleSteerQueued,
      onCancelQueued: handleCancelQueued,
    }),
    [
      view,
      updateConfig.isPending,
      sendPrompt.isPending,
      cancelQueuedPrompt.isPending,
      steerQueuedPrompt.isPending,
      uploadStatus,
      queuedItems,
      handleQuickUpdateConfig,
      handleBusySubmit,
      handleSteerQueued,
      handleCancelQueued,
    ],
  );

  const handleComposerTextChange = useCallback(
    (text: string) => {
      if (!sessionId) return;
      setComposerDraft(sessionId, text);
    },
    [sessionId, setComposerDraft],
  );

  const handleBusyEnter = useCallback((mode: "follow_up" | "steer") => {
    busySubmitTriggerRef.current?.(mode);
  }, []);

  if (!sessionId) {
    return (
      <Card className="h-full flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
        请在左侧或「会话」页选择一个隔离会话，或创建新会话开始对话。
      </Card>
    );
  }

  const latestAnswer = liveStream?.answerMarkdown || allTurns[0]?.answerMarkdown || "";

  return (
    <div className="flex flex-col h-full min-h-0 gap-2">
      {/* Slim status strip */}
      <div className="shrink-0 flex items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-2.5 sm:px-3 py-1">
        <div className="flex min-w-0 items-center gap-1.5 text-xs overflow-hidden">
          {view && (
            <>
              <Badge variant="secondary" className="hidden sm:inline-flex shrink-0">
                {view.meta.modelLabel}
              </Badge>
              {view.meta.thinkingLabel !== "—" && (
                <Badge variant="outline" className="hidden sm:inline-flex shrink-0">
                  {view.meta.thinkingLabel}
                </Badge>
              )}
            </>
          )}
          <span className="text-[11px] text-muted-foreground shrink-0">{allTurns.length} 轮记录</span>
          {liveStream && (
            <Badge
              variant="outline"
              className="gap-1 shrink-0 border-primary/40 bg-primary/15 text-primary"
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
            className="h-6 sm:h-7 shrink-0 px-2 text-[11px] sm:text-xs"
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

      {/* Dismissible send error alert */}
      {sendError && (
        <div className="shrink-0 flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{sendError}</span>
          </span>
          <Button
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 text-destructive"
            onClick={() => setSendError(null)}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      )}

      {/* Inline Tool Permission Approval Cards */}
      <PermissionApprovalBanner
        items={sessionPermissions}
        isSubmitting={respondPermission.isPending}
        onRespond={(token, choice) => {
          void respondPermission
            .mutateAsync({ token, ...choice })
            .then(() => removePendingPermission(token))
            .catch((err) => {
              setSendError(err instanceof Error ? err.message : "审批提交失败");
            });
        }}
      />

      {/* assistant-ui Thread */}
      <Card className="flex-1 min-h-0 overflow-hidden py-0">
        <QuickComposerContext.Provider value={quickComposerValue}>
          <AssistantRuntimeProvider runtime={runtime}>
            <ComposerDraftBridge
              sessionId={sessionId}
              busySubmitTriggerRef={busySubmitTriggerRef}
            />
            <Thread
              components={THREAD_COMPONENTS}
              autoFocus={false}
              scrollerKey={sessionId}
              scrollToBottomSignal={scrollToBottomSignal}
              onComposerTextChange={handleComposerTextChange}
              onBusyEnter={handleBusyEnter}
            />
          </AssistantRuntimeProvider>
        </QuickComposerContext.Provider>
      </Card>
    </div>
  );
}
