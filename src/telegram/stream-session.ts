import type { Api, RawApi } from "grammy";
import { TurnStreamCoordinator } from "../application/turn-stream-coordinator";
import type { AppConfig } from "../config/schema";
import type {
  NormalizedAgentEvent,
  SessionRuntimeSnapshot,
  TurnRecord,
  TurnSnapshot,
} from "../domain/models";
import type { MermaidRenderer } from "../media/mermaid-renderer";
import type {
  ClientPresencePort,
  SessionRepositoryPort,
  TurnChannelDeliveryPort,
} from "../ports/outbound";
import type { LiveStreamDeltaDto, TurnAttachmentDto, TurnOutputImageDto } from "../shared/contracts";
import {
  sendDocumentBufferSafe,
  sendPhotoBufferSafe,
  sendRichDraftSafe,
  sendRichMessageSafe,
} from "./bot-api-10";
import {
  buildDraftRichMessage,
  buildFinalRichMessages,
  inlineMermaidDiagrams,
  type RichTurnSnapshot,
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

export interface TelegramTurnDeliveryDeps {
  api: Api<RawApi>;
  config: AppConfig;
  view: SessionRuntimeSnapshot;
  chatId: number;
  threadId: number;
  replyToMessageId?: number;
  registry: ActiveTurnRegistry;
  onCancelRequested: () => Promise<void>;
  mermaidRenderer?: MermaidRenderer | null;
  clientPresence?: ClientPresencePort;
}

function toRichTurnSnapshot(snapshot: TurnSnapshot): RichTurnSnapshot {
  return {
    runtimeId: snapshot.runtimeId,
    runtimeName: snapshot.runtimeName,
    workspaceRoot: snapshot.workspaceRoot,
    sessionName: snapshot.sessionName,
    modelLabel: snapshot.modelLabel,
    thinkingLabel: snapshot.thinkingLabel,
    modeLabel: snapshot.modeLabel,
    approvalMode: snapshot.approvalMode,
    contextUsage: snapshot.contextUsage,
    phase: snapshot.phase,
    elapsedSec: snapshot.elapsedSec,
    thoughtText: snapshot.thoughtText,
    answerMarkdown: snapshot.answerMarkdown,
    tools: snapshot.tools,
    plan: snapshot.plan,
    showThinking: snapshot.showThinking,
    showTools: snapshot.showTools,
    errorMessage: snapshot.errorMessage,
  };
}

/**
 * Telegram-specific turn presentation adapter implementing `TurnChannelDeliveryPort`:
 * - Throttled `sendRichMessageDraft` updates (`streamThrottleMs`)
 * - Periodic Heartbeat Timer (`draftHeartbeatMs`) + `sendChatAction('typing')`
 * - Native `can_stop` cancellation via `ActiveTurnRegistry`
 * - Final `sendRichMessageSafe` + oversized `.md` attachments + generated images + Mermaid PNGs
 */
export class TelegramTurnDelivery implements TurnChannelDeliveryPort {
  readonly draftId = allocateDraftId();
  private finished = false;
  private dirty = false;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private draftInFlight: Promise<void> | null = null;
  private pendingDraftFlush = false;
  private _draftUnsupported = false;
  private lastDraftSentAt = 0;
  private rateLimitedUntil = 0;
  private latestSnapshot: TurnSnapshot | null = null;
  private readonly registryEntry: ActiveTurnEntry;

  constructor(private readonly deps: TelegramTurnDeliveryDeps) {
    this.registryEntry = {
      sessionId: deps.view.record.id,
      chatId: deps.chatId,
      threadId: deps.threadId,
      draftId: this.draftId,
      cancel: async () => {
        await this.deps.onCancelRequested();
      },
    };
  }

  get draftUnsupported(): boolean {
    return this._draftUnsupported;
  }

  onStart(snapshot: TurnSnapshot): void {
    this.latestSnapshot = snapshot;
    this.deps.registry.register(this.registryEntry);
    this.scheduleDraftFlush(snapshot);

    this.heartbeatTimer = setInterval(() => {
      if (this.finished) return;
      void this.deps.api
        .sendChatAction(this.deps.chatId, "typing", {
          ...(this.deps.threadId > 0 ? { message_thread_id: this.deps.threadId } : {}),
        })
        .catch(() => undefined);
      if (this.latestSnapshot) {
        this.flushDraftNow(this.latestSnapshot);
      }
    }, this.deps.config.telegram.draftHeartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  onUpdate(snapshot: TurnSnapshot): void {
    this.latestSnapshot = snapshot;
    this.scheduleDraftFlush(snapshot);
  }

  onTick(snapshot: TurnSnapshot): void {
    this.latestSnapshot = snapshot;
    this.scheduleDraftFlush(snapshot);
  }

  private scheduleDraftFlush(snapshot: TurnSnapshot): void {
    this.latestSnapshot = snapshot;
    this.dirty = true;
    if (this.finished || this._draftUnsupported) return;

    const earliest = Math.max(
      this.lastDraftSentAt + this.deps.config.telegram.streamThrottleMs,
      this.rateLimitedUntil,
    );
    const delay = Math.max(0, earliest - Date.now());
    if (delay === 0 && !this.throttleTimer) {
      this.flushDraftNow(snapshot);
      return;
    }
    if (this.throttleTimer) return;

    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      if (this.dirty && !this.finished && this.latestSnapshot) {
        this.flushDraftNow(this.latestSnapshot);
      }
    }, delay);
  }

  private flushDraftNow(snapshot: TurnSnapshot): void {
    if (this.finished || this._draftUnsupported) return;
    if (Date.now() < this.rateLimitedUntil) {
      this.scheduleDraftFlush(snapshot);
      return;
    }
    if (this.draftInFlight) {
      this.pendingDraftFlush = true;
      return;
    }
    this.dirty = false;
    this.pendingDraftFlush = false;
    this.lastDraftSentAt = Date.now();
    const richSnapshot = toRichTurnSnapshot(snapshot);
    const { richMessage, plainFallback } = buildDraftRichMessage(richSnapshot);

    const req = (async () => {
      if (this.finished || this._draftUnsupported) return;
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
          if (!this.finished && this.latestSnapshot) {
            this.scheduleDraftFlush(this.latestSnapshot);
          }
        } else {
          this._draftUnsupported = true;
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.draftInFlight === req) {
          this.draftInFlight = null;
        }
        this.lastDraftSentAt = Date.now();
        if (this.pendingDraftFlush && !this.finished && !this._draftUnsupported && this.latestSnapshot) {
          this.pendingDraftFlush = false;
          this.scheduleDraftFlush(this.latestSnapshot);
        }
      });
    this.draftInFlight = req;
  }

  onDispose(): void {
    this.finished = true;
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.deps.registry.unregister(this.registryEntry);
  }

  async onFinish(params: {
    snapshot: TurnSnapshot;
    savedTurn: TurnRecord | null;
    outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean };
  }): Promise<void> {
    this.onDispose();

    if (this.draftInFlight) {
      await this.draftInFlight;
    }

    let richSnapshot = toRichTurnSnapshot(params.snapshot);

    let mermaidMedia: Map<string, { png: Buffer; filename: string }> | undefined;
    if (
      this.deps.config.telegram.renderMermaidDiagrams &&
      this.deps.mermaidRenderer &&
      richSnapshot.answerMarkdown.includes("mermaid")
    ) {
      const inlined = await inlineMermaidDiagrams(richSnapshot.answerMarkdown, this.deps.mermaidRenderer);
      if (inlined.mediaById.size > 0) {
        richSnapshot = { ...richSnapshot, answerMarkdown: inlined.markdown };
        mermaidMedia = inlined.mediaById;
      }
    }

    const baseWebUrl = this.deps.config.webapp.enabled
      ? this.deps.config.webapp.publicUrl.trim().replace(/\/$/, "")
      : "";
    const webAppTurnUrl =
      baseWebUrl.startsWith("https://") && params.savedTurn
        ? `${baseWebUrl}/?turn=${encodeURIComponent(params.savedTurn.id)}&session=${encodeURIComponent(this.deps.view.record.id)}`
        : undefined;

    const built = buildFinalRichMessages(richSnapshot, { mermaidMedia, webAppTurnUrl });

    const isLongTask = richSnapshot.elapsedSec >= this.deps.config.telegram.longTaskNotifyAfterSec;
    const webAppActive =
      this.deps.clientPresence?.isPrincipalActiveInWebApp(this.deps.view.record.ownerPrincipalId) ??
      false;
    const disableNotification =
      webAppActive || (this.deps.config.telegram.quietShortReplies && !isLongTask);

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
        disableNotification,
      });
    }

    for (let i = 0; i < params.snapshot.imageOutputs.length; i++) {
      const img = params.snapshot.imageOutputs[i];
      const ext = img.mimeType.split("/")[1] || "png";
      await sendPhotoBufferSafe(this.deps.api, {
        chatId: this.deps.chatId,
        threadId: this.deps.threadId,
        filename: `agent-image-${i + 1}.${ext}`,
        content: Buffer.from(img.data, "base64"),
        disableNotification,
      });
    }
  }
}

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
 * Backward-compatible facade composing channel-agnostic `TurnStreamCoordinator`
 * with `TelegramTurnDelivery`.
 */
export class TelegramStreamTurn {
  readonly draftId: number;
  private readonly delivery: TelegramTurnDelivery;
  private readonly coordinator: TurnStreamCoordinator;

  constructor(deps: StreamTurnDependencies) {
    this.delivery = new TelegramTurnDelivery({
      api: deps.api,
      config: deps.config,
      view: deps.view,
      chatId: deps.chatId,
      threadId: deps.threadId,
      replyToMessageId: deps.replyToMessageId,
      registry: deps.registry,
      onCancelRequested: async () => {
        this.coordinator.markCancelledByUser();
        await deps.onCancelRequested();
      },
      mermaidRenderer: deps.mermaidRenderer,
    });
    this.draftId = this.delivery.draftId;
    const thinkingTickMs = Math.max(40, Math.min(2000, deps.config.telegram.draftHeartbeatMs));
    this.coordinator = new TurnStreamCoordinator({
      view: deps.view,
      userPrompt: deps.userPrompt,
      attachments: deps.attachments,
      repo: deps.repo,
      maxSavedTurnsPerSession: deps.config.session.maxSavedTurnsPerSession,
      saveOutputImage: deps.saveOutputImage,
      onLiveDelta: deps.onLiveDelta,
      onTurnFinished: deps.onTurnFinished,
      delivery: this.delivery,
      thinkingTickMs,
    });
  }

  get draftUnsupported(): boolean {
    return this.delivery.draftUnsupported;
  }

  start(): void {
    this.coordinator.start();
  }

  markCancelledByUser(): void {
    this.coordinator.markCancelledByUser();
  }

  onAutoApproved(info: { id?: string; title?: string; kind?: string; optionId: string }): void {
    this.coordinator.onAutoApproved(info);
  }

  onEvent(event: NormalizedAgentEvent): void {
    this.coordinator.onEvent(event);
  }

  async finish(outcome: { ok: true } | { ok: false; error: string; isCancelled?: boolean }): Promise<void> {
    await this.coordinator.finish(outcome);
  }
}
