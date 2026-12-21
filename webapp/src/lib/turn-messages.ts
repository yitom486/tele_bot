import type { CompleteAttachment, ThreadMessageLike } from "@assistant-ui/react";
import { buildAttachmentUrl } from "@/lib/api";
import { isTurnInProgress } from "@/lib/realtime-sync";
import { resolveToolCallResult } from "@/lib/queue-state";
import type {
  ToolTraceItemDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnRecordDto,
  TurnSegmentDto,
} from "@shared/contracts";

export type MessageContentPart = Exclude<ThreadMessageLike["content"], string>[number];

export function parseJsonArray<T>(raw?: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function toCompleteAttachments(
  sessionId: string,
  attachments: TurnAttachmentDto[],
): CompleteAttachment[] {
  return attachments.map((att) => {
    if (att.kind === "image") {
      return {
        id: att.id,
        type: "image",
        name: att.name,
        contentType: att.mimeType,
        status: { type: "complete" },
        content: [
          {
            type: "image",
            image: buildAttachmentUrl(sessionId, att.id),
            filename: att.name,
          },
        ],
      };
    }
    if (att.kind === "audio") {
      return {
        id: att.id,
        type: "file",
        name: att.name,
        contentType: att.mimeType,
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: buildAttachmentUrl(sessionId, att.id),
            mimeType: att.mimeType,
            filename: att.name,
          },
        ],
      };
    }
    return {
      id: att.id,
      type: "file",
      name: att.name,
      contentType: att.mimeType,
      status: { type: "complete" },
      content: [
        {
          type: "file",
          data: buildAttachmentUrl(sessionId, att.id, { download: true }),
          mimeType: att.mimeType,
          filename: att.name,
        },
      ],
    };
  });
}

function buildToolCallPart(t: ToolTraceItemDto, isStreaming: boolean): MessageContentPart {
  const result = resolveToolCallResult(t, isStreaming);
  const args: Record<string, unknown> = {
    status: t.status,
    ...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
    ...(t.concurrencyAtStart !== undefined ? { concurrencyAtStart: t.concurrencyAtStart } : {}),
    ...(t.approvalOnly ? { approvalOnly: true } : {}),
  };
  if (t.kind) args.kind = t.kind;
  if (t.command) args.command = t.command;
  if (typeof t.exitCode === "number") args.exitCode = t.exitCode;
  if (t.filePath) args.filePath = t.filePath;
  if (t.diffPreview) args.diffPreview = t.diffPreview;
  if (t.approvalNote) args.approvalNote = t.approvalNote;
  if (t.opsCard) args.opsCard = t.opsCard;
  if (t.subagentMeta) args.subagentMeta = t.subagentMeta;
  return {
    type: "tool-call",
    toolCallId: t.id,
    toolName: t.title,
    args: args as Record<string, never>,
    argsText: t.detail ?? "",
    ...(result !== undefined ? { result } : {}),
    isError: t.status === "failed",
  };
}

export function buildAssistantContent(params: {
  sessionId: string;
  thoughtText: string;
  tools: ToolTraceItemDto[];
  answerMarkdown: string;
  outputImages?: TurnOutputImageDto[];
  segments?: TurnSegmentDto[];
  errorMessage?: string | null;
  isStreaming: boolean;
}): MessageContentPart[] {
  const parts: MessageContentPart[] = [];

  if (params.segments && params.segments.length > 0) {
    const toolById = new Map(params.tools.map((t) => [t.id, t]));
    const renderedToolIds = new Set<string>();
    const renderedImageIds = new Set<string>();

    for (const seg of params.segments) {
      if (seg.type === "thought") {
        if (seg.text.trim()) {
          parts.push({
            type: "reasoning",
            id: seg.id,
            text: seg.text,
          } as MessageContentPart);
        }
      } else if (seg.type === "text") {
        if (seg.text.trim()) {
          parts.push({
            type: "text",
            id: seg.id,
            text: seg.text,
          } as MessageContentPart);
        }
      } else if (seg.type === "tool") {
        const tool = toolById.get(seg.toolCallId);
        if (tool && tool.kind !== "plan_proposed") {
          renderedToolIds.add(tool.id);
          parts.push(buildToolCallPart(tool, params.isStreaming));
        }
      } else if (seg.type === "image") {
        renderedImageIds.add(seg.image.id);
        parts.push({
          type: "image",
          id: seg.id,
          image: buildAttachmentUrl(params.sessionId, seg.image.id),
          filename: seg.image.name,
        } as MessageContentPart);
      }
    }

    for (const t of params.tools) {
      if (t.kind !== "plan_proposed" && !renderedToolIds.has(t.id)) {
        parts.push(buildToolCallPart(t, params.isStreaming));
      }
    }
    for (const img of params.outputImages ?? []) {
      if (!renderedImageIds.has(img.id)) {
        parts.push({
          type: "image",
          id: `out-img-${img.id}`,
          image: buildAttachmentUrl(params.sessionId, img.id),
          filename: img.name,
        } as MessageContentPart);
      }
    }

    if (parts.length === 0) {
      if (params.isStreaming) {
        parts.push({
          type: "reasoning",
          id: "reasoning-main",
          text: "正在思考并规划任务，请稍候…",
        } as MessageContentPart);
      } else {
        parts.push({
          type: "text",
          id: "answer-main",
          text: params.errorMessage ? `❌ ${params.errorMessage}` : "_（无正文内容）_",
        } as MessageContentPart);
      }
    }
    return parts;
  }

  // Legacy fallback for historical turns or older servers without chronological segments
  if (params.thoughtText) {
    parts.push({
      type: "reasoning",
      id: "reasoning-main",
      text: params.thoughtText,
    } as MessageContentPart);
  } else if (params.isStreaming && params.tools.length === 0 && !params.answerMarkdown) {
    parts.push({
      type: "reasoning",
      id: "reasoning-main",
      text: "正在思考并规划任务，请稍候…",
    } as MessageContentPart);
  }

  for (const t of params.tools) {
    if (t.kind !== "plan_proposed") {
      parts.push(buildToolCallPart(t, params.isStreaming));
    }
  }

  if (params.answerMarkdown) {
    parts.push({
      type: "text",
      id: "answer-main",
      text: params.answerMarkdown,
    } as MessageContentPart);
  } else if (!params.isStreaming && !(params.outputImages?.length)) {
    parts.push({
      type: "text",
      id: "answer-main",
      text: params.errorMessage ? `❌ ${params.errorMessage}` : "_（无正文内容）_",
    } as MessageContentPart);
  }

  for (const img of params.outputImages ?? []) {
    parts.push({
      type: "image",
      id: `out-img-${img.id}`,
      image: buildAttachmentUrl(params.sessionId, img.id),
      filename: img.name,
    } as MessageContentPart);
  }

  return parts;
}

export function turnToMessages(turn: TurnRecordDto, sessionId: string): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  const attachments = parseJsonArray<TurnAttachmentDto>(turn.attachmentsJson);
  const outputImages = parseJsonArray<TurnOutputImageDto>(turn.outputImagesJson);

  if (turn.userPrompt || attachments.length > 0) {
    out.push({
      id: `${turn.id}-user`,
      role: "user",
      content: turn.userPrompt ? [{ type: "text", text: turn.userPrompt }] : [],
      ...(attachments.length > 0
        ? { attachments: toCompleteAttachments(sessionId, attachments) }
        : {}),
      createdAt: new Date(turn.createdAt),
    });
  }

  const tools = parseJsonArray<ToolTraceItemDto>(turn.toolsJson);
  const segments = parseJsonArray<TurnSegmentDto>(turn.segmentsJson);
  const inProgress = isTurnInProgress(turn.phase);
  const assistantParts = buildAssistantContent({
    sessionId,
    thoughtText: turn.thoughtText,
    tools,
    answerMarkdown: turn.answerMarkdown,
    outputImages,
    segments,
    errorMessage: turn.errorMessage,
    isStreaming: inProgress,
  });
  if (turn.phase === "interrupted") {
    assistantParts.push({
      type: "text",
      id: `${turn.id}-interrupted-note`,
      text: `\n\n> ⚠️ ${turn.errorMessage || "服务意外中断，已保留中断前落盘的部分进度"}（发送「继续」即可自动接续执行）`,
    } as MessageContentPart);
  } else if (turn.phase === "stopped") {
    const reason = turn.errorMessage ? `（${turn.errorMessage}）` : "";
    assistantParts.push({
      type: "text",
      id: `${turn.id}-stopped-note`,
      text: `\n\n> ⏹ 本轮已停止${reason}，已保留过程轨迹（可发送「继续」接续执行）`,
    } as MessageContentPart);
  } else if (
    turn.phase === "error" &&
    turn.errorMessage &&
    !assistantParts.some(
      (p) => p.type === "text" && typeof p.text === "string" && p.text.includes(turn.errorMessage!),
    )
  ) {
    assistantParts.push({
      type: "text",
      id: `${turn.id}-error-note`,
      text: `\n\n> ❌ 执行出错：${turn.errorMessage}`,
    } as MessageContentPart);
  }
  out.push({
    id: `${turn.id}-assistant`,
    role: "assistant",
    status: inProgress
      ? { type: "running" }
      : turn.phase === "stopped" || turn.phase === "interrupted"
        ? { type: "incomplete", reason: "cancelled" }
        : { type: "complete", reason: "stop" },
    content: assistantParts,
    createdAt: new Date(turn.createdAt),
  });
  return out;
}
