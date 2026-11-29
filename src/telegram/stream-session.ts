import type { Api, RawApi } from "grammy";
import type { AppConfig } from "../config/schema";
import type { NormalizedAgentEvent, SessionRuntimeSnapshot, TurnRecord } from "../domain/models";
import type { SessionRepositoryPort } from "../ports/outbound";
import type {
  LiveStreamDeltaDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnSegmentDeltaDto,
  TurnSegmentDto,
} from "../shared/contracts";
import {
  sendDocumentBufferSafe,
  sendPhotoBufferSafe,
  sendRichDraftSafe,
  sendRichMessageSafe,
} from "./bot-api-10";
import type { MermaidRenderer } from "./mermaid-renderer";
import {
  buildDraftRichMessage,
  buildFinalRichMessages,
  inlineMermaidDiagrams,
  type PlanTraceItem,
  type RichTurnSnapshot,
  type ToolTraceItem,
} from "./rich-renderer";

let nextDraftCounter = Math.floor(Date.now() % 1_000_000) + 1;
export function allocateDraftId(): number {
  nextDraftCounter = (nextDraftCounter % 2_000_000_000) + 1;
  return nextDraftCounter;
}

export interface ActiveTurnEntry {
  sessionId: string;
  chatId: number;
  threadId: number;
  draftId: number;
  cancel: () => Promise<void>;
}

/** Tracks live turns so Telegram `stopped_message_generation` or `/stop` cancels the exact turn. */
export class ActiveTurnRegistry {
  private readonly bySessionId = new Map<string, ActiveTurnEntry>();
  private readonly byDraftKey = new Map<string, ActiveTurnEntry>();

  private draftKey(chatId: number, draftId: number): string {
    return `${chatId}:${draftId}`;
  }

  register(entry: ActiveTurnEntry): void {
    this.bySessionId.set(entry.sessionId, entry);
    this.byDraftKey.set(this.draftKey(entry.chatId, entry.draftId), entry);
  }

  unregister(entry: ActiveTurnEntry): void {
    if (this.bySessionId.get(entry.sessionId) === entry) {
      this.bySessionId.delete(entry.sessionId);
    }
    const dk = this.draftKey(entry.chatId, entry.draftId);
    if (this.byDraftKey.get(dk) === entry) {
      this.byDraftKey.delete(dk);
    }
  }

  findBySession(sessionId: string): ActiveTurnEntry | undefined {
    return this.bySessionId.get(sessionId);
  }

  findByDraft(chatId: number, draftId: number): ActiveTurnEntry | undefined {
    return this.byDraftKey.get(this.draftKey(chatId, draftId));
  }
}

export type StreamLiveDeltaPayload = LiveStreamDeltaDto;

export interface StreamTurnDependencies {
  api: Api<RawApi>;
  config: AppConfig;
  view: SessionRuntimeSnapshot;
  chatId: number;
  threadId: number;
  replyToMessageId?: number;
  registry: ActiveTurnRegistry;
  onCancelRequested: () => Promise<void>;
  repo?: SessionRepositoryPort;
  userPrompt?: string;
  attachments?: TurnAttachmentDto[];
  saveOutputImage?: (img: {
    mimeType: string;
    data: string;
    index: number;
  }) => Promise<TurnOutputImageDto | null>;
  mermaidRenderer?: MermaidRenderer | null;
  onLiveDelta?: (payload: StreamLiveDeltaPayload) => void;
  onTurnFinished?: (turn: TurnRecord | null) => void;
}

/**
 * Manages a single streaming turn:
 * - Throttled `sendRichMessageDraft` updates (`streamThrottleMs`)
 * - Periodic Heartbeat Timer (`draftHeartbeatMs`, default 15s) keeping the 30s ephemeral draft alive
 *   during silent thinking / long tool execution + `sendChatAction('typing')`
 * - Native `can_stop` cancellation via `ActiveTurnRegistry`
 * - Final `sendRichMessageSafe` + oversized attachments + generated images
 */
export class TelegramStreamTurn {
  readonly draftId = allocateDraftId();
  private readonly startedAt = Date.now();
  private thoughtText = "";
  private answerMarkdown = "";
  private readonly tools: ToolTraceItem[] = [];
  private readonly toolIndex = new Map<string, number>();
  private plan: PlanTraceItem[] = [];
  private readonly imageOutputs: Array<{ mimeType: string; data: string }> = [];
  private readonly savedOutputImages: TurnOutputImageDto[] = [];
  private readonly pendingImageSaves: Array<Promise<void>> = [];
  private readonly segments: TurnSegmentDto[] = [];
  private readonly segmentToolIds = new Set<string>();
  private segmentSeq = 0;
  private phase: RichTurnSnapshot["phase"] = "thinking";
  private cancelledByUser = false;
  private finished = false;
  private dirty = false;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private thinkingTickTimer: ReturnType<typeof setInterval> | null = null;
  private draftInFlight: Promise<void> | null = null;
  private pendingDraftFlush = false;
  private draftUnsupported = false;
  private lastDraftSentAt = 0;
  private rateLimitedUntil = 0;
  private readonly registryEntry: ActiveTurnEntry;

  constructor(private readonly deps: StreamTurnDependencies) {
    this.registryEntry = {
      sessionId: deps.view.record.id,
      chatId: deps.chatId,
      threadId: deps.threadId,
      draftId: this.draftId,
      cancel: async () => {
        this.cancelledByUser = true;
        await this.deps.onCancelRequested();
      },
    };
  }

  start(): void {
    this.deps.registry.register(this.registryEntry);
    this.dirty = true;
    // Push initial thinking indicator immediately to both WS and Telegram
    this.emitLiveDelta();
    this.scheduleDraftFlush();

    // Heartbeat keepalive during long thinking / silent tool runs
    this.heartbeatTimer = setInterval(() => {
      if (this.finished) return;
      void this.deps.api
        .sendChatAction(this.deps.chatId, "typing", {
          ...(this.deps.threadId > 0 ? { message_thread_id: this.deps.threadId } : {}),
        })
        .catch(() => undefined);
      this.emitLiveDelta();
      this.flushDraftNow();
    }, this.deps.config.telegram.draftHeartbeatMs);

    // Refresh elapsed counter while silently thinking / executing tools before answer text begins
    const thinkingTickMs = Math.max(40, Math.min(2000, this.deps.config.telegram.draftHeartbeatMs));
    this.thinkingTickTimer = setInterval(() => {
      if (this.finished || this.answerMarkdown.trim()) {
        if (this.thinkingTickTimer) {
          clearInterval(this.thinkingTickTimer);
          this.thinkingTickTimer = null;
        }
        return;
      }
      this.emitLiveDelta();
      this.scheduleDraftFlush();
    }, thinkingTickMs);
  }

  markCancelledByUser(): void {
    this.cancelledByUser = true;
  }

  private appendTextSegment(kind: "thought" | "text", text: string): TurnSegmentDeltaDto | undefined {
    if (!text) return undefined;
    const last = this.segments[this.segments.length - 1];
    if (last && last.type === kind) {
      last.text += text;
      return { index: this.segments.length - 1, id: last.id, type: kind, delta: text };
    }
    this.segmentSeq += 1;
    const id = `seg-${kind}-${this.segmentSeq}`;
    this.segments.push({ type: kind, id, text });
    return { index: this.segments.length - 1, id, type: kind, delta: text };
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
    this.emitLiveDelta();
    this.scheduleDraftFlush();
  }

  onEvent(event: NormalizedAgentEvent): void {
    if (this.finished) return;

    switch (event.type) {
      case "thought_delta": {
        this.thoughtText += event.text;
        const segmentDelta = this.appendTextSegment("thought", event.text);
        if (!this.answerMarkdown) this.phase = "thinking";
        this.emitLiveDelta({ thoughtDelta: event.text, segmentDelta });
        this.scheduleDraftFlush();
        break;
      }

      case "message_delta": {
        this.answerMarkdown += event.text;
        const segmentDelta = this.appendTextSegment("text", event.text);
        this.phase = "answering";
        if (this.thinkingTickTimer) {
          clearInterval(this.thinkingTickTimer);
          this.thinkingTickTimer = null;
        }
        this.emitLiveDelta({ answerDelta: event.text, segmentDelta });
        this.scheduleDraftFlush();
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
          });
        } else {
          this.tools[idx].title = event.title || this.tools[idx].title;
          this.tools[idx].kind = event.kind ?? this.tools[idx].kind;
          this.tools[idx].status = event.status;
        }
        this.ensureToolSegment(event.toolCallId);
        if (!this.answerMarkdown) this.phase = "tooling";
        this.emitLiveDelta();
        this.scheduleDraftFlush();
        break;
      }

      case "tool_call_update": {
        const idx = this.toolIndex.get(event.toolCallId);
        if (idx === undefined) {
          this.toolIndex.set(event.toolCallId, this.tools.length);
          this.tools.push({
            id: event.toolCallId,
            title: event.title ?? "Tool",
            kind: event.kind,
            status: event.status ?? "in_progress",
            detail: event.detail,
          });
        } else {
          if (event.title) this.tools[idx].title = event.title;
          if (event.kind) this.tools[idx].kind = event.kind;
          if (event.status) this.tools[idx].status = event.status;
          if (event.detail) this.tools[idx].detail = event.detail;
        }
        this.ensureToolSegment(event.toolCallId);
        this.emitLiveDelta();
        this.scheduleDraftFlush();
        break;
      }

      case "plan_update":
        this.plan = event.entries;
        this.emitLiveDelta();
        this.scheduleDraftFlush();
        break;

      case "notice": {
        const line = `\n[Notice] ${event.text}\n`;
        this.thoughtText += line;
        const segmentDelta = this.appendTextSegment("thought", line);
        this.emitLiveDelta({ thoughtDelta: line, segmentDelta });
        this.scheduleDraftFlush();
        break;
      }
    }
  }

  private emitLiveDelta(delta?: {
    thoughtDelta?: string;
    answerDelta?: string;
    segmentDelta?: TurnSegmentDeltaDto;
  }): void {
    if (this.finished || !this.deps.onLiveDelta) return;
    const elapsedSec = Math.max(0, Math.round((Date.now() - this.startedAt) / 1000));
    this.deps.onLiveDelta({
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
      answerLength: this.answerMarkdown.length,
      answerMarkdown: this.answerMarkdown,
      ...(delta?.answerDelta !== undefined ? { answerDelta: delta.answerDelta } : {}),
      answerPreview: this.answerMarkdown.slice(-2400),
    });
  }

  private scheduleDraftFlush(): void {
    this.dirty = true;
    if (this.finished || this.draftUnsupported) return;

    const earliest = Math.max(
      this.lastDraftSentAt + this.deps.config.telegram.streamThrottleMs,
      this.rateLimitedUntil,
    );
    const delay = Math.max(0, earliest - Date.now());
    if (delay === 0 && !this.throttleTimer) {
      this.flushDraftNow();
      return;
    }
    if (this.throttleTimer) return;

    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      if (this.dirty && !this.finished) {
        this.flushDraftNow();
      }
    }, delay);
  }

  private flushDraftNow(): void {
    if (this.finished || this.draftUnsupported) return;
    if (Date.now() < this.rateLimitedUntil) {
      this.scheduleDraftFlush();
      return;
    }
    if (this.draftInFlight) {
      this.pendingDraftFlush = true;
      return;
    }
    this.dirty = false;
    this.pendingDraftFlush = false;
    this.lastDraftSentAt = Date.now();
    const snapshot = this.buildSnapshot(this.phase);
    const { richMessage, plainFallback } = buildDraftRichMessage(snapshot);

    const req = (async () => {
      if (this.finished || this.draftUnsupported) return;
      const res = await sendRichDraftSafe(this.deps.api, {
        chatId: this.deps.chatId,
        threadId: this.deps.threadId,
        draftId: this.draftId,
        richMessage,
        fallbackText: plainFallback,
        canStop: true,
        keepOnStop: true,
        preferRich: this.deps.config.telegram.preferRichMessages,
      });
      if (!res.ok) {
        if (res.mode === "rate_limited") {
          this.rateLimitedUntil = Date.now() + (res.retryAfterMs ?? 1500);
          if (!this.finished) {
            this.scheduleDraftFlush();
          }
        } else {
          this.draftUnsupported = true;
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.draftInFlight === req) {
          this.draftInFlight = null;
        }
        this.lastDraftSentAt = Date.now();
        if (this.pendingDraftFlush && !this.finished && !this.draftUnsupported) {
          this.pendingDraftFlush = false;
          this.scheduleDraftFlush();
        }
      });
    this.draftInFlight = req;
  }

  private buildSnapshot(
    phase: RichTurnSnapshot["phase"],
    errorMessage?: string,
  ): RichTurnSnapshot {
    const sessionName = this.deps.view.record.customTitle || this.deps.view.record.agentTitle || undefined;
    return {
      runtimeId: this.deps.view.record.runtimeId,
      runtimeName: this.deps.view.runtimeName,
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
      tools: this.tools,
      plan: this.plan,
      showThinking: this.deps.view.record.showThinking,
      showTools: this.deps.view.record.showTools,
      errorMessage,
    };
  }

  async finish(outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean }): Promise<void> {
    if (this.finished) return;
    this.finished = true;

    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.thinkingTickTimer) {
      clearInterval(this.thinkingTickTimer);
      this.thinkingTickTimer = null;
    }
    this.deps.registry.unregister(this.registryEntry);

    if (this.draftInFlight) {
      await this.draftInFlight;
    }
    if (this.pendingImageSaves.length > 0) {
      await Promise.allSettled(this.pendingImageSaves);
    }

    const finalPhase: RichTurnSnapshot["phase"] = outcome.ok
      ? this.cancelledByUser
        ? "stopped"
        : "done"
      : outcome.isCancelled || this.cancelledByUser
        ? "stopped"
        : "error";

    let snapshot = this.buildSnapshot(finalPhase, outcome.ok ? undefined : outcome.error);

    let savedTurn: TurnRecord | null = null;
    if (this.deps.repo) {
      savedTurn = this.deps.repo.saveTurnRecord(
        {
          sessionId: this.deps.view.record.id,
          userPrompt: this.deps.userPrompt ?? "",
          answerMarkdown: snapshot.answerMarkdown,
          thoughtText: snapshot.thoughtText,
          tools: snapshot.tools,
          plan: snapshot.plan,
          attachments: this.deps.attachments ?? [],
          outputImages: this.savedOutputImages,
          segments: this.segments.map((s) => ({ ...s })),
          modelLabel: snapshot.modelLabel,
          thinkingLabel: snapshot.thinkingLabel,
          modeLabel: snapshot.modeLabel,
          phase: snapshot.phase,
          elapsedSec: snapshot.elapsedSec,
          errorMessage: snapshot.errorMessage ?? null,
        },
        this.deps.config.session.maxSavedTurnsPerSession,
      );
    }
    this.deps.onTurnFinished?.(savedTurn);

    let mermaidMedia: Map<string, { png: Buffer; filename: string }> | undefined;
    if (
      this.deps.config.telegram.renderMermaidDiagrams &&
      this.deps.mermaidRenderer &&
      snapshot.answerMarkdown.includes("mermaid")
    ) {
      const inlined = await inlineMermaidDiagrams(snapshot.answerMarkdown, this.deps.mermaidRenderer);
      if (inlined.mediaById.size > 0) {
        snapshot = { ...snapshot, answerMarkdown: inlined.markdown };
        mermaidMedia = inlined.mediaById;
      }
    }

    const baseWebUrl = this.deps.config.webapp.enabled
      ? this.deps.config.webapp.publicUrl.trim().replace(/\/$/, "")
      : "";
    const webAppTurnUrl =
      baseWebUrl.startsWith("https://") && savedTurn
        ? `${baseWebUrl}/?turn=${encodeURIComponent(savedTurn.id)}&session=${encodeURIComponent(this.deps.view.record.id)}`
        : undefined;

    const built = buildFinalRichMessages(snapshot, { mermaidMedia, webAppTurnUrl });

    const isLongTask = snapshot.elapsedSec >= this.deps.config.telegram.longTaskNotifyAfterSec;
    const disableNotification = this.deps.config.telegram.quietShortReplies && !isLongTask;

    for (let i = 0; i < built.messages.length; i++) {
      await sendRichMessageSafe(this.deps.api, {
        chatId: this.deps.chatId,
        threadId: this.deps.threadId,
        richMessage: built.messages[i],
        fallbackHtml: built.fallbackHtmls[i],
        fallbackPlain: built.fallbackPlains[i],
        preferRich: this.deps.config.telegram.preferRichMessages,
        disableNotification,
        replyParameters:
          i === 0 && this.deps.threadId === 0 && this.deps.replyToMessageId
            ? { message_id: this.deps.replyToMessageId }
            : undefined,
      });
    }

    for (const att of built.attachments) {
      await sendDocumentBufferSafe(this.deps.api, {
        chatId: this.deps.chatId,
        threadId: this.deps.threadId,
        filename: att.filename,
        content: att.content,
        caption: att.caption,
      });
    }

    for (let i = 0; i < this.imageOutputs.length; i++) {
      const img = this.imageOutputs[i];
      const ext = img.mimeType.split("/")[1] || "png";
      await sendPhotoBufferSafe(this.deps.api, {
        chatId: this.deps.chatId,
        threadId: this.deps.threadId,
        filename: `agent-image-${i + 1}.${ext}`,
        content: Buffer.from(img.data, "base64"),
      });
    }
  }
}
