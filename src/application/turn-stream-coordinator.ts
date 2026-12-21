import type {
  NormalizedAgentEvent,
  SessionRuntimeSnapshot,
  TurnRecord,
  TurnSnapshot,
} from "../domain/models";
import type { SessionRepositoryPort, TurnChannelDeliveryPort } from "../ports/outbound";
import type {
  LiveStreamDeltaDto,
  ToolTraceItemDto,
  TurnAttachmentDto,
  TurnNoticeDto,
  TurnOutputImageDto,
  TurnPhaseDto,
  TurnSegmentDeltaDto,
  TurnSegmentDto,
} from "../shared/contracts";

export interface TurnStreamCoordinatorDeps {
  turnId?: string;
  startedAt?: number;
  view: SessionRuntimeSnapshot;
  userPrompt?: string;
  attachments?: TurnAttachmentDto[];
  repo?: SessionRepositoryPort;
  maxSavedTurnsPerSession?: number;
  /** Throttle interval (ms) for durable in-progress SQLite snapshots; <= 0 disables. Default 1500ms. */
  persistWithinMs?: number;
  saveOutputImage?: (img: {
    mimeType: string;
    data: string;
    index: number;
  }) => Promise<TurnOutputImageDto | null>;
  onLiveDelta?: (payload: LiveStreamDeltaDto) => void;
  onTurnFinished?: (turn: TurnRecord | null) => void;
  delivery?: TurnChannelDeliveryPort;
  thinkingTickMs?: number;
}

/**
 * Channel-agnostic turn event aggregator:
 * - Maintains append-only chronological segments (`thought`, `text`, `tool`, `image`)
 * - Emits synchronous 0ms live deltas for WebSocket / Mini App consumers
 * - Drives optional periodic thinking ticks and channel delivery callbacks
 * - Performs deferred progress commits to SQLite during streaming so crashes keep partial output
 * - Persists completed/stopped/errored TurnRecord rows to SQLite
 */
export class TurnStreamCoordinator {
  readonly turnId: string;
  private readonly startedAt: number;
  private thoughtText = "";
  private answerMarkdown = "";
  private readonly tools: ToolTraceItemDto[] = [];
  private readonly toolIndex = new Map<string, number>();
  private plan: Array<{ content: string; status: string; priority?: string }> = [];
  private liveNotice?: TurnNoticeDto;
  private proposedPlan?: string;
  private readonly imageOutputs: Array<{ mimeType: string; data: string }> = [];
  private readonly savedOutputImages: TurnOutputImageDto[] = [];
  private readonly pendingImageSaves: Array<Promise<void>> = [];
  private readonly segments: TurnSegmentDto[] = [];
  private readonly segmentToolIds = new Set<string>();
  private segmentSeq = 0;
  private pendingMessage: {
    messageId?: string;
    committedAnswerLength: number;
    segmentId?: string;
    receivedDelta: boolean;
  } | null = null;
  private activeTextSegmentMessageId?: string;
  private forceNewTextSegment = false;
  private readonly completedMessageIds = new Set<string>();
  private phase: TurnPhaseDto = "thinking";
  private cancelledByUser = false;
  private finished = false;
  private broadcastSuppressed = false;
  private thinkingTickTimer: ReturnType<typeof setInterval> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirtyForPersist = false;

  constructor(private readonly deps: TurnStreamCoordinatorDeps) {
    this.turnId = deps.turnId ?? crypto.randomUUID();
    this.startedAt = deps.startedAt ?? Date.now();
  }

  start(): void {
    this.emitLiveDelta();
    this.deps.delivery?.onStart?.(this.buildSnapshot(this.phase));
    this.startThinkingTickTimer();
  }

  setBroadcastSuppressed(suppressed: boolean): void {
    this.broadcastSuppressed = suppressed;
  }

  emitSnapshotNow(): void {
    if (this.finished) return;
    this.emitLiveDelta();
    if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
  }

  flushPersistNow(): void {
    if (this.finished || !this.deps.repo) return;
    this.stopPersistTimer();
    this.dirtyForPersist = false;
    this.persistSnapshot(this.phase);
  }

  disposeWithoutFinish(): void {
    if (this.finished) return;
    this.flushPersistNow();
    this.finished = true;
    this.stopThinkingTickTimer();
    this.stopPersistTimer();
    this.deps.delivery?.onDispose?.();
  }

  markCancelledByUser(): void {
    this.cancelledByUser = true;
  }

  private startThinkingTickTimer(): void {
    if (this.finished || this.thinkingTickTimer || !this.deps.delivery?.onTick) return;
    const tickMs = this.deps.thinkingTickMs ?? 2000;
    if (tickMs <= 0) return;
    this.thinkingTickTimer = setInterval(() => {
      if (this.finished || this.phase === "answering") {
        this.stopThinkingTickTimer();
        return;
      }
      this.deps.delivery?.onTick?.(this.buildSnapshot(this.phase));
    }, tickMs);
    this.thinkingTickTimer.unref?.();
  }

  private stopThinkingTickTimer(): void {
    if (this.thinkingTickTimer) {
      clearInterval(this.thinkingTickTimer);
      this.thinkingTickTimer = null;
    }
  }

  private stopPersistTimer(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
  }

  private scheduleDeferredPersist(): void {
    if (this.finished || !this.deps.repo) return;
    const persistMs = this.deps.persistWithinMs ?? 1500;
    if (persistMs <= 0) return;
    this.dirtyForPersist = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (this.finished || !this.dirtyForPersist || !this.deps.repo) return;
      this.dirtyForPersist = false;
      this.persistSnapshot(this.phase);
    }, persistMs);
    this.persistTimer.unref?.();
  }

  private persistSnapshot(phase: TurnPhaseDto, errorMessage?: string): TurnRecord | null {
    if (!this.deps.repo) return null;
    return this.deps.repo.saveTurnRecord(this.snapshotInput(phase, errorMessage), this.deps.maxSavedTurnsPerSession ?? 100);
  }

  snapshotInput(phase = this.phase, errorMessage?: string) {
    const snapshot = this.buildSnapshot(phase, errorMessage);
    return {
      id: this.turnId,
      sessionId: this.deps.view.record.id,
      userPrompt: this.deps.userPrompt ?? "",
      answerMarkdown: snapshot.answerMarkdown,
      thoughtText: snapshot.thoughtText,
      tools: snapshot.tools,
      plan: snapshot.plan,
      attachments: snapshot.attachments,
      outputImages: snapshot.outputImages,
      segments: snapshot.segments,
      modelLabel: snapshot.modelLabel,
      thinkingLabel: snapshot.thinkingLabel,
      modeLabel: snapshot.modeLabel,
      phase: snapshot.phase,
      elapsedSec: snapshot.elapsedSec,
      errorMessage: snapshot.errorMessage ?? null,
    };
  }

  private appendTextSegment(
    kind: "thought" | "text",
    text: string,
    forceNew = false,
  ): TurnSegmentDeltaDto | undefined {
    if (!text) return undefined;
    const last = this.segments[this.segments.length - 1];
    if (!forceNew && last && last.type === kind) {
      last.text += text;
      return { index: this.segments.length - 1, id: last.id, type: kind, delta: text };
    }
    this.segmentSeq += 1;
    const id = `seg-${kind}-${this.segmentSeq}`;
    this.segments.push({ type: kind, id, text });
    return { index: this.segments.length - 1, id, type: kind, delta: text };
  }

  private appendAssistantText(text: string, messageId?: string): void {
    if (!text) return;
    const prevSeg = this.segments[this.segments.length - 1];
    const messageChanged =
      Boolean(messageId) &&
      Boolean(this.activeTextSegmentMessageId) &&
      messageId !== this.activeTextSegmentMessageId;
    const shouldStartNewSegment = this.forceNewTextSegment || messageChanged;

    if (!this.pendingMessage || (messageId && this.pendingMessage.messageId !== messageId)) {
      this.pendingMessage = {
        ...(messageId ? { messageId } : {}),
        committedAnswerLength: this.answerMarkdown.length,
        receivedDelta: false,
      };
    }

    const needsParagraphBreak =
      this.answerMarkdown.length > 0 &&
      (shouldStartNewSegment || (prevSeg !== undefined && prevSeg.type !== "text")) &&
      !/\n\s*\n$/.test(this.answerMarkdown) &&
      !/^\s*\n/.test(text);
    const answerDelta = needsParagraphBreak ? `\n\n${text}` : text;
    this.answerMarkdown += answerDelta;
    const segmentDelta = this.appendTextSegment("text", text, shouldStartNewSegment);
    this.forceNewTextSegment = false;
    this.activeTextSegmentMessageId = messageId;
    if (this.pendingMessage) {
      this.pendingMessage.receivedDelta = true;
      if (segmentDelta) {
        this.pendingMessage.segmentId = segmentDelta.id;
      }
    }
    this.phase = "answering";
    this.stopThinkingTickTimer();
    this.scheduleDeferredPersist();
    this.emitLiveDelta({ answerDelta, segmentDelta });
    if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
  }

  private rollbackPendingMessage(): boolean {
    const pending = this.pendingMessage;
    if (!pending) return false;
    const hadText =
      pending.receivedDelta ||
      this.answerMarkdown.length > pending.committedAnswerLength ||
      Boolean(pending.segmentId);
    this.pendingMessage = null;
    this.activeTextSegmentMessageId = undefined;
    this.forceNewTextSegment = this.segments.length > 0;
    if (!hadText) return false;

    this.answerMarkdown = this.answerMarkdown.slice(0, pending.committedAnswerLength);
    if (pending.segmentId) {
      const idx = this.segments.findIndex(
        (seg) => seg.type === "text" && seg.id === pending.segmentId,
      );
      if (idx !== -1) {
        this.segments.splice(idx, 1);
      }
    }
    if (this.phase === "answering") {
      this.phase = "thinking";
      this.startThinkingTickTimer();
    }
    return true;
  }

  private ensureToolSegment(toolCallId: string): void {
    if (this.segmentToolIds.has(toolCallId)) return;
    this.segmentToolIds.add(toolCallId);
    this.segments.push({ type: "tool", id: `seg-tool-${toolCallId}`, toolCallId });
  }

  onAutoApproved(info: { id?: string; title?: string; kind?: string; optionId: string }): void {
    if (this.finished) return;
    const id = info.id || `auto-${this.tools.length + 1}`;
    const existingIdx = this.toolIndex.get(id);
    if (existingIdx !== undefined) {
      this.tools[existingIdx].approvalNote = "⚡ 自动放行";
    } else {
      this.toolIndex.set(id, this.tools.length);
      this.tools.push({
        id,
        title: info.title ?? "Tool",
        kind: info.kind,
        status: "in_progress",
        approvalNote: "⚡ 自动放行",
      });
    }
    this.ensureToolSegment(id);
    this.phase = "tooling";
    this.startThinkingTickTimer();
    this.scheduleDeferredPersist();
    this.emitLiveDelta();
    if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
  }

  onEvent(event: NormalizedAgentEvent): void {
    if (this.finished) return;

    switch (event.type) {
      case "thought_delta": {
        this.thoughtText += event.text;
        const segmentDelta = this.appendTextSegment("thought", event.text);
        this.phase = "thinking";
        this.startThinkingTickTimer();
        this.scheduleDeferredPersist();
        this.emitLiveDelta({ thoughtDelta: event.text, segmentDelta });
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "message_delta": {
        this.appendAssistantText(event.text, event.messageId);
        break;
      }

      case "message_item": {
        if (event.phase === "started") {
          this.forceNewTextSegment = this.segments.length > 0;
          this.pendingMessage = {
            messageId: event.messageId,
            committedAnswerLength: this.answerMarkdown.length,
            receivedDelta: false,
          };
          break;
        }
        // phase === "completed"
        const alreadyStreamed =
          this.pendingMessage?.messageId === event.messageId && this.pendingMessage.receivedDelta;
        if (!alreadyStreamed && !this.completedMessageIds.has(event.messageId) && event.text) {
          this.appendAssistantText(event.text, event.messageId);
        }
        this.completedMessageIds.add(event.messageId);
        if (!this.pendingMessage || this.pendingMessage.messageId === event.messageId) {
          this.pendingMessage = null;
        }
        this.activeTextSegmentMessageId = undefined;
        this.forceNewTextSegment = this.segments.length > 0;
        break;
      }

      case "image_output": {
        const index = this.imageOutputs.length + 1;
        this.imageOutputs.push({ mimeType: event.mimeType, data: event.data });
        if (this.deps.saveOutputImage) {
          const p = this.deps
            .saveOutputImage({ mimeType: event.mimeType, data: event.data, index })
            .then((saved) => {
              if (saved) {
                this.savedOutputImages.push(saved);
                this.segments.push({ type: "image", id: `seg-img-${saved.id}`, image: saved });
                this.scheduleDeferredPersist();
                this.emitLiveDelta();
              }
            })
            .catch(() => undefined);
          this.pendingImageSaves.push(p);
        }
        break;
      }

      case "tool_call": {
        const idx = this.toolIndex.get(event.toolCallId);
        if (idx === undefined) {
          this.toolIndex.set(event.toolCallId, this.tools.length);
          this.tools.push({
            id: event.toolCallId,
            title: event.title,
            kind: event.kind,
            status: event.status,
            ...(event.detail ? { detail: event.detail } : {}),
            ...(event.command ? { command: event.command } : {}),
            ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
            ...(event.filePath ? { filePath: event.filePath } : {}),
            ...(event.diffPreview ? { diffPreview: event.diffPreview } : {}),
            ...(event.opsCard ? { opsCard: event.opsCard } : {}),
          });
        } else {
          this.tools[idx].title = event.title || this.tools[idx].title;
          this.tools[idx].kind = event.kind ?? this.tools[idx].kind;
          this.tools[idx].status = event.status;
          if (event.detail && !this.tools[idx].detail) {
            this.tools[idx].detail = event.detail;
          }
          if (event.command) this.tools[idx].command = event.command;
          if (event.exitCode !== undefined) this.tools[idx].exitCode = event.exitCode;
          if (event.filePath) this.tools[idx].filePath = event.filePath;
          if (event.diffPreview) this.tools[idx].diffPreview = event.diffPreview;
          if (event.opsCard) this.tools[idx].opsCard = event.opsCard;
        }
        if (this.pendingMessage && !this.pendingMessage.messageId) {
          this.pendingMessage = null;
          this.activeTextSegmentMessageId = undefined;
        }
        this.ensureToolSegment(event.toolCallId);
        this.phase = "tooling";
        this.startThinkingTickTimer();
        this.scheduleDeferredPersist();
        this.emitLiveDelta();
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "tool_call_update": {
        const idx = this.toolIndex.get(event.toolCallId);
        if (idx === undefined) {
          this.toolIndex.set(event.toolCallId, this.tools.length);
          const initialDetail = event.detail ?? event.detailDelta?.slice(-1200);
          this.tools.push({
            id: event.toolCallId,
            title: event.title ?? "Tool",
            kind: event.kind,
            status: event.status ?? "in_progress",
            ...(initialDetail ? { detail: initialDetail } : {}),
            ...(event.command ? { command: event.command } : {}),
            ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
            ...(event.filePath ? { filePath: event.filePath } : {}),
            ...(event.diffPreview ? { diffPreview: event.diffPreview } : {}),
            ...(event.opsCard ? { opsCard: event.opsCard } : {}),
          });
        } else {
          if (event.title) this.tools[idx].title = event.title;
          if (event.kind) this.tools[idx].kind = event.kind;
          if (event.status) this.tools[idx].status = event.status;
          if (event.command) this.tools[idx].command = event.command;
          if (event.exitCode !== undefined) this.tools[idx].exitCode = event.exitCode;
          if (event.filePath) this.tools[idx].filePath = event.filePath;
          if (event.diffPreview) this.tools[idx].diffPreview = event.diffPreview;
          if (event.opsCard) this.tools[idx].opsCard = event.opsCard;
          if (event.detailDelta) {
            const combined = (this.tools[idx].detail ?? "") + event.detailDelta;
            this.tools[idx].detail = combined.length > 1200 ? combined.slice(-1200) : combined;
          } else if (event.detail) {
            this.tools[idx].detail = event.detail;
          }
        }
        if (this.pendingMessage && !this.pendingMessage.messageId) {
          this.pendingMessage = null;
          this.activeTextSegmentMessageId = undefined;
        }
        this.ensureToolSegment(event.toolCallId);
        if (event.status === "in_progress" || event.status === "pending") {
          this.phase = "tooling";
          this.startThinkingTickTimer();
        }
        this.scheduleDeferredPersist();
        this.emitLiveDelta();
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "plan_update":
        this.plan = event.entries;
        this.scheduleDeferredPersist();
        this.emitLiveDelta();
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;

      case "subagent_update": {
        const toolCallId = `subagent:${event.agentId}`;
        const label = event.label?.trim() || event.agentId;
        const normalizedStatus =
          event.state === "completed" || event.state === "done" || event.state === "idle"
            ? "completed"
            : event.state === "failed" ||
                event.state === "error" ||
                event.state === "stopped" ||
                event.error
              ? "failed"
              : "in_progress";
        const detailParts = [
          event.error ? `错误：${event.error}` : "",
          event.childActivity ? `当前：${event.childActivity}` : "",
          event.summary?.trim() ?? "",
          event.parentAgentId ? `父代理：${event.parentAgentId}` : "",
          typeof event.tokens === "number" ? `tokens: ${event.tokens}` : "",
        ].filter(Boolean);
        const detail = detailParts.length > 0 ? detailParts.join("\n").slice(0, 1200) : undefined;
        const subagentMeta = {
          agentId: event.agentId,
          ...(event.state ? { state: event.state } : {}),
          ...(event.childActivity ? { childActivity: event.childActivity } : {}),
          ...(typeof event.tokens === "number" ? { tokens: event.tokens } : {}),
          ...(event.parentAgentId ? { parentAgentId: event.parentAgentId } : {}),
        };
        const idx = this.toolIndex.get(toolCallId);
        if (idx === undefined) {
          this.toolIndex.set(toolCallId, this.tools.length);
          this.tools.push({
            id: toolCallId,
            title: `子代理：${label}`,
            kind: "subagent",
            status: normalizedStatus,
            ...(detail ? { detail } : {}),
            subagentMeta,
          });
        } else {
          if (event.label?.trim()) this.tools[idx].title = `子代理：${label}`;
          if (event.state || event.error) this.tools[idx].status = normalizedStatus;
          if (detail) this.tools[idx].detail = detail;
          this.tools[idx].subagentMeta = {
            ...(this.tools[idx].subagentMeta ?? { agentId: event.agentId }),
            ...subagentMeta,
          };
        }
        this.ensureToolSegment(toolCallId);
        if (normalizedStatus === "in_progress") {
          this.phase = "tooling";
          this.startThinkingTickTimer();
        }
        this.scheduleDeferredPersist();
        this.emitLiveDelta();
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "thread_goal_updated": {
        const text =
          event.state === "cleared" || !event.goal
            ? "🎯 线程目标已清除"
            : `🎯 目标 (${event.goal.status ?? event.state})：${event.goal.objective}`;
        const line = `\n[Goal] ${text}\n`;
        this.thoughtText += line;
        const segmentDelta = this.appendTextSegment("thought", line);
        this.scheduleDeferredPersist();
        this.emitLiveDelta({ thoughtDelta: line, segmentDelta });
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "plan_proposed": {
        const planText = event.text.trim();
        if (!planText) break;
        this.proposedPlan = planText;
        const toolCallId = "plan:proposed";
        const idx = this.toolIndex.get(toolCallId);
        if (idx === undefined) {
          this.toolIndex.set(toolCallId, this.tools.length);
          this.tools.push({
            id: toolCallId,
            title: "提议执行计划",
            kind: "plan_proposed",
            status: "completed",
            detail: planText.slice(0, 8000),
          });
        } else {
          this.tools[idx].detail = planText.slice(0, 8000);
          this.tools[idx].status = "completed";
        }
        const line = `\n[Proposed Plan]\n${planText}\n`;
        this.thoughtText += line;
        const segmentDelta = this.appendTextSegment("thought", line);
        this.scheduleDeferredPersist();
        this.emitLiveDelta({ thoughtDelta: line, segmentDelta });
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }

      case "notice": {
        const didResetPending =
          event.retryAction === "reset_pending_message" ? this.rollbackPendingMessage() : false;
        this.liveNotice = {
          text: event.text,
          ...(event.level ? { level: event.level } : {}),
          ...(event.resetsAt !== undefined ? { resetsAt: event.resetsAt } : {}),
          ...(event.willRetry !== undefined ? { willRetry: event.willRetry } : {}),
          ...(event.retryAction ? { retryAction: event.retryAction } : {}),
          ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
          ...(event.maxAttempts !== undefined ? { maxAttempts: event.maxAttempts } : {}),
          ...(event.code ? { code: event.code } : {}),
        };
        const line = `\n[Notice] ${event.text}\n`;
        this.thoughtText += line;
        const segmentDelta = this.appendTextSegment("thought", line);
        this.scheduleDeferredPersist();
        if (didResetPending) {
          // Force full non-incremental snapshot broadcast so clients drop the rolled-back text fragment
          this.emitLiveDelta();
        } else {
          this.emitLiveDelta({ thoughtDelta: line, segmentDelta });
        }
        if (!this.broadcastSuppressed) this.deps.delivery?.onUpdate?.(this.buildSnapshot(this.phase));
        break;
      }
    }
  }

  private emitLiveDelta(delta?: {
    thoughtDelta?: string;
    answerDelta?: string;
    segmentDelta?: TurnSegmentDeltaDto;
  }): void {
    if (this.finished || this.broadcastSuppressed || !this.deps.onLiveDelta) return;
    const elapsedSec = Math.max(0, Math.round((Date.now() - this.startedAt) / 1000));
    this.deps.onLiveDelta({
      turnId: this.turnId,
      sessionId: this.deps.view.record.id,
      userPrompt: this.deps.userPrompt ?? "",
      ...(this.deps.attachments?.length ? { attachments: this.deps.attachments } : {}),
      ...(this.savedOutputImages.length ? { outputImages: [...this.savedOutputImages] } : {}),
      ...(this.segments.length ? { segments: this.segments.map((s) => ({ ...s })) } : {}),
      ...(delta?.segmentDelta ? { segmentDelta: delta.segmentDelta } : {}),
      startedAt: this.startedAt,
      phase: this.phase,
      elapsedSec,
      thoughtLength: this.thoughtText.length,
      thoughtText: this.thoughtText,
      ...(delta?.thoughtDelta !== undefined ? { thoughtDelta: delta.thoughtDelta } : {}),
      toolCount: this.tools.length,
      tools: this.tools.map((t) => ({ ...t })),
      ...(this.plan.length ? { plan: this.plan.map((p) => ({ ...p })) } : {}),
      ...(this.liveNotice ? { liveNotice: { ...this.liveNotice } } : {}),
      ...(this.proposedPlan ? { proposedPlan: this.proposedPlan } : {}),
      answerLength: this.answerMarkdown.length,
      answerMarkdown: this.answerMarkdown,
      ...(delta?.answerDelta !== undefined ? { answerDelta: delta.answerDelta } : {}),
      answerPreview: this.answerMarkdown.slice(-2400),
    });
  }

  buildSnapshot(phase: TurnPhaseDto = this.phase, errorMessage?: string): TurnSnapshot {
    const sessionName =
      this.deps.view.record.customTitle || this.deps.view.record.agentTitle || undefined;
    return {
      sessionId: this.deps.view.record.id,
      runtimeId: this.deps.view.record.runtimeId,
      runtimeName: this.deps.view.runtimeName,
      workspaceRoot: this.deps.view.record.workspaceRoot,
      sessionName,
      modelLabel: this.deps.view.meta.modelLabel,
      thinkingLabel: this.deps.view.meta.thinkingLabel,
      modeLabel: this.deps.view.meta.modeLabel,
      approvalMode: this.deps.view.record.approvalMode,
      contextUsage: this.deps.view.contextUsage,
      phase,
      elapsedSec: Math.max(0, Math.round((Date.now() - this.startedAt) / 1000)),
      thoughtText: this.thoughtText,
      answerMarkdown: this.answerMarkdown,
      tools: this.tools.map((t) => ({ ...t })),
      plan: this.plan.map((p) => ({ ...p })),
      attachments: this.deps.attachments ? [...this.deps.attachments] : [],
      outputImages: [...this.savedOutputImages],
      imageOutputs: [...this.imageOutputs],
      segments: this.segments.map((s) => ({ ...s })),
      showThinking: this.deps.view.record.showThinking,
      showTools: this.deps.view.record.showTools,
      errorMessage,
    };
  }

  async finish(
    outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean; interrupted?: boolean },
  ): Promise<TurnRecord | null> {
    if (this.finished) return null;
    this.finished = true;
    this.stopThinkingTickTimer();
    this.stopPersistTimer();
    this.dirtyForPersist = false;

    try {
      if (this.pendingImageSaves.length > 0) {
        await Promise.allSettled(this.pendingImageSaves);
      }

      const finalPhase: TurnPhaseDto = outcome.ok
        ? this.cancelledByUser
          ? "stopped"
          : "done"
        : outcome.isCancelled || this.cancelledByUser
          ? "stopped"
          : outcome.interrupted ? "interrupted" : "error";

      const snapshot = this.buildSnapshot(finalPhase, outcome.ok ? undefined : outcome.error);
      const savedTurn = this.persistSnapshot(
        finalPhase,
        outcome.ok ? undefined : outcome.error,
      );
      this.deps.onTurnFinished?.(savedTurn);

      await this.deps.delivery?.onFinish?.({
        snapshot,
        savedTurn,
        outcome,
      });

      return savedTurn;
    } finally {
      this.deps.delivery?.onDispose?.();
    }
  }
}
