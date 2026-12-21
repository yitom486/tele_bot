import { type PromptAudioInput, type PromptImageInput } from "../domain/models";
import type { AudioPromptSupportDto, TurnAttachmentDto, TurnOutputImageDto } from "../shared/contracts";
import type { TurnServiceDeps } from "./turn-service";
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_AUDIO_BYTES = 15 * 1024 * 1024;
const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export class PromptAttachments {
  constructor(private readonly deps: Pick<TurnServiceDeps, "workspace" | "speechToText" | "repo">) {}

  createSaveOutputImage(workspaceRoot: string) {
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

  private buildSttContextHint(sessionId: string, workspaceRoot: string): string {
    const lines: string[] = [];
    const workspaceName = workspaceRoot
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop();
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

  async resolvePromptAttachmentIds(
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
      const file = await this.deps.workspace.resolveSessionAttachment(workspaceRoot, attId).catch(() => null);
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
}
