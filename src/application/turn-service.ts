import {
  SessionAccessDeniedError,
  type PendingPromptRecord,
  type PrincipalId,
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
  SessionRepositoryPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type {
  QueuedPromptDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
} from "../shared/contracts";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";

export type { ExecuteTurnParams, SubmitPromptResult };

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function parseJsonArraySafe<T>(raw?: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function toQueuedPromptDto(record: PendingPromptRecord): QueuedPromptDto {
  const attachments = parseJsonArraySafe<TurnAttachmentDto>(record.attachmentsJson);
  const attachmentIds = parseJsonArraySafe<string>(record.attachmentIdsJson);
  const images = parseJsonArraySafe<PromptImageInput>(record.imagesJson);
  return {
    id: record.id,
    sessionId: record.sessionId,
    requestId: record.requestId,
    mode: record.mode,
    priority: record.priority,
    promptText: record.promptText,
    displayPrompt: record.displayPrompt,
    attachmentCount: Math.max(attachments.length, attachmentIds.length, images.length),
    createdAt: record.createdAt,
  };
}

function pendingRecordToExecuteParams(record: PendingPromptRecord): ExecuteTurnParams {
  const attachments = parseJsonArraySafe<TurnAttachmentDto>(record.attachmentsJson);
  const attachmentIds = parseJsonArraySafe<string>(record.attachmentIdsJson);
  const images = parseJsonArraySafe<PromptImageInput>(record.imagesJson);
  return {
    channel: record.channel,
    externalChatId: record.externalChatId || undefined,
    inboundExternalThreadId: record.inboundExternalThreadId || undefined,
    chatId: record.chatId ?? undefined,
    inboundThreadId: record.inboundThreadId ?? undefined,
    sessionId: record.sessionId,
    promptText: record.promptText,
    displayPrompt: record.displayPrompt,
    attachments: attachments.length > 0 ? attachments : undefined,
    attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
    images: images.length > 0 ? images : undefined,
    replyToMessageId: record.replyToMessageId ?? undefined,
    requestId: record.requestId ?? undefined,
  };
}

export interface TurnServiceDeps {
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  channels?: ChannelRegistryPort;
  eventBus: EventBusPort;
  workspace?: WorkspaceFsPort;
  maxSavedTurnsPerSession?: number;
  persistWithinMs?: number;
}

/**
 * Channel-agnostic turn execution, streaming coordination, durable follow-up/steer queue,
 * cancellation, and persisted turn queries.
 */
export class TurnService implements TurnUseCases {
  private readonly runningSessions = new Set<string>();
  private readonly runningRequestIds = new Map<string, string>();
  private readonly activeCoordinators = new Map<string, TurnStreamCoordinator>();
  private readonly steerPendingSessions = new Set<string>();
  private readonly manualCancelSessions = new Set<string>();
  private draining = false;
  private readonly drainWaiters = new Set<() => void>();

  constructor(private readonly deps: TurnServiceDeps) {}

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

  private emitQueueUpdated(sessionId: string): QueuedPromptDto[] {
    const items = this.listQueuedPrompts(sessionId);
    this.deps.eventBus.emit({ type: "queue.updated", sessionId, items });
    return items;
  }

  listQueuedPrompts(sessionId: string): QueuedPromptDto[] {
    return this.deps.repo.listPendingPrompts(sessionId).map(toQueuedPromptDto);
  }

  listAllQueuedPromptsForUser(userId: PrincipalId | number): QueuedPromptDto[] {
    const all = this.deps.repo.listAllPendingPrompts();
    const out: QueuedPromptDto[] = [];
    for (const rec of all) {
      const session = this.deps.repo.getSessionById(rec.sessionId);
      if (!session || session.archived) continue;
      if (!isSessionOwnedByUser(session, userId)) continue;
      out.push(toQueuedPromptDto(rec));
    }
    return out;
  }

  cancelQueuedPrompt(sessionId: string, queueId: string): boolean {
    const deleted = this.deps.repo.deletePendingPrompt(sessionId, queueId);
    if (deleted) {
      this.emitQueueUpdated(sessionId);
    }
    return deleted;
  }

  clearQueuedPrompts(sessionId: string): number {
    const count = this.deps.repo.clearPendingPrompts(sessionId);
    if (count > 0) {
      this.emitQueueUpdated(sessionId);
    }
    return count;
  }

  async promoteQueuedPrompt(
    sessionId: string,
    queueId: string,
  ): Promise<{ ok: boolean; item?: QueuedPromptDto }> {
    const promoted = this.deps.repo.promotePendingPrompt(sessionId, queueId);
    if (!promoted) {
      return { ok: false };
    }
    this.emitQueueUpdated(sessionId);

    if (this.runningSessions.has(sessionId)) {
      this.manualCancelSessions.delete(sessionId);
      this.steerPendingSessions.add(sessionId);
      await this.cancelTurnInternal(sessionId, { isSteer: true });
      return { ok: true, item: toQueuedPromptDto(promoted) };
    }

    if (!this.draining) {
      const next = this.deps.repo.popNextPendingPrompt(sessionId);
      if (next) {
        void this.executeTurn(pendingRecordToExecuteParams(next)).catch((err) => {
          console.error("[tele_bot] Promoted queued turn error:", err);
        });
        this.emitQueueUpdated(sessionId);
      }
    }
    return { ok: true, item: toQueuedPromptDto(promoted) };
  }

  recoverOnStartup(): { interruptedTurns: number; pendingSessions: string[] } {
    const interruptedTurns = this.deps.repo.markInterruptedTurns();
    const allPending = this.deps.repo.listAllPendingPrompts();
    const pendingSessionSet = new Set<string>();
    for (const item of allPending) {
      const session = this.deps.repo.getSessionById(item.sessionId);
      if (!session || session.archived) {
        this.deps.repo.clearPendingPrompts(item.sessionId);
        continue;
      }
      pendingSessionSet.add(item.sessionId);
    }

    const pendingSessions = [...pendingSessionSet];
    if (!this.draining) {
      for (const sessionId of pendingSessions) {
        if (this.runningSessions.has(sessionId)) continue;
        const next = this.deps.repo.popNextPendingPrompt(sessionId);
        if (!next) continue;
        void this.executeTurn(pendingRecordToExecuteParams(next)).catch((err) => {
          console.error("[tele_bot] Startup recovered queued turn error:", err);
        });
        this.emitQueueUpdated(sessionId);
      }
    }

    return { interruptedTurns, pendingSessions };
  }

  private async resolvePromptAttachmentIds(
    workspaceRoot: string,
    attachmentIds: string[],
    supportsImages: boolean,
  ): Promise<{
    attachments: TurnAttachmentDto[];
    images: PromptImageInput[];
    appendedRefs: string[];
    missingIds: string[];
  }> {
    const attachments: TurnAttachmentDto[] = [];
    const images: PromptImageInput[] = [];
    const appendedRefs: string[] = [];
    const missingIds: string[] = [];

    if (!this.deps.workspace || attachmentIds.length === 0) {
      return { attachments, images, appendedRefs, missingIds };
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
      } else {
        appendedRefs.push(`[用户上传文件已保存至: ${file.absPath}]`);
      }
    }

    return { attachments, images, appendedRefs, missingIds };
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
    if (cleanReqId) {
      if (this.runningRequestIds.get(params.sessionId) === cleanReqId) {
        return { status: "started", deduplicated: true };
      }
      const existingQueued = repo.getPendingPromptByRequestId(params.sessionId, cleanReqId);
      if (existingQueued) {
        const list = this.listQueuedPrompts(params.sessionId);
        const idx = list.findIndex((i) => i.id === existingQueued.id);
        return {
          status: "queued",
          item: toQueuedPromptDto(existingQueued),
          position: idx >= 0 ? idx + 1 : list.length,
          deduplicated: true,
        };
      }
    }

    // Validate & hydrate attachmentIds upfront so unresolved client IDs (e.g. "local-...")
    // fail fast with HTTP 400 instead of entering the queue and being silently dropped on dequeue.
    const runtimeView = this.deps.runtime.getRuntimeView(params.sessionId);
    const supportsImages = Boolean(runtimeView?.capabilities.supportsImages);
    let mergedAttachments: TurnAttachmentDto[] | undefined = params.attachments?.length
      ? [...params.attachments]
      : undefined;
    let resolvedForSteer:
      | {
          attachments: TurnAttachmentDto[];
          images: PromptImageInput[];
          appendedRefs: string[];
          missingIds: string[];
        }
      | undefined;

    if (params.attachmentIds?.length && this.deps.workspace) {
      resolvedForSteer = await this.resolvePromptAttachmentIds(
        session.workspaceRoot,
        params.attachmentIds,
        supportsImages,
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
    }

    if (this.runningSessions.has(params.sessionId)) {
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
        (params.images?.length || mergedAttachments?.some((a) => a.kind === "image")
          ? "请查看附图"
          : mergedAttachments?.length || params.attachmentIds?.length
            ? "请查看附件"
            : "");

      // Prefer native mid-turn steering (acp-client@^0.4.0) when supported — including resolved images & file refs
      if (
        busyMode === "steer" &&
        this.deps.runtime.steerPrompt &&
        runtimeView?.capabilities.supportsNativeSteer
      ) {
        const steerImages: PromptImageInput[] = [
          ...(params.images ?? []),
          ...(resolvedForSteer?.images ?? []),
        ];
        const steerRefs = resolvedForSteer?.appendedRefs ?? [];
        const steerPromptText =
          [params.promptText.trim(), ...steerRefs].filter(Boolean).join("\n\n") || displayPrompt;
        const steerRes = await this.deps.runtime.steerPrompt(
          params.sessionId,
          steerPromptText,
          steerImages.length ? { images: steerImages } : undefined,
        );
        if (steerRes.ok) {
          return { status: "steered" };
        }
      }

      const { record, deduplicated } = repo.enqueuePendingPrompt({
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

      const list = this.emitQueueUpdated(params.sessionId);
      const pos = Math.max(1, list.findIndex((i) => i.id === record.id) + 1);

      if (busyMode === "steer" && !deduplicated) {
        this.manualCancelSessions.delete(params.sessionId);
        this.steerPendingSessions.add(params.sessionId);
        await this.cancelTurnInternal(params.sessionId, { isSteer: true });
        return {
          status: "queued",
          item: toQueuedPromptDto(record),
          position: pos,
          deduplicated: false,
          interruptedCurrent: true,
        };
      }

      return {
        status: "queued",
        item: toQueuedPromptDto(record),
        position: pos,
        deduplicated,
      };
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

  async executeTurn(params: ExecuteTurnParams): Promise<void> {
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

    this.runningSessions.add(params.sessionId);
    const cleanReqId = params.requestId?.trim();
    if (cleanReqId) {
      this.runningRequestIds.set(params.sessionId, cleanReqId);
    }
    this.manualCancelSessions.delete(params.sessionId);
    let emittedFinished = false;
    const startedAt = Date.now();

    // Emit an immediate synchronous bootstrap delta before awaiting openOrRestoreSession /
    // Telegram panel refresh so dequeued prompts hand off into the live thread with zero gap.
    const bootstrapDisplayPrompt =
      (params.displayPrompt ?? params.promptText).trim() ||
      (params.images?.length || params.attachments?.some((a) => a.kind === "image")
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

      const view = runtime.getRuntimeView(params.sessionId) ?? openRes.value;
      const target = sessionToChannelTarget(view.record);
      const channel = channels?.get(view.record.channel);

      const resolvedImages: PromptImageInput[] = [...(params.images ?? [])];
      const resolvedAttachments: TurnAttachmentDto[] = [...(params.attachments ?? [])];
      const seenAttachmentIds = new Set(resolvedAttachments.map((a) => a.id));
      const appendedRefs: string[] = [];

      if (params.attachmentIds?.length && this.deps.workspace) {
        const resolved = await this.resolvePromptAttachmentIds(
          view.record.workspaceRoot,
          params.attachmentIds,
          view.capabilities.supportsImages,
        );
        for (const att of resolved.attachments) {
          if (!seenAttachmentIds.has(att.id)) {
            seenAttachmentIds.add(att.id);
            resolvedAttachments.push(att);
          }
        }
        resolvedImages.push(...resolved.images);
        appendedRefs.push(...resolved.appendedRefs);
      }

      const cleanDisplayPrompt =
        (params.displayPrompt ?? params.promptText).trim() ||
        (resolvedAttachments.some((a) => a.kind === "image") || resolvedImages.length > 0
          ? "请查看附图"
          : resolvedAttachments.length > 0
            ? "请查看附件"
            : "");
      const finalAcpPrompt =
        [params.promptText.trim(), ...appendedRefs].filter(Boolean).join("\n\n") ||
        cleanDisplayPrompt;

      runtime.ensureInitialAutoTitle(params.sessionId, cleanDisplayPrompt);

      await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);

      const saveOutputImage = this.deps.workspace
        ? async (img: {
            mimeType: string;
            data: string;
            index: number;
          }): Promise<TurnOutputImageDto | null> => {
            try {
              const ext = img.mimeType.split("/")[1]?.split("+")[0] || "png";
              const saved = await this.deps.workspace!.saveSessionAttachment(
                view.record.workspaceRoot,
                {
                  fileName: `agent-image-${img.index}.${ext}`,
                  mimeType: img.mimeType,
                  data: Buffer.from(img.data, "base64"),
                  prefix: "out",
                },
              );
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
          }
        : undefined;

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

      this.activeCoordinators.set(params.sessionId, coordinator);
      coordinator.start();
      void channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
      eventBus.emit({ type: "session.updated", sessionId: params.sessionId });

      try {
        const promptRes = await runtime.sendPrompt(
          params.sessionId,
          finalAcpPrompt,
          resolvedImages.length ? { images: resolvedImages } : undefined,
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
      } finally {
        this.activeCoordinators.delete(params.sessionId);
        await channel?.refreshControlPanel?.(params.sessionId).catch(() => undefined);
        eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
      }
    } finally {
      if (!emittedFinished) {
        emittedFinished = true;
        eventBus.emit({ type: "turn.finished", turnId: "", sessionId: params.sessionId });
        eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
      }
      this.runningSessions.delete(params.sessionId);
      this.runningRequestIds.delete(params.sessionId);

      const shouldSteerNext = this.steerPendingSessions.delete(params.sessionId);
      const wasManualCancel = this.manualCancelSessions.delete(params.sessionId);

      if (!this.draining && (shouldSteerNext || !wasManualCancel)) {
        const next = repo.popNextPendingPrompt(params.sessionId);
        if (next) {
          void this.executeTurn(pendingRecordToExecuteParams(next)).catch((err) => {
            console.error("[tele_bot] Queued follow-up turn error:", err);
          });
          this.emitQueueUpdated(params.sessionId);
        }
      }

      if (this.runningSessions.size === 0 && this.drainWaiters.size > 0) {
        for (const resolve of this.drainWaiters) resolve();
        this.drainWaiters.clear();
      }
    }
  }

  private async cancelTurnInternal(
    sessionId: string,
    opts?: { isSteer?: boolean },
  ): Promise<void> {
    if (!opts?.isSteer) {
      this.manualCancelSessions.add(sessionId);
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
