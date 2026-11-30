import {
  SessionAccessDeniedError,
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
import type { ExecuteTurnParams, TurnUseCases } from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelRegistryPort,
  EventBusPort,
  SessionRepositoryPort,
  WorkspaceFsPort,
} from "../ports/outbound";
import type { TurnAttachmentDto, TurnOutputImageDto } from "../shared/contracts";
import { TurnStreamCoordinator } from "./turn-stream-coordinator";

export type { ExecuteTurnParams };

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface TurnServiceDeps {
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  channels?: ChannelRegistryPort;
  eventBus: EventBusPort;
  workspace?: WorkspaceFsPort;
  maxSavedTurnsPerSession?: number;
}

/**
 * Channel-agnostic turn execution, streaming coordination, cancellation, and persisted turn queries.
 */
export class TurnService implements TurnUseCases {
  private readonly runningSessions = new Set<string>();
  private readonly activeCoordinators = new Map<string, TurnStreamCoordinator>();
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
      await inboundChannel
        ?.sendNotice({
          target: inboundTarget,
          markdown: "⏳ 当前会话正在执行上一轮任务，请等待完成或发送 `/stop` 中断后再试。",
          fallbackPlain: "⏳ 当前会话正在执行上一轮任务，请等待完成或发送 /stop 中断后再试。",
        })
        .catch(() => undefined);
      return;
    }

    this.runningSessions.add(params.sessionId);
    let emittedFinished = false;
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
      const appendedRefs: string[] = [];

      if (params.attachmentIds?.length && this.deps.workspace) {
        const uniqueIds = [...new Set(params.attachmentIds)].slice(0, 10);
        for (const attId of uniqueIds) {
          const file = await this.deps.workspace
            .resolveSessionAttachment(view.record.workspaceRoot, attId)
            .catch(() => null);
          if (!file) continue;

          resolvedAttachments.push({
            id: file.id,
            kind: file.kind,
            name: file.fileName,
            mimeType: file.mimeType,
            size: file.size,
            relPath: file.relPath,
          });

          const canInlineImage =
            file.kind === "image" &&
            view.capabilities.supportsImages &&
            INLINE_IMAGE_MIMES.has(file.mimeType) &&
            file.data.byteLength <= MAX_INLINE_IMAGE_BYTES;

          if (canInlineImage) {
            resolvedImages.push({
              mimeType: file.mimeType,
              data: file.data.toString("base64"),
            });
          } else if (file.kind === "image") {
            appendedRefs.push(`[用户上传图片已保存至: ${file.absPath}]`);
          } else {
            appendedRefs.push(`[用户上传文件已保存至: ${file.absPath}]`);
          }
        }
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
        view,
        userPrompt: cleanDisplayPrompt,
        attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
        repo,
        maxSavedTurnsPerSession: this.deps.maxSavedTurnsPerSession ?? 100,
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
      if (this.runningSessions.size === 0 && this.drainWaiters.size > 0) {
        for (const resolve of this.drainWaiters) resolve();
        this.drainWaiters.clear();
      }
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.activeCoordinators.get(sessionId)?.markCancelledByUser();
    await this.deps.runtime.cancelTurn(sessionId);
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
