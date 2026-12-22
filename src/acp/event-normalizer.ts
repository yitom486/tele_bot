import type { AcpAvailableCommand, AcpSessionEvent } from "@yitom/acp-client";
import { parseAcpConfigOptions } from "@yitom/acp-client";
import type { NormalizedAgentEvent } from "../domain/models";
import type { OpsCardDto, ThreadGoalDto } from "../shared/contracts";
import { extractOpsCardFromPayload, summarizeOpsCardText } from "../shared/ops-card";
import { formatQuotaResetTime, parseResetTimestampMs } from "../shared/quota-format";
import { extractTextFromContent } from "./compatibility";

export type { NormalizedAgentEvent };

export function parseThreadGoalObject(rawGoal: unknown): ThreadGoalDto | null {
  if (!rawGoal) return null;
  if (typeof rawGoal === "string") {
    const trimmed = rawGoal.trim();
    return trimmed ? { objective: trimmed } : null;
  }
  if (typeof rawGoal !== "object" || Array.isArray(rawGoal)) return null;
  const g = rawGoal as Record<string, unknown>;
  const objective =
    typeof g.objective === "string" && g.objective.trim()
      ? g.objective.trim()
      : extractTextFromContent(g.title ?? g.text ?? g.description ?? "").trim();
  if (!objective) return null;
  return {
    objective,
    ...(typeof g.status === "string" ? { status: g.status } : {}),
    ...(typeof g.tokenBudget === "number" || g.tokenBudget === null
      ? { tokenBudget: g.tokenBudget as number | null }
      : {}),
    ...(typeof g.tokensUsed === "number" ? { tokensUsed: g.tokensUsed } : {}),
    ...(typeof g.timeUsedSeconds === "number" ? { timeUsedSeconds: g.timeUsedSeconds } : {}),
  };
}

function extractRawOutputDelta(update: Record<string, unknown>): string | undefined {
  const ro = update.rawOutput;
  if (!ro || typeof ro !== "object" || Array.isArray(ro)) return undefined;
  const rec = ro as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 1 && keys[0] === "delta" && typeof rec.delta === "string" && rec.delta.length > 0) {
    return rec.delta;
  }
  return undefined;
}

const MAX_TOOL_TITLE_CHARS = 92;

function formatResetTimestamp(resetsAt?: string | number): string {
  const ms = parseResetTimestampMs(resetsAt);
  if (ms !== null && ms > Date.now() + 1_000) {
    const rel = formatQuotaResetTime(ms, { compact: true });
    return rel ? `约 ${rel} 后重置` : "";
  }
  if (typeof resetsAt === "string" && resetsAt.trim()) {
    const formatted = formatQuotaResetTime(resetsAt, { compact: true });
    return formatted && formatted !== "已重置" ? formatted : "";
  }
  return "";
}

function summarizeChildUpdate(childUpdate: unknown): string | undefined {
  if (!childUpdate || typeof childUpdate !== "object" || Array.isArray(childUpdate)) {
    return undefined;
  }
  const cu = childUpdate as Record<string, unknown>;
  const kind = typeof cu.sessionUpdate === "string" ? cu.sessionUpdate : "";
  if (kind === "tool_call" || kind === "tool_call_update") {
    const title = typeof cu.title === "string" ? cu.title.trim() : "";
    const status = typeof cu.status === "string" ? cu.status.trim() : "";
    if (title) return status ? `${title} (${status})` : title;
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const text = extractTextFromContent(cu.content ?? cu.delta ?? cu.text).trim();
    if (text) return text.replace(/\s+/g, " ").slice(0, 140);
  }
  return undefined;
}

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

function formatNormalizedRawOutput(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === "string") return rawOutput;
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) {
    try {
      return JSON.stringify(rawOutput);
    } catch {
      return undefined;
    }
  }
  const rec = rawOutput as Record<string, unknown>;
  // Consume Antigravity/Codex dialect-normalized stdout/exitCode cleanly instead of raw JSON dump
  const stdout =
    typeof rec.stdout === "string"
      ? rec.stdout
      : typeof rec.combinedOutput === "string"
        ? rec.combinedOutput
        : typeof rec.combined_output === "string"
          ? rec.combined_output
          : undefined;
  const stderr = typeof rec.stderr === "string" ? rec.stderr : undefined;
  const exitCode =
    typeof rec.exitCode === "number"
      ? rec.exitCode
      : typeof rec.exit_code === "number"
        ? rec.exit_code
        : undefined;

  if (stdout !== undefined || stderr !== undefined || exitCode !== undefined) {
    const chunks: string[] = [];
    if (exitCode !== undefined && exitCode !== 0) {
      chunks.push(`[exit ${exitCode}]`);
    }
    if (stdout?.trim()) chunks.push(stdout.trimEnd());
    if (stderr?.trim()) chunks.push(`[stderr]\n${stderr.trimEnd()}`);
    if (chunks.length > 0) return chunks.join("\n");
    if (exitCode !== undefined) return `[exit ${exitCode}]`;
  }

  try {
    return JSON.stringify(rawOutput);
  } catch {
    return undefined;
  }
}

const MAX_DIFF_PREVIEW_CHARS = 2400;
const MAX_DIFF_SIDE_LINES = 24;

function buildCompactDiffPreview(oldText?: string, newText?: string): string | undefined {
  if (typeof oldText !== "string" && typeof newText !== "string") return undefined;
  const oldLines = typeof oldText === "string" && oldText.length > 0 ? oldText.split("\n") : [];
  const newLines = typeof newText === "string" && newText.length > 0 ? newText.split("\n") : [];
  if (oldLines.length === 0 && newLines.length === 0) return undefined;

  // Trim shared prefix/suffix lines so edits highlight only the changed hunk
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  if (removed.length === 0 && added.length === 0) return undefined;

  const out: string[] = [];
  if (prefix > 0) {
    out.push(`@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`);
  }
  for (const line of removed.slice(0, MAX_DIFF_SIDE_LINES)) {
    out.push(`-${line}`);
  }
  if (removed.length > MAX_DIFF_SIDE_LINES) {
    out.push(`… (-${removed.length - MAX_DIFF_SIDE_LINES} more lines)`);
  }
  for (const line of added.slice(0, MAX_DIFF_SIDE_LINES)) {
    out.push(`+${line}`);
  }
  if (added.length > MAX_DIFF_SIDE_LINES) {
    out.push(`… (+${added.length - MAX_DIFF_SIDE_LINES} more lines)`);
  }

  const joined = out.join("\n").trim();
  return joined ? joined.slice(0, MAX_DIFF_PREVIEW_CHARS) : undefined;
}

function firstStringField(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

interface ExtractedToolMeta {
  command?: string;
  exitCode?: number;
  filePath?: string;
  diffPreview?: string;
  opsCard?: OpsCardDto;
}

function extractToolMeta(update: Record<string, unknown>): ExtractedToolMeta {
  let command: string | undefined;
  let exitCode: number | undefined;
  let filePath: string | undefined;
  let diffPreview: string | undefined;
  let opsCard: OpsCardDto | undefined;

  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (!opsCard) {
        opsCard = extractOpsCardFromPayload(b);
      }
      if (b.type === "diff") {
        if (!filePath && typeof b.path === "string" && b.path.trim()) {
          filePath = b.path.trim();
        }
        if (!diffPreview) {
          diffPreview =
            typeof b.diff === "string" && b.diff.trim()
              ? b.diff.trim().slice(0, MAX_DIFF_PREVIEW_CHARS)
              : buildCompactDiffPreview(
                  typeof b.oldText === "string" ? b.oldText : undefined,
                  typeof b.newText === "string" ? b.newText : undefined,
                );
        }
      }
    }
  }

  if (Array.isArray(update.locations) && !filePath) {
    for (const loc of update.locations) {
      if (loc && typeof loc === "object") {
        const p = firstStringField(loc as Record<string, unknown>, ["path", "filePath", "uri"]);
        if (p) {
          filePath = p.replace(/^file:\/\//, "");
          break;
        }
      }
    }
  }

  if (update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)) {
    const inp = update.rawInput as Record<string, unknown>;
    command = firstStringField(inp, ["command", "CommandLine", "cmd"]);
    if (!filePath) {
      filePath = firstStringField(inp, [
        "path",
        "Path",
        "filePath",
        "file_path",
        "TargetFile",
        "target_file",
      ]);
    }
    if (!diffPreview) {
      const oldText = firstStringField(inp, [
        "old_string",
        "oldText",
        "oldString",
        "Target",
        "TargetContent",
      ]);
      const newText = firstStringField(inp, [
        "new_string",
        "newText",
        "newString",
        "Replacement",
        "ReplacementContent",
      ]);
      if (oldText !== undefined || newText !== undefined) {
        diffPreview = buildCompactDiffPreview(oldText, newText);
      } else if (typeof inp.patch === "string" && inp.patch.trim()) {
        diffPreview = inp.patch.trim().slice(0, MAX_DIFF_PREVIEW_CHARS);
      }
    }
  }

  if (update.rawOutput !== undefined) {
    if (!opsCard) {
      opsCard = extractOpsCardFromPayload(update.rawOutput);
    }
    if (update.rawOutput && typeof update.rawOutput === "object" && !Array.isArray(update.rawOutput)) {
      const out = update.rawOutput as Record<string, unknown>;
      if (typeof out.exitCode === "number") exitCode = out.exitCode;
      else if (typeof out.exit_code === "number") exitCode = out.exit_code;
      if (!diffPreview && typeof out.diff === "string" && out.diff.trim()) {
        diffPreview = out.diff.trim().slice(0, MAX_DIFF_PREVIEW_CHARS);
      }
      if (!opsCard && typeof out.stdout === "string") {
        opsCard = extractOpsCardFromPayload(out.stdout);
      }
    }
  }

  return {
    ...(command ? { command: command.slice(0, 400) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(filePath ? { filePath: filePath.slice(0, 400) } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    ...(opsCard ? { opsCard } : {}),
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
    const formatted = formatNormalizedRawOutput(update.rawOutput);
    if (formatted) parts.push(formatted);
  }
  if (parts.length === 0 && update.rawInput && typeof update.rawInput === "object") {
    const inp = update.rawInput as Record<string, unknown>;
    const command = typeof inp.command === "string" ? inp.command.trim() : "";
    const cwd = typeof inp.cwd === "string" ? inp.cwd.trim() : "";
    if (command) {
      parts.push(cwd ? `$ ${command}\n(cwd: ${cwd})` : `$ ${command}`);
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
      const messageId = typeof u.messageId === "string" && u.messageId ? u.messageId : undefined;
      return text
        ? { type: "message_delta", sessionId, text, ...(messageId ? { messageId } : {}) }
        : null;
    }

    case "agent_message_item": {
      const messageId = typeof u.messageId === "string" && u.messageId ? u.messageId : "";
      if (!messageId || (u.phase !== "started" && u.phase !== "completed")) {
        return null;
      }
      return {
        type: "message_item",
        sessionId,
        messageId,
        phase: u.phase,
        ...(typeof u.messagePhase === "string" && u.messagePhase
          ? { messagePhase: u.messagePhase }
          : {}),
        ...(typeof u.text === "string" ? { text: u.text } : {}),
      };
    }

    case "tool_call": {
      const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId : String(u.id ?? "");
      const rawTitle = typeof u.title === "string" ? u.title : "Tool Call";
      const { title, overflowDetail } = compactToolTitle(rawTitle);
      const meta = extractToolMeta(u);
      const detail =
        (meta.opsCard ? summarizeOpsCardText(meta.opsCard) : undefined) ??
        extractToolDetail(u) ??
        overflowDetail;
      return {
        type: "tool_call",
        sessionId,
        toolCallId,
        title,
        kind: typeof u.kind === "string" ? u.kind : undefined,
        status: typeof u.status === "string" ? u.status : "pending",
        ...(detail ? { detail } : {}),
        ...meta,
        rawInput: u.rawInput,
      };
    }

    case "tool_call_update": {
      const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId : String(u.id ?? "");
      const compacted = typeof u.title === "string" ? compactToolTitle(u.title) : null;
      const detailDelta = extractRawOutputDelta(u);
      const meta = extractToolMeta(u);
      return {
        type: "tool_call_update",
        sessionId,
        toolCallId,
        title: compacted?.title,
        kind: typeof u.kind === "string" ? u.kind : undefined,
        status: typeof u.status === "string" ? u.status : undefined,
        ...(detailDelta
          ? { detailDelta }
          : {
              detail:
                (meta.opsCard ? summarizeOpsCardText(meta.opsCard) : undefined) ??
                extractToolDetail(u) ??
                compacted?.overflowDetail,
            }),
        ...meta,
      };
    }

    case "plan":
    case "plan_update": {
      // Codex `item/plan/delta` streams incremental text deltas instead of structured entries
      if (typeof u.delta === "string" && !Array.isArray(u.entries) && !Array.isArray(u.plan)) {
        return u.delta ? { type: "thought_delta", sessionId, text: u.delta } : null;
      }
      const rawSteps = Array.isArray(u.entries)
        ? u.entries
        : Array.isArray(u.plan)
          ? u.plan
          : [];
      const entries = rawSteps
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          content:
            typeof e.content === "string"
              ? e.content
              : typeof e.step === "string"
                ? e.step
                : String(e.title ?? ""),
          status: typeof e.status === "string" ? e.status : "pending",
          priority: typeof e.priority === "string" ? e.priority : undefined,
        }))
        .filter((e) => e.content.length > 0);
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

    case "usage_update":
    case "context_usage": {
      return { type: "usage_updated", sessionId, usage: u };
    }

    case "session_info_update": {
      return {
        type: "session_info_updated",
        sessionId,
        title: typeof u.title === "string" ? u.title : undefined,
      };
    }

    case "subagent_update": {
      const agentId = typeof u.agentId === "string" ? u.agentId : "";
      if (!agentId) return null;
      const childActivity = summarizeChildUpdate(u.childUpdate);
      return {
        type: "subagent_update",
        sessionId,
        agentId,
        state: typeof u.state === "string" ? u.state : undefined,
        label: typeof u.label === "string" ? u.label : undefined,
        summary: typeof u.summary === "string" ? u.summary : undefined,
        error: typeof u.error === "string" ? u.error : undefined,
        parentAgentId: typeof u.parentAgentId === "string" ? u.parentAgentId : undefined,
        ...(childActivity ? { childActivity } : {}),
        ...(u.started === true ? { started: true } : {}),
        tokens: typeof u.tokens === "number" ? u.tokens : undefined,
      };
    }

    case "provider_notice": {
      const message = extractTextFromContent(u.message ?? u.content ?? u.text);
      const detail = typeof u.detail === "string" && u.detail.trim() ? u.detail.trim() : "";
      const rawResetsAt =
        typeof u.resetsAt === "number" || typeof u.resetsAt === "string" ? u.resetsAt : undefined;
      const resetsAt = parseResetTimestampMs(rawResetsAt) ?? undefined;
      const resetNote = formatResetTimestamp(rawResetsAt);
      const willRetry = typeof u.willRetry === "boolean" ? u.willRetry : undefined;
      const retryAction =
        u.retryAction === "reset_pending_message" || u.retryAction === "none"
          ? u.retryAction
          : undefined;
      const attempt =
        typeof u.attempt === "number" && Number.isFinite(u.attempt) ? u.attempt : undefined;
      const maxAttempts =
        typeof u.maxAttempts === "number" && Number.isFinite(u.maxAttempts)
          ? u.maxAttempts
          : undefined;
      const code = typeof u.code === "string" && u.code.trim() ? u.code.trim() : undefined;
      const parts = [message];
      if (detail && detail !== message) parts.push(`(${detail})`);
      if (attempt !== undefined && maxAttempts !== undefined) {
        const attemptLabel = `${attempt}/${maxAttempts}`;
        if (!message.includes(attemptLabel) && !detail.includes(attemptLabel)) {
          parts.push(`(第 ${attemptLabel} 次重试)`);
        }
      }
      if (resetNote) parts.push(`— ${resetNote}`);
      const combined = parts.filter(Boolean).join(" ").trim();
      return combined
        ? {
            type: "notice",
            sessionId,
            text: combined,
            level: typeof u.kind === "string" ? u.kind : typeof u.level === "string" ? u.level : undefined,
            ...(resetsAt !== undefined ? { resetsAt } : {}),
            ...(willRetry !== undefined ? { willRetry } : {}),
            ...(retryAction ? { retryAction } : {}),
            ...(attempt !== undefined ? { attempt } : {}),
            ...(maxAttempts !== undefined ? { maxAttempts } : {}),
            ...(code ? { code } : {}),
          }
        : null;
    }

    case "plan_proposed": {
      const text = extractTextFromContent(u.text ?? u.content ?? u.message);
      return text
        ? {
            type: "plan_proposed",
            sessionId,
            text,
          }
        : null;
    }

    case "thread_goal": {
      const state = typeof u.state === "string" ? u.state.trim() : "set";
      const goal = state === "cleared" ? null : parseThreadGoalObject(u.goal);
      if (state !== "cleared" && !goal) return null;
      return {
        type: "thread_goal_updated",
        sessionId,
        state,
        goal,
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

/**
 * Convert structured `@yitom/acp-client@0.4.1` `onSessionEvent` emissions (including
 * dialect-synthesized `provider_notice` from Antigravity, `PromptResponse.usage`
 * `context_usage`, `antigravity/session/child_update` `subagent_update`, `plan_proposed`,
 * and Codex `thread_goal`) into `tele_bot`'s `NormalizedAgentEvent`.
 */
export function normalizeAcpSessionEvent(event: AcpSessionEvent): NormalizedAgentEvent | null {
  switch (event.type) {
    case "message_item": {
      if (!event.messageId || (event.phase !== "started" && event.phase !== "completed")) {
        return null;
      }
      return {
        type: "message_item",
        sessionId: event.sessionId,
        messageId: event.messageId,
        phase: event.phase,
        ...(event.messagePhase ? { messagePhase: event.messagePhase } : {}),
        ...(typeof event.text === "string" ? { text: event.text } : {}),
      };
    }

    case "provider_notice": {
      const rawResetsAt =
        typeof event.resetsAt === "number" || typeof event.resetsAt === "string"
          ? event.resetsAt
          : undefined;
      const resetsAt = parseResetTimestampMs(rawResetsAt) ?? undefined;
      const resetNote = formatResetTimestamp(rawResetsAt);
      const detail = typeof event.detail === "string" ? event.detail.trim() : "";
      const parts = [event.message];
      if (detail && detail !== event.message) parts.push(`(${detail})`);
      if (
        typeof event.attempt === "number" &&
        Number.isFinite(event.attempt) &&
        typeof event.maxAttempts === "number" &&
        Number.isFinite(event.maxAttempts)
      ) {
        const attemptLabel = `${event.attempt}/${event.maxAttempts}`;
        if (!event.message.includes(attemptLabel) && !detail.includes(attemptLabel)) {
          parts.push(`(第 ${attemptLabel} 次重试)`);
        }
      }
      if (resetNote) parts.push(`— ${resetNote}`);
      const text = parts.filter(Boolean).join(" ").trim();
      if (!text) return null;
      return {
        type: "notice",
        sessionId: event.sessionId,
        text,
        level: event.kind,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(typeof event.willRetry === "boolean" ? { willRetry: event.willRetry } : {}),
        ...(event.retryAction ? { retryAction: event.retryAction } : {}),
        ...(typeof event.attempt === "number" && Number.isFinite(event.attempt)
          ? { attempt: event.attempt }
          : {}),
        ...(typeof event.maxAttempts === "number" && Number.isFinite(event.maxAttempts)
          ? { maxAttempts: event.maxAttempts }
          : {}),
        ...(event.code ? { code: event.code } : {}),
      };
    }

    case "context_usage": {
      const usage: Record<string, unknown> = {
        sessionUpdate: "context_usage",
        ...(event.turnSpend ? { turnSpend: event.turnSpend } : {}),
        ...(typeof event.usedTokens === "number" ? { usedTokens: event.usedTokens } : {}),
        ...(typeof event.maxTokens === "number" ? { maxTokens: event.maxTokens } : {}),
        ...(typeof event.promptTokens === "number" ? { promptTokens: event.promptTokens } : {}),
        ...(typeof event.inputTokens === "number" ? { inputTokens: event.inputTokens } : {}),
        ...(typeof event.outputTokens === "number" ? { outputTokens: event.outputTokens } : {}),
        ...(typeof event.cachedReadTokens === "number"
          ? { cachedReadTokens: event.cachedReadTokens }
          : {}),
        ...(typeof event.cachedWriteTokens === "number"
          ? { cachedWriteTokens: event.cachedWriteTokens }
          : {}),
        ...(typeof event.costUsd === "number" ? { costUsd: event.costUsd } : {}),
      };
      return {
        type: "usage_updated",
        sessionId: event.sessionId,
        usage,
      };
    }

    case "subagent_update": {
      const childActivity = summarizeChildUpdate(event.childUpdate);
      return {
        type: "subagent_update",
        sessionId: event.sessionId,
        agentId: event.agentId,
        state: event.state,
        label: event.label,
        summary: event.summary,
        error: event.error,
        parentAgentId: event.parentAgentId,
        ...(childActivity ? { childActivity } : {}),
        ...(event.started === true ? { started: true } : {}),
        tokens: event.tokens,
      };
    }

    case "plan_proposed": {
      const text = event.text?.trim();
      if (!text) return null;
      return {
        type: "plan_proposed",
        sessionId: event.sessionId,
        text,
      };
    }

    case "thread_goal": {
      const state = event.state || "set";
      const goal = state === "cleared" ? null : parseThreadGoalObject(event.goal);
      if (state !== "cleared" && !goal) return null;
      return {
        type: "thread_goal_updated",
        sessionId: event.sessionId,
        state,
        goal,
      };
    }

    default:
      return null;
  }
}
