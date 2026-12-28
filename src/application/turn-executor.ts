import type { EndStage } from "../ports/telemetry";
import type { SpanResult } from "../shared/telemetry";
import { type PromptFailure, type PromptAudioInput, type PromptImageInput } from "../domain/models";
import { sessionToChannelTarget, toLegacyNumericId } from "../domain/rules";
import type { ExecuteTurnParams, SubmitPromptResult } from "../ports/inbound";
import type { SessionRepositoryPort } from "../ports/outbound";
import type { TurnAttachmentDto } from "../shared/contracts";
import { DurablePromptQueue, type PromptClaim } from "./durable-prompt-queue";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";
import type { TurnServiceDeps } from "./turn-service";
import type { TurnRegistry } from "./turn-registry";
import type { PromptAttachments } from "./prompt-attachments";
import type { TurnRecovery } from "./turn-recovery";

export class TurnExecutor {
  constructor(
    private readonly deps: TurnServiceDeps,
    private readonly registry: TurnRegistry,
    private readonly attachments: PromptAttachments,
    private readonly queue: DurablePromptQueue,
    private readonly recovery: TurnRecovery,
    private readonly submitPrompt: (params: ExecuteTurnParams) => Promise<SubmitPromptResult>,
  ) {}

  private resolveInboundTarget(
    params: ExecuteTurnParams,
    existing: ReturnType<SessionRepositoryPort["getSessionById"]>,
  ) {
    const channelId = params.channel ?? existing?.channel ?? "telegram";
    const externalChatId =
      params.externalChatId ?? existing?.externalChatId ?? String(params.chatId ?? existing?.chatId ?? 0);
    const inboundExternalThreadId =
      params.inboundExternalThreadId ??
      (params.inboundThreadId !== undefined && params.inboundThreadId > 0
        ? String(params.inboundThreadId)
        : (existing?.externalThreadId ?? String(existing?.threadId ?? 0)));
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

    if (this.registry.isDraining()) {
      await inboundChannel
        ?.sendNotice({
          target: inboundTarget,
          markdown: "🔄 服务正在平滑升级重启，待当前任务回复完成后立即切换（约 1~3 秒），请稍候重发。",
          fallbackPlain: "🔄 服务正在平滑升级重启，待当前任务完成后立即切换，请稍候重发。",
        })
        .catch(() => undefined);
      return;
    }

    if (this.registry.isSessionTurnRunning(params.sessionId)) {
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
    const slot = this.registry.acquire(params.sessionId, cleanReqId);
    let failure: PromptFailure = "open";
    let emittedFinished = false;
    let handedOffToWorker = false;
    const startedAt = Date.now();
    const trace = this.deps.telemetry?.begin(params.sessionId, startedAt, claim?.queuedAt);
    let result: SpanResult = "error";
    let pendingStage: EndStage | undefined;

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
      initial: true,
      payload: {
        sessionId: params.sessionId,
        ...(cleanReqId ? { requestId: cleanReqId } : {}),
        userPrompt: bootstrapDisplayPrompt,
        attachments: params.attachments && params.attachments.length > 0 ? params.attachments : undefined,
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
      pendingStage = trace?.stage("session.open");
      const openRes = await runtime.openOrRestoreSession(params.sessionId);
      pendingStage?.(openRes.ok ? "ok" : "error");
      pendingStage = undefined;
      if (!openRes.ok) {
        if (
          ["UNAUTHORIZED", "AUTH_REQUIRED"].includes(openRes.error.code) ||
          ("nextAction" in openRes.error && openRes.error.nextAction === "authenticate") ||
          runtime.getRuntimeView?.(params.sessionId)?.connectionStatus === "awaiting_auth"
        )
          failure = "auth";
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
      pendingStage = trace?.stage("turn.prepare");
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
        const resolved = await this.attachments.resolvePromptAttachmentIds(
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
          params.promptText.trim() ? `[语音转写]\n${combinedAudioFallbackText}` : combinedAudioFallbackText,
        );
      }
      promptParts.push(...appendedRefs);
      const finalAcpPrompt =
        promptParts.filter(Boolean).join("\n\n") || (resolvedAudios.length > 0 ? "" : cleanDisplayPrompt);

      runtime.ensureInitialAutoTitle(params.sessionId, cleanDisplayPrompt);

      await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);

      const saveOutputImage = this.attachments.createSaveOutputImage(view.record.workspaceRoot);

      const sameThread =
        inboundTarget.threadId === (target.threadId ?? "") &&
        inboundTarget.legacyThreadId === target.legacyThreadId;

      const delivery = channel?.createTurnDelivery({
        view,
        target,
        replyToMessageId: sameThread ? params.replyToMessageId : undefined,
        userPrompt: cleanDisplayPrompt,
        onCancelRequested: async () => {
          await this.registry.cancelTurn(params.sessionId);
        },
      });

      const coordinator = new TurnStreamCoordinator({
        trace,
        turnId: claim?.turnId,
        requestId: cleanReqId,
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
          result = turn?.phase === "done" ? "ok" : turn?.phase === "stopped" ? "stopped" : "error";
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
        if (slot.cancelled || this.registry.slot(params.sessionId) !== slot) return;
        if (!repo.commitPendingClaim(coordinator.snapshotInput(), this.deps.maxSavedTurnsPerSession ?? 100))
          return;
        claim = undefined; // From here on, recover by turnId only. Never replay a possibly submitted prompt.
      }
      pendingStage?.("ok");
      pendingStage = undefined;
      this.registry.attach(params.sessionId, coordinator);
      coordinator.start();
      void channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
      eventBus.emit({ type: "session.updated", sessionId: params.sessionId });

      try {
        if (runtime.startDetachedTurn && runtime.subscribeTurn) {
          await this.recovery.dispatch(
            {
              sessionId: params.sessionId,
              turnId: coordinator.turnId,
              traceparent: trace?.traceparent,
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
            },
            coordinator,
            () => {
              handedOffToWorker = true;
            },
          );
        } else {
          const promptOpts =
            resolvedImages.length || resolvedAudios.length || combinedAudioFallbackText
              ? {
                  ...(resolvedImages.length ? { images: resolvedImages } : {}),
                  ...(resolvedAudios.length ? { audios: resolvedAudios } : {}),
                  ...(combinedAudioFallbackText ? { audioFallbackText: combinedAudioFallbackText } : {}),
                }
              : undefined;
          trace?.startAgent();
          const promptRes = await runtime.sendPrompt(params.sessionId, finalAcpPrompt, promptOpts, {
            onEvent: (ev) => {
              trace?.observe(ev);
              coordinator.onEvent(ev);
            },
            onAutoApproved: (info) => coordinator.onAutoApproved(info),
          });

          trace?.endAgent(promptRes.ok ? "ok" : promptRes.error.code === "CANCELLED" ? "stopped" : "error");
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
      } catch (error) {
        result = "error";
        trace?.endAgent("error");
        if (emittedFinished) throw error;
        this.registry.pause(params.sessionId);
        await coordinator.finish({
          ok: false,
          interrupted: true,
          error: "无法确认执行结果，请检查任务状态后再决定是否重试。",
        });
      } finally {
        if (!handedOffToWorker) {
          this.registry.detach(params.sessionId);
          await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
          eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
        }
      }
      if (handedOffToWorker) {
        emittedFinished = true;
      }
    } finally {
      pendingStage?.("error");
      trace?.finish(handedOffToWorker ? "incomplete" : slot.cancelled ? "stopped" : result);
      if (claim && this.registry.slot(params.sessionId) === slot) {
        this.queue.fail(claim, slot.cancelled ? "prepare" : failure);
      }
      if (!emittedFinished) {
        emittedFinished = true;
        eventBus.emit({ type: "turn.finished", turnId: "", sessionId: params.sessionId });
        eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
      }
      if (!handedOffToWorker) {
        this.registry.release(params.sessionId);
      }
    }
  }
}
