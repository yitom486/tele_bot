import { formatToolActivity, summarizeTools } from "@shared/tool-activity";
import { projectInvocation } from "@shared/project-config";
import { useContext, useEffect, useRef, type FC, type MutableRefObject } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { AlertCircle, ImageOff, ListPlus, Loader2, Sparkles, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ModelPicker } from "@/components/ModelPicker";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PendingQuestionCard } from "@/components/turn-reader/PendingQuestionCard";
import { QueueStrip } from "@/components/turn-reader/QueueStrip";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { SlashCommandMenu } from "@/components/turn-reader/SlashCommandMenu";
import { TeleBotToolCard } from "@/components/turn-reader/TeleBotToolCard";
import { ComposerVoiceButton, VoiceRecordingBar } from "@/components/turn-reader/VoiceRecorderUI";
import { toCreateAttachment } from "@/lib/attachment-adapter";
import { haptic } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { ApprovalModeDto, TurnAttachmentDto } from "@shared/contracts";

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

export const TeleBotWelcome: FC = () => (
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
export const ComposerDraftBridge: FC<{
  sessionId: string;
  busySubmitTriggerRef: MutableRefObject<((mode: "follow_up" | "steer") => void) | null>;
  onHydrateAttachment?: (attachment: TurnAttachmentDto) => void;
}> = ({ sessionId, busySubmitTriggerRef, onHydrateAttachment }) => {
  const aui = useAui();
  const { onBusySubmit, resolveServerAttachmentId, isSubmittingBusy, isMutatingQueue } = useContext(QuickComposerContext);
  const pendingDraft = useWorkbenchStore((s) => s.pendingComposerDraft);
  const setPendingDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);
  const removeComposerAttachment = useWorkbenchStore((s) => s.removeComposerAttachment);
  const composerAttachmentsState = useAuiState((s) => s.composer.attachments);

  const auiRef = useRef(aui);
  auiRef.current = aui;
  const resolveServerIdRef = useRef(resolveServerAttachmentId);
  resolveServerIdRef.current = resolveServerAttachmentId;
  const onHydrateAttachmentRef = useRef(onHydrateAttachment);
  onHydrateAttachmentRef.current = onHydrateAttachment;
  const hydratedSessionRef = useRef<string | null>(null);

  // Hydrate saved text + uploaded attachment drafts whenever the active session mounts or changes
  useEffect(() => {
    let cancelled = false;
    hydratedSessionRef.current = null;

    const saved = useWorkbenchStore.getState().composerDrafts[sessionId] ?? "";
    if (auiRef.current.composer().getState().text !== saved) {
      auiRef.current.composer().setText(saved);
    }

    void (async () => {
      try {
        await auiRef.current.composer().clearAttachments();
      } catch {
        // ignore clear errors if runtime is already unmounting
      }
      if (cancelled) return;

      const savedAttachments =
        useWorkbenchStore.getState().composerAttachments[sessionId] ?? [];
      for (const att of savedAttachments) {
        if (cancelled) return;
        onHydrateAttachmentRef.current?.(att);
        const alreadyPresent = auiRef.current
          .composer()
          .getState()
          .attachments.some((a) => a.id === att.id);
        if (!alreadyPresent) {
          try {
            await auiRef.current
              .composer()
              .addAttachment(toCreateAttachment(sessionId, att));
          } catch {
            // ignore rejected or unmounted hydration
          }
        }
      }
      if (!cancelled) {
        hydratedSessionRef.current = sessionId;
      }
    })();

    return () => {
      cancelled = true;
      hydratedSessionRef.current = null;
    };
  }, [sessionId]);

  // Keep persisted attachment drafts in sync when the user removes a hydrated attachment tile
  useEffect(() => {
    if (hydratedSessionRef.current !== sessionId) return;
    const stored = useWorkbenchStore.getState().composerAttachments[sessionId];
    if (!stored || stored.length === 0) return;
    const liveServerIds = new Set(
      composerAttachmentsState.map((a) => resolveServerIdRef.current(a.id)),
    );
    for (const att of stored) {
      if (!liveServerIds.has(att.id)) {
        removeComposerAttachment(sessionId, att.id);
      }
    }
  }, [composerAttachmentsState, removeComposerAttachment, sessionId]);

  const submittingBusyRef = useRef(false);

  // Buttons and keyboard share one synchronous lock and the same rollback.
  useEffect(() => {
    busySubmitTriggerRef.current = (mode) => {
      if (submittingBusyRef.current || isSubmittingBusy || isMutatingQueue) return;
      const composer = auiRef.current.composer();
      const { text, attachments } = composer.getState();
      const ids = attachments.map((a) => resolveServerIdRef.current(a.id));
      if (!text.trim() && ids.length === 0) return;
      if (attachments.some((a) => a.status?.type === "running" || a.status?.type === "incomplete")) return;

      const store = useWorkbenchStore.getState();
      const uploaded = (store.composerAttachments[sessionId] ?? []).filter((a) => ids.includes(a.id));
      submittingBusyRef.current = true;
      haptic(mode === "steer" ? "medium" : "light");
      store.clearComposerDraft(sessionId);
      store.clearComposerAttachments(sessionId);
      void composer.reset();
      void onBusySubmit(projectInvocation(text) ? "follow_up" : mode, text.trim(), ids)
        .then(async (ok) => {
          if (ok) return;
          // Keep edits made while the request was in flight, even after a tab switch.
          const active = () => hydratedSessionRef.current === sessionId;
          const newer = active()
            ? auiRef.current.composer().getState().text
            : useWorkbenchStore.getState().composerDrafts[sessionId];
          const restored = [text, newer].filter(Boolean).join("\n");
          store.setComposerDraft(sessionId, restored);
          if (active()) auiRef.current.composer().setText(restored);
          for (const att of uploaded) {
            if (active()) {
              onHydrateAttachmentRef.current?.(att);
              await auiRef.current.composer().addAttachment(toCreateAttachment(sessionId, att))
                .catch(() => undefined);
            }
            store.addComposerAttachment(sessionId, att);
          }
        })
        .finally(() => {
          submittingBusyRef.current = false;
        });
    };
    return () => {
      busySubmitTriggerRef.current = null;
    };
  }, [busySubmitTriggerRef, isSubmittingBusy, isMutatingQueue, onBusySubmit, sessionId]);

  // Consume external snippet drafts (e.g. "引用到对话" or voice dictation into composer)
  useEffect(() => {
    if (!pendingDraft) return;
    try {
      const current = auiRef.current.composer().getState().text;
      const merged = current.trim() ? `${current.trimEnd()}\n${pendingDraft}` : pendingDraft;
      auiRef.current.composer().setText(merged);
      setComposerDraft(sessionId, merged);
      // Smoothly return focus and caret to the composer input box so users can edit or send immediately
      window.requestAnimationFrame(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>(".aui-composer-input");
        if (textarea) {
          textarea.focus();
          const end = textarea.value.length;
          try {
            textarea.setSelectionRange(end, end);
          } catch {
            // ignore on non-selectable inputs
          }
        }
      });
    } finally {
      setPendingDraft(null);
    }
  }, [pendingDraft, sessionId, setComposerDraft, setPendingDraft]);

  return null;
};

export const StableComposerExtra: FC = () => {
  const { view, isUpdating, onUpdateConfig } = useContext(QuickComposerContext);
  const hasPendingImage = useAuiState((s) =>
    s.composer.attachments.some((a) => a.type === "image"),
  );

  if (!view) return null;

  const modelOpt = view?.meta.modelOption;
  const thinkingOpt = view?.meta.thinkingOption;
  const approvalMode = view?.record.approvalMode;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {modelOpt?.options?.length ? (
        <ModelPicker
          options={modelOpt.options}
          value={String(modelOpt.currentValue ?? "")}
          label={view?.meta.modelLabel ?? ""}
          disabled={isUpdating}
          variant="compact"
          side="top"
          align="start"
          sideOffset={8}
          onValueChange={(val) => {
            onUpdateConfig({ configId: modelOpt.configId, value: val });
          }}
        />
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
          <SelectContent side="top" align="start" sideOffset={8}>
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

export const StableComposerBusyActions: FC = () => {
  const { view, isSubmittingBusy, isMutatingQueue, submitBusyDraft } = useContext(QuickComposerContext);
  const canQueue = useAuiState(
    (s) => s.composer.text.trim().length > 0 || s.composer.attachments.length > 0,
  );
  const hasUploadingAttachment = useAuiState((s) =>
    s.composer.attachments.some((a) => a.status?.type === "running"),
  );
  const supportsNativeSteer = Boolean(view?.capabilities.supportsNativeSteer);
  const projectCommand = useAuiState(s => !!projectInvocation(s.composer.text));
  const hasFailedAttachment = useAuiState((s) =>
    s.composer.attachments.some((a) => a.status?.type === "incomplete"),
  );
  const disabled = !canQueue || isSubmittingBusy || isMutatingQueue || hasUploadingAttachment || hasFailedAttachment;

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={canQueue ? "secondary" : "ghost"}
        disabled={disabled}
        title={
          hasUploadingAttachment
            ? "附件正在上传，请等待上传完成后排队"
            : "加入排队：本轮回复完成后自动执行（输入后直接回车也可排队）"
        }
        className="h-7 shrink-0 gap-1 rounded-full px-2 text-[11px]"
        onClick={() => submitBusyDraft("follow_up")}
      >
        {hasUploadingAttachment ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <ListPlus className="size-3.5" />
        )}
        <span>{hasUploadingAttachment ? "上传中" : "排队"}</span>
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || projectCommand}
        title={
          projectCommand ? "项目命令需要独立执行，请排队" : hasUploadingAttachment
            ? "附件正在上传，请等待上传完成后插队"
            : supportsNativeSteer
              ? "原地插队：向当前运行中的任务直接注入纠偏指令（不中断本轮）"
              : "中断插队：立即中断当前任务并优先执行本条指令（ACP cancel + 队头优先）"
        }
        className="h-7 shrink-0 gap-1 rounded-full border-amber-500/40 bg-amber-500/15 px-2 text-[11px] text-amber-600 dark:text-amber-300 hover:bg-amber-500/25 disabled:opacity-45"
        onClick={() => submitBusyDraft("steer")}
      >
        <Zap className="size-3.5" />
        <span>
          <span className="hidden sm:inline">{supportsNativeSteer ? "原地" : "中断"}</span>插队
        </span>
      </Button>
    </>
  );
};

export const StableLiveTurnIndicator: FC = () => {
  const { sessionId } = useContext(QuickComposerContext);
  const phase = useWorkbenchStore((s) =>
    sessionId ? s.liveStreams[sessionId]?.phase : undefined,
  );
  const activity = useWorkbenchStore((s) => {
    const stream = sessionId ? s.liveStreams[sessionId] : undefined;
    if (!stream?.tools?.length) return stream?.toolCount ? `已调用 ${stream.toolCount} 项` : "";
    return formatToolActivity(summarizeTools(stream.tools));
  });
  const phaseLabel = phase === "answering" ? "正在生成回答" : phase === "tooling" ? "处理中" : "正在思考规划";
  const label = activity
    ? phase === "tooling" ? activity : `${phaseLabel} · ${activity}`
    : `${phaseLabel}…`;

  return (
    <div
      data-slot="tele-live-turn-indicator"
      role="status"
      aria-live="polite"
      className="mt-2 inline-flex max-w-full items-center gap-2 rounded-2xl border border-primary/20 bg-primary/[0.05] px-2.5 py-1 text-xs text-muted-foreground"
    >
      {phase === "tooling" ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
      ) : (
        <Sparkles className="size-3.5 shrink-0 animate-pulse text-primary motion-reduce:animate-none" />
      )}
      <span className="min-w-0 whitespace-normal font-medium tabular-nums text-foreground/80">{label}</span>
    </div>
  );
};

export const StableComposerTop: FC = () => {
  const { uploadStatus } = useContext(QuickComposerContext);
  const count = useAuiState((s) => s.composer.attachments.filter((a) => a.status?.type === "running").length);
  return (
    <>
      <PendingQuestionCard />
      <QueueStrip />
      <SlashCommandMenu />
      <VoiceRecordingBar />
      {uploadStatus && uploadStatus.state !== "done" && (
        <Badge variant="outline" role="status"
          className="h-auto max-w-full gap-1 whitespace-normal break-all px-2 py-1 text-xs text-primary data-[error=true]:text-destructive"
          data-error={uploadStatus.state === "error"}>
          {uploadStatus.state === "error" ? <AlertCircle className="size-3 shrink-0" /> : <Loader2 className="size-3 shrink-0 animate-spin" />}
          {uploadStatus.label}{count > 1 ? ` · 另有 ${count - 1} 个等待` : ""}
        </Badge>
      )}
    </>
  );
};

export const THREAD_COMPONENTS = {
  Welcome: TeleBotWelcome,
  Indicator: StableLiveTurnIndicator,
  ToolFallback: TeleBotToolCard,
  ComposerExtra: StableComposerExtra,
  ComposerTop: StableComposerTop,
  ComposerBusyActions: StableComposerBusyActions,
  ComposerVoiceAction: ComposerVoiceButton,
};
