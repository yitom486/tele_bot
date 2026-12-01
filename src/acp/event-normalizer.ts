import type { AcpAvailableCommand } from "@yitom/acp-client";
import { parseAcpConfigOptions } from "@yitom/acp-client";
import type { NormalizedAgentEvent } from "../domain/models";
import { extractTextFromContent } from "./compatibility";

export type { NormalizedAgentEvent };

const MAX_TOOL_TITLE_CHARS = 92;

function compactToolTitle(rawTitle: string): { title: string; overflowDetail?: string } {
  const trimmed = rawTitle.trim();
  if (!trimmed) return { title: "Tool Call" };
  const singleLine = trimmed.replace(/\s+/g, " ");
  if (singleLine.length <= MAX_TOOL_TITLE_CHARS && !trimmed.includes("\n")) {
    return { title: singleLine };
  }
  return {
    title: `${singleLine.slice(0, MAX_TOOL_TITLE_CHARS - 1).trimEnd()}…`,
    overflowDetail: trimmed.slice(0, 1200),
  };
}

function extractToolDetail(update: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "diff" && typeof b.path === "string") {
        parts.push(`diff: ${b.path}`);
      } else {
        const text = extractTextFromContent(b);
        if (text) parts.push(text);
      }
    }
  } else if (update.rawOutput !== undefined) {
    if (typeof update.rawOutput === "string") parts.push(update.rawOutput);
    else {
      try {
        parts.push(JSON.stringify(update.rawOutput));
      } catch {
        // ignore
      }
    }
  }
  const joined = parts.join("\n").trim();
  return joined ? joined.slice(0, 1200) : undefined;
}

export function normalizeSessionUpdate(params: Record<string, unknown>): NormalizedAgentEvent | null {
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
  const update = params.update;
  if (!update || typeof update !== "object") return null;
  const u = update as Record<string, unknown>;
  const kind = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "";

  switch (kind) {
    case "agent_thought_chunk": {
      const text = extractTextFromContent(u.content ?? u.delta ?? u.text);
      return text ? { type: "thought_delta", sessionId, text } : null;
    }

    case "agent_message_chunk":
    case "session_message_chunk": {
      const content = u.content as Record<string, unknown> | undefined;
      if (content && typeof content === "object" && content.type === "image" && typeof content.data === "string") {
        return {
          type: "image_output",
          sessionId,
          mimeType: typeof content.mimeType === "string" ? content.mimeType : "image/png",
          data: content.data,
          uri: typeof content.uri === "string" ? content.uri : undefined,
        };
      }
      const text = extractTextFromContent(u.content ?? u.delta ?? u.text);
      return text ? { type: "message_delta", sessionId, text } : null;
    }

    case "tool_call": {
      const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId : String(u.id ?? "");
      const rawTitle = typeof u.title === "string" ? u.title : "Tool Call";
      const { title, overflowDetail } = compactToolTitle(rawTitle);
      const detail = extractToolDetail(u) ?? overflowDetail;
      return {
        type: "tool_call",
        sessionId,
        toolCallId,
        title,
        kind: typeof u.kind === "string" ? u.kind : undefined,
        status: typeof u.status === "string" ? u.status : "pending",
        ...(detail ? { detail } : {}),
        rawInput: u.rawInput,
      };
    }

    case "tool_call_update": {
      const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId : String(u.id ?? "");
      const compacted = typeof u.title === "string" ? compactToolTitle(u.title) : null;
      return {
        type: "tool_call_update",
        sessionId,
        toolCallId,
        title: compacted?.title,
        kind: typeof u.kind === "string" ? u.kind : undefined,
        status: typeof u.status === "string" ? u.status : undefined,
        detail: extractToolDetail(u) ?? compacted?.overflowDetail,
      };
    }

    case "plan":
    case "plan_update": {
      const entries = Array.isArray(u.entries)
        ? u.entries
            .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
            .map((e) => ({
              content: typeof e.content === "string" ? e.content : String(e.title ?? ""),
              status: typeof e.status === "string" ? e.status : "pending",
              priority: typeof e.priority === "string" ? e.priority : undefined,
            }))
        : [];
      return { type: "plan_update", sessionId, entries };
    }

    case "config_option_update": {
      const configOptions = parseAcpConfigOptions(u.configOptions);
      return { type: "config_updated", sessionId, configOptions };
    }

    case "current_mode_update": {
      const currentModeId = typeof u.currentModeId === "string" ? u.currentModeId : "";
      return currentModeId ? { type: "mode_updated", sessionId, currentModeId } : null;
    }

    case "available_commands_update": {
      const commands = Array.isArray(u.availableCommands)
        ? (u.availableCommands as AcpAvailableCommand[])
        : [];
      return { type: "commands_updated", sessionId, commands };
    }

    case "usage_update": {
      return { type: "usage_updated", sessionId, usage: u };
    }

    case "session_info_update": {
      return {
        type: "session_info_updated",
        sessionId,
        title: typeof u.title === "string" ? u.title : undefined,
      };
    }

    case "notice": {
      const text = extractTextFromContent(u.message ?? u.content ?? u.text);
      return text
        ? {
            type: "notice",
            sessionId,
            text,
            level: typeof u.level === "string" ? u.level : undefined,
          }
        : null;
    }

    case "user_message_chunk":
    case "plan_removed":
    case "cursor_update":
      return null;

    default:
      return { type: "unknown", sessionId, kind, raw: u };
  }
}
