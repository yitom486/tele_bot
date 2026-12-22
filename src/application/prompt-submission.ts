import { type PromptAudioInput, type PromptImageInput } from "../domain/models";
import type { ExecuteTurnParams, SubmitPromptResult } from "../ports/inbound";
import type { TurnAttachmentDto } from "../shared/contracts";
import { projectInvocation } from "../shared/project-config";
import { DurablePromptQueue } from "./durable-prompt-queue";
import type { TurnServiceDeps } from "./turn-service";
import type { TurnRegistry } from "./turn-registry";
import type { PromptAttachments } from "./prompt-attachments";

export class PromptSubmission {
  constructor(
    private readonly deps: TurnServiceDeps,
    private readonly registry: TurnRegistry,
    private readonly attachments: PromptAttachments,
    private readonly queue: DurablePromptQueue,
    private readonly executeTurn: (params: ExecuteTurnParams) => Promise<void>,
  ) {}

  async submitPrompt(params: ExecuteTurnParams): Promise<SubmitPromptResult> {
    const { repo } = this.deps;
    const session = repo.getSessionById(params.sessionId);
    if (!session || session.archived) {
      return { status: "rejected", reason: "not_found", message: "会话不存在或已归档" };
    }

    if (this.registry.isDraining()) {
      return {
        status: "rejected",
        reason: "draining",
        message: "服务正在平滑升级重启，请几秒后重试",
      };
    }

    const cleanReqId = params.requestId?.trim();
    const findDuplicate = (): SubmitPromptResult | undefined => {
      if (!cleanReqId) return;
      if (this.registry.slot(params.sessionId)?.requestId === cleanReqId) {
        return { status: "started", deduplicated: true };
      }
      return this.queue.findByRequestId(params.sessionId, cleanReqId);
    };
    const duplicate = findDuplicate();
    if (duplicate) return duplicate;

    // Validate & hydrate attachmentIds upfront so unresolved client IDs (e.g. "local-...")
    // fail fast with HTTP 400 instead of entering the queue and being silently dropped on dequeue.
    const runtimeView = this.deps.runtime.getRuntimeView(params.sessionId);
    // Project commands must be validated and expanded by the host on their own turn.
    const mode = params.whenBusy === "steer" && projectInvocation(params.promptText)
      ? "follow_up" : params.whenBusy ?? "follow_up";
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
      this.registry.isSessionTurnRunning(params.sessionId) &&
      mode === "steer" &&
      Boolean(this.deps.runtime.steerPrompt) &&
      Boolean(runtimeView?.capabilities.supportsNativeSteer);

    if (params.attachmentIds?.length && this.deps.workspace) {
      resolvedForSteer = await this.attachments.resolvePromptAttachmentIds(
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
      if (this.registry.isDraining()) {
        return { status: "rejected", reason: "draining", message: "服务正在平滑升级重启，请几秒后重试" };
      }
    }

    const slot = this.registry.slot(params.sessionId);
    if (slot) {
      const busyMode = mode;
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
        const steerFallbackText = [params.audioFallbackText?.trim(), ...(resolvedForSteer?.transcripts ?? [])]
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
        const steerRes = await this.deps.runtime.steerPrompt(params.sessionId, steerPromptText, steerOpts);
        if (steerRes.ok) {
          return { status: "steered" };
        }
        // Only interrupt the turn that actually received the native steer attempt.
        if (slot !== this.registry.slot(params.sessionId)) {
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
        await this.registry.cancel(params.sessionId, { isSteer: true });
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
}
