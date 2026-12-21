import {
  SessionAccessDeniedError,
  type PrincipalId,
  type PromptFailure,
  type PromptAudioInput,
  type PromptImageInput,
  type SessionRuntimeSnapshot,
  type TurnRecord,
} from "../domain/models";
import {
  clampTurnPagination,
  isSessionOwnedByUser,
  sessionToChannelTarget,
  toLegacyNumericId,
} from "../domain/rules";
import type { ExecuteTurnParams, SubmitPromptResult, TurnUseCases } from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelRegistryPort,
  EventBusPort,
  RecoverableWorkerTurn,
  SessionRepositoryPort,
  SpeechToTextPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type {
  AudioPromptSupportDto,
  QueuedPromptDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
} from "../shared/contracts";
import { DurablePromptQueue, type PromptClaim } from "./durable-prompt-queue";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";

export type { ExecuteTurnParams, SubmitPromptResult };

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_AUDIO_BYTES = 15 * 1024 * 1024;
const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface TurnServiceDeps {
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  channels?: ChannelRegistryPort;
  eventBus: EventBusPort;
  workspace?: WorkspaceFsPort;
  speechToText?: SpeechToTextPort;
  maxSavedTurnsPerSession?: number;
  persistWithinMs?: number;
}

/**
 * Channel-agnostic turn execution, streaming coordination, durable follow-up/steer queue,
 * cancellation, and persisted turn queries.
 */
export class TurnService implements TurnUseCases {
  private readonly queue: DurablePromptQueue;
  private readonly runningSessions = new Map<string, { requestId?: string; paused?: boolean; cancelled?: boolean }>();
  private readonly activeCoordinators = new Map<string, TurnStreamCoordinator>();
  private readonly workerUnsubscribers = new Map<string, () => void>();
  private readonly attachedTurnIds = new Set<string>();
  private draining = false;
  private readonly drainWaiters = new Set<() => void>();

  constructor(private readonly deps: TurnServiceDeps) {
    this.queue = new DurablePromptQueue(deps.repo, deps.eventBus, (id) => this.startNextQueuedPrompt(id));
  }

  isSessionTurnRunning(sessionId: string): boolean {
    return this.runningSessions.has(sessionId);
  }

  getActiveTurnCount(): number {
    return this.runningSessions.size;
  }

  isDraining(): boolean {
    return this.draining;
  }

  beginDrain(): void {
    this.draining = true;
    this.queue.stopTimers();
    if (this.runningSessions.size === 0) {
      for (const resolve of this.drainWaiters) resolve();
      this.drainWaiters.clear();
    }
  }

  waitForDrain(timeoutMs = 120_000): Promise<boolean> {
    if (this.runningSessions.size === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (drained: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters.delete(onEmpty);
        resolve(drained);
      };
      const onEmpty = () => done(true);
      this.drainWaiters.add(onEmpty);
      const timer = setTimeout(() => done(false), Math.max(10, timeoutMs));
      timer.unref?.();
    });
  }

  listQueuedPrompts(sessionId: string): QueuedPromptDto[] {
    return this.queue.listQueuedPrompts(sessionId);
  }

  listAllQueuedPromptsForUser(userId: PrincipalId | number): QueuedPromptDto[] {
    return this.queue.listAllQueuedPromptsForUser(userId);
  }

  cancelQueuedPrompt(sessionId: string, queueId: string): boolean {
    return this.queue.cancelQueuedPrompt(sessionId, queueId);
  }

  clearQueuedPrompts(sessionId: string): number {
    return this.queue.clearQueuedPrompts(sessionId);
  }

  private startNextQueuedPrompt(sessionId: string): void {
    if (this.draining || this.runningSessions.has(sessionId)) return;
    this.queue.startNext(sessionId, (params, claim) => this.executeTurn(params, claim));
  }

  resumeAfterAuth(sessionId: string): void {
    if (this.deps.repo.resumeAuthPrompt(sessionId)) this.startNextQueuedPrompt(sessionId);
  }

  async promoteQueuedPrompt(
    sessionId: string,
    queueId: string,
  ): Promise<{ ok: boolean; item?: QueuedPromptDto }> {
    const item = this.queue.promote(sessionId, queueId);
    if (!item) return { ok: false };
    if (this.runningSessions.has(sessionId)) {
      await this.cancelTurnInternal(sessionId, { isSteer: true });
    } else {
      this.startNextQueuedPrompt(sessionId);
    }
    return { ok: true, item };
  }

  recoverOnStartup(excludeTurnIds?: string[]): {
    interruptedTurns: number;
    pendingSessions: string[];
  } {
    const interruptedTurns = this.deps.repo.markInterruptedTurns(undefined, excludeTurnIds);
    const pendingSessions = this.queue.recoverSessions();
    for (const sessionId of pendingSessions) this.startNextQueuedPrompt(sessionId);
    return { interruptedTurns, pendingSessions };
  }

  flushActiveTurns(): void {
    this.beginDrain();
    for (const unsub of this.workerUnsubscribers.values()) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors on shutdown
      }
    }
    this.workerUnsubscribers.clear();
    for (const coordinator of this.activeCoordinators.values()) {
      coordinator.disposeWithoutFinish();
    }
    this.activeCoordinators.clear();
    this.attachedTurnIds.clear();
    this.runningSessions.clear();
  }

  async reattachActiveTurns() {
    const { runtime } = this.deps;
    // A failed read must never be treated as evidence that all tasks have stopped.
    const turns = runtime.listRecoverableTurns ? await runtime.listRecoverableTurns() : [];
    return this.recoverFromSnapshot(turns);
  }

  recoverFromSnapshot(recoverable: readonly RecoverableWorkerTurn[]): {
    reattachedTurns: number;
    interruptedTurns: number;
    pendingSessions: string[];
  } {
    const { runtime, repo } = this.deps;
    const activeTurnIds: string[] = [];
    let reattachedTurns = 0;

    if (runtime.subscribeTurn) {
      for (const turn of recoverable) {
        activeTurnIds.push(turn.turnId);
        if (this.attachedTurnIds.has(turn.turnId)) continue;
        const session = repo.getSessionById(turn.sessionId);
        if (!session || session.archived) {
          void runtime.ackTurn?.(turn.turnId).catch(() => undefined);
          continue;
        }
        reattachedTurns += 1;
        void this.reattachWorkerTurn(turn).catch((err) => {
          console.error("[tele_bot] Failed to re-attach worker turn:", err);
        });
      }
    }

    const { interruptedTurns, pendingSessions } = this.recoverOnStartup(activeTurnIds);
    return { reattachedTurns, interruptedTurns, pendingSessions };
  }

  private createSaveOutputImage(workspaceRoot: string) {
    if (!this.deps.workspace) return undefined;
    return async (img: {
      mimeType: string;
      data: string;
      index: number;
    }): Promise<TurnOutputImageDto | null> => {
      try {
        const ext = img.mimeType.split("/")[1]?.split("+")[0] || "png";
        const saved = await this.deps.workspace!.saveSessionAttachment(workspaceRoot, {
          fileName: `agent-image-${img.index}.${ext}`,
          mimeType: img.mimeType,
          data: Buffer.from(img.data, "base64"),
          prefix: "out",
        });
        return {
          id: saved.id,
          name: saved.name,
          mimeType: saved.mimeType,
          size: saved.size,
          relPath: saved.relPath,
        };
      } catch {
        return null;
      }
    };
  }

  private async reattachWorkerTurn(turn: RecoverableWorkerTurn): Promise<void> {
    const { runtime, repo, channels, eventBus } = this.deps;
    if (!runtime.subscribeTurn) return;
    if (this.attachedTurnIds.has(turn.turnId) || this.runningSessions.has(turn.sessionId)) return;

    const session = repo.getSessionById(turn.sessionId);
    if (!session || session.archived) {
      await runtime.ackTurn?.(turn.turnId).catch(() => undefined);
      return;
    }

    this.attachedTurnIds.add(turn.turnId);
    this.runningSessions.set(turn.sessionId, { requestId: turn.channelMeta?.requestId });

    let emittedFinished = false;
    let handedOff = false;

    try {
      const view = runtime.getRuntimeView(turn.sessionId);
      if (!view) {
        await runtime.ackTurn?.(turn.turnId).catch(() => undefined);
        return;
      }

      const target = sessionToChannelTarget(view.record);
      const channel = channels?.get(view.record.channel);
      const delivery = channel?.createTurnDelivery({
        view,
        target,
        replyToMessageId: turn.channelMeta?.replyToMessageId,
        userPrompt: turn.userPrompt,
        onCancelRequested: async () => {
          await this.cancelTurn(turn.sessionId);
        },
      });

      const coordinator = new TurnStreamCoordinator({
        turnId: turn.turnId,
        startedAt: turn.startedAt,
        view,
        userPrompt: turn.userPrompt,
        attachments: turn.attachments,
        repo,
        maxSavedTurnsPerSession: this.deps.maxSavedTurnsPerSession ?? 100,
        persistWithinMs: this.deps.persistWithinMs,
        saveOutputImage: this.createSaveOutputImage(view.record.workspaceRoot),
        onLiveDelta: (payload) => eventBus.emit({ type: "turn.delta", payload }),
        onTurnFinished: (savedTurn) => {
          emittedFinished = true;
          eventBus.emit({
            type: "turn.finished",
            turnId: savedTurn?.id ?? turn.turnId,
            sessionId: turn.sessionId,
            turn: savedTurn,
          });
        },
        delivery,
      });

      this.activeCoordinators.set(turn.sessionId, coordinator);

      await this.awaitSubscribedWorkerTurn({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        coordinator,
        replayQuietly: true,
        onHandedOff: () => {
          handedOff = true;
        },
      });

      if (!handedOff) {
        this.activeCoordinators.delete(turn.sessionId);
        await channel?.refreshControlPanel?.(turn.sessionId).catch(() => undefined);
        eventBus.emit({ type: "session.updated", sessionId: turn.sessionId });
      }
    } finally {
      this.attachedTurnIds.delete(turn.turnId);
      if (!handedOff) {
        if (!emittedFinished) {
          emittedFinished = true;
          eventBus.emit({ type: "turn.finished", turnId: turn.turnId, sessionId: turn.sessionId });
          eventBus.emit({ type: "session.updated", sessionId: turn.sessionId });
        }
        this.finalizeSessionTurnSlot(turn.sessionId);
      }
    }
  }

  private async awaitSubscribedWorkerTurn(opts: {
    sessionId: string;
    turnId: string;
    coordinator: TurnStreamCoordinator;
    replayQuietly: boolean;
    onHandedOff?: () => void;
  }): Promise<void> {
    const { runtime } = this.deps;
    if (!runtime.subscribeTurn) return;

    let finished = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    if (opts.replayQuietly) {
      opts.coordinator.setBroadcastSuppressed(true);
    }

    const unsubscribe = await runtime.subscribeTurn(opts.turnId, 0, {
      onEvent: (_seq, ev) => {
        opts.coordinator.onEvent(ev);
      },
      onAutoApproved: (_seq, info) => {
        opts.coordinator.onAutoApproved(info);
      },
      onFinished: (_seq, promptRes) => {
        if (finished) return;
        finished = true;
        opts.coordinator.setBroadcastSuppressed(false);
        this.workerUnsubscribers.delete(opts.turnId);
        void (async () => {
          try {
            if (promptRes.ok) {
              await opts.coordinator.finish({ ok: true });
            } else {
              await opts.coordinator.finish({
                ok: false,
                error: promptRes.error.message,
                isCancelled: promptRes.error.code === "CANCELLED",
              });
            }
            await runtime.ackTurn?.(opts.turnId).catch(() => undefined);
          } finally {
            resolveDone();
          }
        })();
      },
    });

    if (!finished) {
      this.workerUnsubscribers.set(opts.turnId, () => {
        if (finished) return;
        finished = true;
        unsubscribe();
        opts.onHandedOff?.();
        resolveDone();
      });

      if (opts.replayQuietly) {
        opts.coordinator.setBroadcastSuppressed(false);
        opts.coordinator.emitSnapshotNow();
        opts.coordinator.start();
      }
    }

    await donePromise;
  }

  private finalizeSessionTurnSlot(sessionId: string): void {
    const slot = this.runningSessions.get(sessionId);
    this.runningSessions.delete(sessionId);
    if (slot && !slot.paused) this.startNextQueuedPrompt(sessionId);

    if (this.runningSessions.size === 0 && this.drainWaiters.size > 0) {
      for (const resolve of this.drainWaiters) resolve();
      this.drainWaiters.clear();
    }
  }

  private buildSttContextHint(sessionId: string, workspaceRoot: string): string {
    const lines: string[] = [];
    const workspaceName = workspaceRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    if (workspaceName) {
      lines.push(`Workspace: ${workspaceName}`);
    }
    const session = this.deps.repo.getSessionById(sessionId);
    const title = (session?.customTitle || session?.agentTitle || session?.title || "").trim();
    if (title) {
      lines.push(`Topic: ${title.slice(0, 80)}`);
    }
    const recent = this.deps.repo.listTurnsBySession(sessionId, 1)[0];
    if (recent) {
      const prevUser = recent.userPrompt.replace(/\s+/g, " ").trim().slice(0, 100);
      const prevAns = recent.answerMarkdown.replace(/\s+/g, " ").trim().slice(0, 180);
      if (prevUser) lines.push(`Previous user: ${prevUser}`);
      if (prevAns) lines.push(`Previous assistant: ${prevAns}`);
    }
    return lines.join("\n").slice(0, 380);
  }

  async transcribeSessionAudio(params: {
    sessionId: string;
    attachmentId: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const session = this.deps.repo.getSessionById(params.sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "会话不存在或已归档" };
    }
    if (!this.deps.workspace) {
      return { ok: false, error: "工作区附件服务不可用" };
    }
    const stt = this.deps.speechToText;
    if (!stt?.isConfigured) {
      return { ok: false, error: "未配置语音转文字小模型 (media.stt)" };
    }
    const file = await this.deps.workspace
      .resolveSessionAttachment(session.workspaceRoot, params.attachmentId)
      .catch(() => null);
    if (!file || file.kind !== "audio") {
      return { ok: false, error: "未找到对应的语音附件" };
    }
    const contextHint = this.buildSttContextHint(session.id, session.workspaceRoot);
    return stt.transcribe({
      data: file.data,
      mimeType: file.mimeType,
      fileName: file.fileName,
      absPath: file.absPath,
      contextHint,
    });
  }

  private async resolvePromptAttachmentIds(
    sessionId: string,
    workspaceRoot: string,
    attachmentIds: string[],
    supportsImages: boolean,
    audioSupport?: AudioPromptSupportDto,
    callerAudioFallbackText?: string,
    options?: { transcribeAudio?: boolean },
  ): Promise<{
    attachments: TurnAttachmentDto[];
    images: PromptImageInput[];
    audios: PromptAudioInput[];
    transcripts: string[];
    appendedRefs: string[];
    missingIds: string[];
  }> {
    const attachments: TurnAttachmentDto[] = [];
    const images: PromptImageInput[] = [];
    const audios: PromptAudioInput[] = [];
    const transcripts: string[] = [];
    const appendedRefs: string[] = [];
    const missingIds: string[] = [];
    const shouldTranscribe = options?.transcribeAudio !== false;

    if (!this.deps.workspace || attachmentIds.length === 0) {
      return { attachments, images, audios, transcripts, appendedRefs, missingIds };
    }

    const uniqueIds = [...new Set(attachmentIds)].slice(0, 10);
    for (const attId of uniqueIds) {
      const file = await this.deps.workspace
        .resolveSessionAttachment(workspaceRoot, attId)
        .catch(() => null);
      if (!file) {
        missingIds.push(attId);
        continue;
      }

      attachments.push({
        id: file.id,
        kind: file.kind,
        name: file.fileName,
        mimeType: file.mimeType,
        size: file.size,
        relPath: file.relPath,
      });

      const canInlineImage =
        file.kind === "image" &&
        supportsImages &&
        INLINE_IMAGE_MIMES.has(file.mimeType) &&
        file.data.byteLength <= MAX_INLINE_IMAGE_BYTES;

      if (canInlineImage) {
        images.push({
          mimeType: file.mimeType,
          data: file.data.toString("base64"),
        });
      } else if (file.kind === "image") {
        appendedRefs.push(`[用户上传图片已保存至: ${file.absPath}]`);
      } else if (file.kind === "audio") {
        const canSendNativeAudio =
          file.data.byteLength <= MAX_INLINE_AUDIO_BYTES &&
          audioSupport !== "unsupported" &&
          audioSupport !== "transport-unavailable";
        const stt = this.deps.speechToText;
        let transcribedText = "";

        if (shouldTranscribe && stt?.isConfigured && (!canSendNativeAudio || stt.alwaysTranscribe)) {
          const contextHint = this.buildSttContextHint(sessionId, workspaceRoot);
          const sttRes = await stt.transcribe({
            data: file.data,
            mimeType: file.mimeType,
            fileName: file.fileName,
            absPath: file.absPath,
            contextHint,
          });
          if (sttRes.ok) {
            transcribedText = sttRes.text;
            transcripts.push(sttRes.text);
          } else if (!canSendNativeAudio && !callerAudioFallbackText?.trim()) {
            appendedRefs.push(
              `[用户发送了语音消息 (${file.fileName})，已保存至: ${file.absPath}；语音转写失败: ${sttRes.error}]`,
            );
          }
        }

        if (canSendNativeAudio) {
          audios.push({
            mimeType: file.mimeType,
            data: file.data.toString("base64"),
          });
        } else if (
          shouldTranscribe &&
          !transcribedText &&
          !callerAudioFallbackText?.trim() &&
          !stt?.isConfigured
        ) {
          appendedRefs.push(
            `[用户发送了语音消息 (${file.fileName})，已保存至: ${file.absPath}；当前模型不支持原生音频，可在 config.yaml 配置 media.stt 语音转文字小模型]`,
          );
        }
      } else {
        appendedRefs.push(`[用户上传文件已保存至: ${file.absPath}]`);
      }
    }

    return { attachments, images, audios, transcripts, appendedRefs, missingIds };
  }

  async submitPrompt(params: ExecuteTurnParams): Promise<SubmitPromptResult> {
    const { repo } = this.deps;
    const session = repo.getSessionById(params.sessionId);
    if (!session || session.archived) {
      return { status: "rejected", reason: "not_found", message: "会话不存在或已归档" };
    }

    if (this.draining) {
      return {
        status: "rejected",
        reason: "draining",
        message: "服务正在平滑升级重启，请几秒后重试",
      };
    }

    const cleanReqId = params.requestId?.trim();
    const findDuplicate = (): SubmitPromptResult | undefined => {
      if (!cleanReqId) return;
      if (this.runningSessions.get(params.sessionId)?.requestId === cleanReqId) {
        return { status: "started", deduplicated: true };
      }
      return this.queue.findByRequestId(params.sessionId, cleanReqId);
    };
    const duplicate = findDuplicate();
    if (duplicate) return duplicate;

    // Validate & hydrate attachmentIds upfront so unresolved client IDs (e.g. "local-...")
    // fail fast with HTTP 400 instead of entering the queue and being silently dropped on dequeue.
    const runtimeView = this.deps.runtime.getRuntimeView(params.sessionId);
    const supportsImages = Boolean(runtimeView?.capabilities.supportsImages);
    const audioSupport = runtimeView?.capabilities.audioPromptSupport;
    let mergedAttachments: TurnAttachmentDto[] | undefined = params.attachments?.length
      ? [...params.attachments]
      : undefined;
    let resolvedForSteer:
      | {
          attachments: TurnAttachmentDto[];
          images: PromptImageInput[];
          audios: PromptAudioInput[];
          transcripts: string[];
          appendedRefs: string[];
          missingIds: string[];
        }
      | undefined;

    const isImmediateNativeSteer =
      this.runningSessions.has(params.sessionId) &&
      (params.whenBusy ?? "follow_up") === "steer" &&
      Boolean(this.deps.runtime.steerPrompt) &&
      Boolean(runtimeView?.capabilities.supportsNativeSteer);

    if (params.attachmentIds?.length && this.deps.workspace) {
      resolvedForSteer = await this.resolvePromptAttachmentIds(
        params.sessionId,
        session.workspaceRoot,
        params.attachmentIds,
        supportsImages,
        audioSupport,
        params.audioFallbackText,
        { transcribeAudio: isImmediateNativeSteer },
      );
      if (resolvedForSteer.missingIds.length > 0) {
        return {
          status: "rejected",
          reason: "invalid_attachment",
          message: "部分附件尚未上传完成或已失效，请等待上传完成后重试",
        };
      }
      const seen = new Set((mergedAttachments ?? []).map((a) => a.id));
      const combined = [...(mergedAttachments ?? [])];
      for (const att of resolvedForSteer.attachments) {
        if (!seen.has(att.id)) {
          seen.add(att.id);
          combined.push(att);
        }
      }
      if (combined.length > 0) {
        mergedAttachments = combined;
      }
      // Attachment resolution may yield while another copy of the request starts.
      const concurrent = findDuplicate();
      if (concurrent) return concurrent;
      if (this.draining) {
        return { status: "rejected", reason: "draining", message: "服务正在平滑升级重启，请几秒后重试" };
      }
    }

    const slot = this.runningSessions.get(params.sessionId);
    if (slot) {
      const busyMode = params.whenBusy ?? "follow_up";
      if (busyMode === "reject") {
        return {
          status: "rejected",
          reason: "busy",
          message: "当前会话正在生成中，请先停止或等待完成",
        };
      }

      const displayPrompt =
        (params.displayPrompt ?? params.promptText).trim() ||
        (mergedAttachments?.some((a) => a.kind === "audio") || params.audios?.length
          ? params.audioFallbackText?.trim()
            ? `🎙️ ${params.audioFallbackText.trim()}`
            : "🎙️ 语音消息"
          : params.images?.length || mergedAttachments?.some((a) => a.kind === "image")
            ? "请查看附图"
            : mergedAttachments?.length || params.attachmentIds?.length
              ? "请查看附件"
              : "");

      // Prefer native mid-turn steering (acp-client@^0.4.0) when supported — including resolved images, audio & file refs
      if (
        busyMode === "steer" &&
        this.deps.runtime.steerPrompt &&
        runtimeView?.capabilities.supportsNativeSteer
      ) {
        const steerImages: PromptImageInput[] = [
          ...(params.images ?? []),
          ...(resolvedForSteer?.images ?? []),
        ];
        const steerAudios: PromptAudioInput[] = [
          ...(params.audios ?? []),
          ...(resolvedForSteer?.audios ?? []),
        ];
        const steerFallbackText = [
          params.audioFallbackText?.trim(),
          ...(resolvedForSteer?.transcripts ?? []),
        ]
          .filter(Boolean)
          .join("\n");
        const steerRefs = resolvedForSteer?.appendedRefs ?? [];
        const steerTextParts = [params.promptText.trim()];
        if (steerAudios.length === 0 && steerFallbackText) {
          steerTextParts.push(steerFallbackText);
        }
        steerTextParts.push(...steerRefs);
        const steerPromptText = steerTextParts.filter(Boolean).join("\n\n") || displayPrompt;
        const steerOpts =
          steerImages.length || steerAudios.length || steerFallbackText
            ? {
                ...(steerImages.length ? { images: steerImages } : {}),
                ...(steerAudios.length ? { audios: steerAudios } : {}),
                ...(steerFallbackText ? { audioFallbackText: steerFallbackText } : {}),
              }
            : undefined;
        const steerRes = await this.deps.runtime.steerPrompt(
          params.sessionId,
          steerPromptText,
          steerOpts,
        );
        if (steerRes.ok) {
          return { status: "steered" };
        }
        // Only interrupt the turn that actually received the native steer attempt.
        if (slot !== this.runningSessions.get(params.sessionId)) {
          return this.submitPrompt({ ...params, whenBusy: "follow_up" });
        }
      }

      const queued = this.queue.enqueue({
        sessionId: params.sessionId,
        requestId: cleanReqId,
        mode: busyMode === "steer" ? "steer" : "follow_up",
        promptText: params.promptText,
        displayPrompt,
        attachments: mergedAttachments,
        attachmentIds: params.attachmentIds,
        images: params.images,
        channel: params.channel ?? session.channel,
        externalChatId: params.externalChatId ?? session.externalChatId,
        inboundExternalThreadId: params.inboundExternalThreadId ?? session.externalThreadId,
        chatId: params.chatId ?? session.chatId,
        inboundThreadId: params.inboundThreadId ?? session.threadId,
        replyToMessageId: params.replyToMessageId,
      });

      if (busyMode === "steer" && !queued.deduplicated) {
        await this.cancelTurnInternal(params.sessionId, { isSteer: true });
        return { ...queued, interruptedCurrent: true };
      }
      return queued;
    }

    const executeParams: ExecuteTurnParams = mergedAttachments
      ? { ...params, attachments: mergedAttachments }
      : params;
    void this.executeTurn(executeParams).catch((err) => {
      console.error("[tele_bot] Background turn execution error:", err);
    });
    return { status: "started" };
  }

  private resolveInboundTarget(
    params: ExecuteTurnParams,
    existing: ReturnType<SessionRepositoryPort["getSessionById"]>,
  ) {
    const channelId = params.channel ?? existing?.channel ?? "telegram";
    const externalChatId =
      params.externalChatId ??
      existing?.externalChatId ??
      String(params.chatId ?? existing?.chatId ?? 0);
    const inboundExternalThreadId =
      params.inboundExternalThreadId ??
      (params.inboundThreadId !== undefined && params.inboundThreadId > 0
        ? String(params.inboundThreadId)
        : existing?.externalThreadId ?? String(existing?.threadId ?? 0));
    return {
      channel: channelId,
      chatId: externalChatId,
      threadId: inboundExternalThreadId,
      legacyChatId: params.chatId ?? existing?.chatId ?? toLegacyNumericId(externalChatId),
      legacyThreadId:
        params.inboundThreadId ?? existing?.threadId ?? toLegacyNumericId(inboundExternalThreadId),
    };
  }

  async executeTurn(params: ExecuteTurnParams, claim?: PromptClaim): Promise<void> {
    const { repo, runtime, channels, eventBus } = this.deps;
    const existingSession = repo.getSessionById(params.sessionId);
    const inboundTarget = this.resolveInboundTarget(params, existingSession);
    const inboundChannel = channels?.get(inboundTarget.channel);

    if (this.draining) {
      await inboundChannel
        ?.sendNotice({
          target: inboundTarget,
          markdown: "🔄 服务正在平滑升级重启，待当前任务回复完成后立即切换（约 1~3 秒），请稍候重发。",
          fallbackPlain: "🔄 服务正在平滑升级重启，待当前任务完成后立即切换，请稍候重发。",
        })
        .catch(() => undefined);
      return;
    }

    if (this.runningSessions.has(params.sessionId)) {
      const busyMode = params.whenBusy ?? "follow_up";
      if (busyMode === "reject") {
        await inboundChannel
          ?.sendNotice({
            target: inboundTarget,
            markdown: "⏳ 当前会话正在执行上一轮任务，请等待完成或发送 `/stop` 中断后再试。",
            fallbackPlain: "⏳ 当前会话正在执行上一轮任务，请等待完成或发送 /stop 中断后再试。",
          })
          .catch(() => undefined);
        return;
      }

      const queued = await this.submitPrompt({ ...params, whenBusy: busyMode });
      if (queued.status === "steered") {
        await inboundChannel
          ?.sendNotice({
            target: inboundTarget,
            markdown: "⚡ **已原地注入纠偏指令**：当前任务将继续执行并立即采纳你的新指导。",
            fallbackPlain: "⚡ 已原地注入纠偏指令：当前任务将继续执行并立即采纳你的新指导。",
          })
          .catch(() => undefined);
      } else if (queued.status === "queued" && !queued.deduplicated) {
        const noticeMd = queued.interruptedCurrent
          ? "⚡ **已插队**：正在中断当前任务并优先执行你的新指令…"
          : `📥 **当前会话正在执行上一轮任务**，已将本条指令加入排队（第 ${queued.position} 位），本轮完成后自动执行。\n发送 \`/steer <内容>\` 可立即插队，发送 \`/queue\` 查看队列，或 \`/stop\` 停止当前任务。`;
        const noticePlain = queued.interruptedCurrent
          ? "⚡ 已插队，正在中断当前任务并优先执行新指令…"
          : `📥 当前会话正在执行上一轮任务，已加入排队（第 ${queued.position} 位），完成后自动执行。发送 /steer <内容> 可立即插队，或 /stop 停止当前任务。`;
        await inboundChannel
          ?.sendNotice({
            target: inboundTarget,
            markdown: noticeMd,
            fallbackPlain: noticePlain,
          })
          .catch(() => undefined);
      }
      return;
    }

    const cleanReqId = params.requestId?.trim();
    const slot = { requestId: cleanReqId, paused: false, cancelled: false };
    this.runningSessions.set(params.sessionId, slot);
    let failure: PromptFailure = "open";
    let emittedFinished = false;
    let handedOffToWorker = false;
    const startedAt = Date.now();

    // Emit an immediate synchronous bootstrap delta before awaiting openOrRestoreSession /
    // Telegram panel refresh so dequeued prompts hand off into the live thread with zero gap.
    const bootstrapDisplayPrompt =
      (params.displayPrompt ?? params.promptText).trim() ||
      (params.audios?.length || params.attachments?.some((a) => a.kind === "audio")
        ? params.audioFallbackText?.trim()
          ? `🎙️ ${params.audioFallbackText.trim()}`
          : "🎙️ 语音消息"
        : params.images?.length || params.attachments?.some((a) => a.kind === "image")
          ? "请查看附图"
          : params.attachments?.length || params.attachmentIds?.length
            ? "请查看附件"
            : "");
    eventBus.emit({
      type: "turn.delta",
      payload: {
        sessionId: params.sessionId,
        userPrompt: bootstrapDisplayPrompt,
        attachments:
          params.attachments && params.attachments.length > 0 ? params.attachments : undefined,
        startedAt,
        phase: "thinking",
        elapsedSec: 0,
        thoughtLength: 0,
        thoughtText: "",
        toolCount: 0,
        tools: [],
        answerLength: 0,
        answerMarkdown: "",
        answerPreview: "",
      },
    });

    try {
      const openRes = await runtime.openOrRestoreSession(params.sessionId);
      if (!openRes.ok) {
        if (["UNAUTHORIZED", "AUTH_REQUIRED"].includes(openRes.error.code) ||
            ("nextAction" in openRes.error && openRes.error.nextAction === "authenticate") ||
            runtime.getRuntimeView?.(params.sessionId)?.connectionStatus === "awaiting_auth") failure = "auth";
        await inboundChannel
          ?.sendNotice({
            target: inboundTarget,
            markdown: `❌ **无法连接会话**：\`${openRes.error.code}\` ${openRes.error.message}`,
            fallbackPlain: `❌ 无法连接会话 (${openRes.error.code}): ${openRes.error.message}`,
          })
          .catch((err) => {
            console.error("[tele_bot] Failed to send connection error notice:", err);
          });
        return;
      }

      failure = "prepare";
      const view = runtime.getRuntimeView(params.sessionId) ?? openRes.value;
      const target = sessionToChannelTarget(view.record);
      const channel = channels?.get(view.record.channel);

      const resolvedImages: PromptImageInput[] = [...(params.images ?? [])];
      const resolvedAudios: PromptAudioInput[] = [...(params.audios ?? [])];
      const resolvedAttachments: TurnAttachmentDto[] = [...(params.attachments ?? [])];
      const seenAttachmentIds = new Set(resolvedAttachments.map((a) => a.id));
      const appendedRefs: string[] = [];
      const transcripts: string[] = [];

      if (claim && params.attachmentIds?.length && !this.deps.workspace) {
        failure = "attachment";
        return;
      }
      if (params.attachmentIds?.length && this.deps.workspace) {
        const resolved = await this.resolvePromptAttachmentIds(
          params.sessionId,
          view.record.workspaceRoot,
          params.attachmentIds,
          view.capabilities.supportsImages,
          view.capabilities.audioPromptSupport,
          params.audioFallbackText,
        );
        if (claim && resolved.missingIds.length) {
          failure = "attachment";
          return;
        }
        for (const att of resolved.attachments) {
          if (!seenAttachmentIds.has(att.id)) {
            seenAttachmentIds.add(att.id);
            resolvedAttachments.push(att);
          }
        }
        resolvedImages.push(...resolved.images);
        resolvedAudios.push(...resolved.audios);
        transcripts.push(...resolved.transcripts);
        appendedRefs.push(...resolved.appendedRefs);
      }

      const combinedAudioFallbackText = [params.audioFallbackText?.trim(), ...transcripts]
        .filter(Boolean)
        .join("\n");
      const hasAudioAttachment =
        resolvedAudios.length > 0 || resolvedAttachments.some((a) => a.kind === "audio");

      const cleanDisplayPrompt =
        (params.displayPrompt ?? params.promptText).trim() ||
        (hasAudioAttachment
          ? combinedAudioFallbackText
            ? `🎙️ ${combinedAudioFallbackText}`
            : "🎙️ 语音消息"
          : resolvedAttachments.some((a) => a.kind === "image") || resolvedImages.length > 0
            ? "请查看附图"
            : resolvedAttachments.length > 0
              ? "请查看附件"
              : "");

      const promptParts: string[] = [params.promptText.trim()];
      if (resolvedAudios.length === 0 && combinedAudioFallbackText) {
        promptParts.push(
          params.promptText.trim()
            ? `[语音转写]\n${combinedAudioFallbackText}`
            : combinedAudioFallbackText,
        );
      }
      promptParts.push(...appendedRefs);
      const finalAcpPrompt =
        promptParts.filter(Boolean).join("\n\n") ||
        (resolvedAudios.length > 0 ? "" : cleanDisplayPrompt);

      runtime.ensureInitialAutoTitle(params.sessionId, cleanDisplayPrompt);

      await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);

      const saveOutputImage = this.createSaveOutputImage(view.record.workspaceRoot);

      const sameThread =
        inboundTarget.threadId === (target.threadId ?? "") &&
        inboundTarget.legacyThreadId === target.legacyThreadId;

      const delivery = channel?.createTurnDelivery({
        view,
        target,
        replyToMessageId: sameThread ? params.replyToMessageId : undefined,
        userPrompt: cleanDisplayPrompt,
        onCancelRequested: async () => {
          await this.cancelTurn(params.sessionId);
        },
      });

      const coordinator = new TurnStreamCoordinator({
        turnId: claim?.turnId,
        startedAt,
        view,
        userPrompt: cleanDisplayPrompt,
        attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
        repo,
        maxSavedTurnsPerSession: this.deps.maxSavedTurnsPerSession ?? 100,
        persistWithinMs: this.deps.persistWithinMs,
        saveOutputImage,
        onLiveDelta: (payload) => eventBus.emit({ type: "turn.delta", payload }),
        onTurnFinished: (turn) => {
          emittedFinished = true;
          eventBus.emit({
            type: "turn.finished",
            turnId: turn?.id ?? "",
            sessionId: params.sessionId,
            turn,
          });
        },
        delivery,
      });

      if (claim) {
        if (slot.cancelled || this.runningSessions.get(params.sessionId) !== slot) return;
        if (!repo.commitPendingClaim(coordinator.snapshotInput(), this.deps.maxSavedTurnsPerSession ?? 100)) return;
        claim = undefined; // From here on, recover by turnId only. Never replay a possibly submitted prompt.
      }
      this.activeCoordinators.set(params.sessionId, coordinator);
      coordinator.start();
      void channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
      eventBus.emit({ type: "session.updated", sessionId: params.sessionId });

      try {
        if (runtime.startDetachedTurn && runtime.subscribeTurn) {
          this.attachedTurnIds.add(coordinator.turnId);
          const started = await runtime.startDetachedTurn({
            sessionId: params.sessionId,
            turnId: coordinator.turnId,
            prompt: finalAcpPrompt,
            userPrompt: cleanDisplayPrompt,
            attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
            images: resolvedImages.length ? resolvedImages : undefined,
            audios: resolvedAudios.length ? resolvedAudios : undefined,
            ...(combinedAudioFallbackText ? { audioFallbackText: combinedAudioFallbackText } : {}),
            startedAt,
            channelMeta: {
              channel: inboundTarget.channel,
              externalChatId: inboundTarget.chatId,
              inboundExternalThreadId: inboundTarget.threadId,
              chatId: params.chatId,
              inboundThreadId: params.inboundThreadId,
              replyToMessageId: sameThread ? params.replyToMessageId : undefined,
              requestId: cleanReqId,
            },
          });

          if (!started.ok) {
            this.attachedTurnIds.delete(coordinator.turnId);
            await coordinator.finish({
              ok: false,
              error: started.error.message,
              isCancelled: started.error.code === "CANCELLED",
            });
          } else {
            await this.awaitSubscribedWorkerTurn({
              sessionId: params.sessionId,
              turnId: coordinator.turnId,
              coordinator,
              replayQuietly: false,
              onHandedOff: () => {
                handedOffToWorker = true;
              },
            });
            this.attachedTurnIds.delete(coordinator.turnId);
          }
        } else {
          const promptOpts =
            resolvedImages.length || resolvedAudios.length || combinedAudioFallbackText
              ? {
                  ...(resolvedImages.length ? { images: resolvedImages } : {}),
                  ...(resolvedAudios.length ? { audios: resolvedAudios } : {}),
                  ...(combinedAudioFallbackText
                    ? { audioFallbackText: combinedAudioFallbackText }
                    : {}),
                }
              : undefined;
          const promptRes = await runtime.sendPrompt(
            params.sessionId,
            finalAcpPrompt,
            promptOpts,
            {
              onEvent: (ev) => coordinator.onEvent(ev),
              onAutoApproved: (info) => coordinator.onAutoApproved(info),
            },
          );

          if (promptRes.ok) {
            await coordinator.finish({ ok: true });
          } else {
            await coordinator.finish({
              ok: false,
              error: promptRes.error.message,
              isCancelled: promptRes.error.code === "CANCELLED",
            });
          }
        }
      } finally {
        if (!handedOffToWorker) {
          this.activeCoordinators.delete(params.sessionId);
          await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
          eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
        }
      }
      if (handedOffToWorker) {
        emittedFinished = true;
      }
    } finally {
      if (claim && this.runningSessions.get(params.sessionId) === slot) {
        this.queue.fail(claim, slot.cancelled ? "prepare" : failure);
      }
      if (!emittedFinished) {
        emittedFinished = true;
        eventBus.emit({ type: "turn.finished", turnId: "", sessionId: params.sessionId });
        eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
      }
      if (!handedOffToWorker) {
        this.finalizeSessionTurnSlot(params.sessionId);
      }
    }
  }

  private async cancelTurnInternal(
    sessionId: string,
    opts?: { isSteer?: boolean },
  ): Promise<void> {
    const slot = this.runningSessions.get(sessionId);
    if (slot) {
      slot.paused = !opts?.isSteer;
      slot.cancelled = true;
    }
    this.activeCoordinators.get(sessionId)?.markCancelledByUser();
    await this.deps.runtime.cancelTurn(sessionId);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    await this.cancelTurnInternal(sessionId, { isSteer: false });
  }

  listTurns(sessionId: string, limit = 30, offset = 0): TurnRecord[] {
    const { limit: safeLimit, offset: safeOffset } = clampTurnPagination(limit, offset);
    return this.deps.repo.listTurnsBySession(sessionId, safeLimit, safeOffset);
  }

  getTurnDetail(
    turnId: string,
    userId?: PrincipalId | number,
  ): {
    turn: TurnRecord;
    session: SessionRuntimeSnapshot | null;
  } | null {
    const turn = this.deps.repo.getTurnById(turnId);
    if (!turn) return null;
    if (userId !== undefined) {
      const owning = this.deps.repo.getSessionById(turn.sessionId);
      if (!owning || !isSessionOwnedByUser(owning, userId)) {
        throw new SessionAccessDeniedError(turn.sessionId);
      }
    }
    const session = this.deps.runtime.getRuntimeView(turn.sessionId);
    return { turn, session };
  }
}
