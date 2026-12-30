import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  ChannelId,
  CreateSessionInput,
  EnqueuePendingPromptInput,
  EventLogRecord,
  ExternalChatId,
  ExternalThreadId,
  PendingPromptRecord,
  PromptFailure,
  PrincipalId,
  RecentWorkspaceStat,
  SaveTurnInput,
  SessionRecord,
  TurnRecord,
  UpdateSessionPatch,
  UserPrefsRecord,
} from "../domain/models";
import {
  formatPrincipalId,
  normalizePrincipalId,
  parsePrincipalId,
  toLegacyNumericId,
} from "../domain/rules";
import type { TurnMeasurement } from "../shared/session-metrics";
import type { SessionRepositoryPort } from "../ports/outbound";

export type {
  CreateSessionInput,
  EventLogRecord,
  SaveTurnInput,
  SessionRecord,
  TurnRecord,
  UpdateSessionPatch,
  UserPrefsRecord,
};

interface RawSessionRow {
  id: string;
  channel?: string | null;
  external_chat_id?: string | null;
  external_thread_id?: string | null;
  owner_principal_id?: string | null;
  channel_meta_json?: string | null;
  chat_id: number;
  thread_id: number;
  runtime_id: string;
  workspace_root: string;
  acp_session_id: string | null;
  title: string;
  approval_mode: string;
  code_mode: string;
  show_thinking: number;
  show_tools: number;
  config_snapshot_json: string | null;
  capabilities_json: string | null;
  available_commands_json?: string | null;
  status_message_id: number | null;
  widget_message_id: number | null;
  archived: number;
  owner_user_id: number | null;
  custom_title: string | null;
  agent_title: string | null;
  title_locked: number;
  created_at: number;
  updated_at: number;
}

function mapSessionRow(row: RawSessionRow): SessionRecord {
  const channel = (row.channel || "telegram") as ChannelId;
  const externalChatId =
    row.external_chat_id && row.external_chat_id !== ""
      ? row.external_chat_id
      : String(row.chat_id);
  const externalThreadId =
    row.external_thread_id !== undefined && row.external_thread_id !== null
      ? row.external_thread_id
      : channel === "telegram"
        ? String(row.thread_id)
        : "";
  const legacyOwnerNum = row.owner_user_id ?? row.chat_id;
  const ownerPrincipalId =
    row.owner_principal_id && row.owner_principal_id !== ""
      ? row.owner_principal_id
      : formatPrincipalId(channel, legacyOwnerNum);

  return {
    id: row.id,
    channel,
    externalChatId,
    externalThreadId,
    ownerPrincipalId,
    channelMetaJson: row.channel_meta_json ?? null,
    chatId: row.chat_id,
    ownerUserId: legacyOwnerNum,
    threadId: row.thread_id,
    runtimeId: row.runtime_id,
    workspaceRoot: row.workspace_root,
    acpSessionId: row.acp_session_id,
    title: row.title,
    approvalMode: (row.approval_mode as ApprovalMode) || "auto_all",
    codeMode: (row.code_mode as CodeModeSetting) || "off",
    showThinking: Boolean(row.show_thinking),
    showTools: Boolean(row.show_tools),
    configSnapshotJson: row.config_snapshot_json,
    capabilitiesJson: row.capabilities_json,
    availableCommandsJson: row.available_commands_json ?? null,
    statusMessageId: row.status_message_id,
    widgetMessageId: row.widget_message_id,
    archived: Boolean(row.archived),
    customTitle: row.custom_title ?? null,
    agentTitle: row.agent_title ?? null,
    titleLocked: Boolean(row.title_locked),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BotRepository implements SessionRepositoryPort {
  constructor(private readonly db: Database) {}

  getSessionById(id: string): SessionRecord | null {
    const row = this.db
      .query<RawSessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
      .get(id);
    return row ? mapSessionRow(row) : null;
  }

  getLatestAvailableCommandsByRuntime(runtimeId: string): string | null {
    const row = this.db
      .query<{ available_commands_json: string | null }, [string]>(
        `SELECT available_commands_json FROM sessions
         WHERE runtime_id = ?
           AND available_commands_json IS NOT NULL
           AND available_commands_json != ''
           AND available_commands_json != '[]'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(runtimeId);
    return row?.available_commands_json ?? null;
  }

  getSessionByChannelThread(
    channel: ChannelId,
    externalChatId: ExternalChatId,
    externalThreadId: ExternalThreadId = "",
  ): SessionRecord | null {
    const row = this.db
      .query<RawSessionRow, [string, string, string]>(
        "SELECT * FROM sessions WHERE channel = ? AND external_chat_id = ? AND external_thread_id = ? AND archived = 0 LIMIT 1",
      )
      .get(channel, externalChatId, externalThreadId);
    return row ? mapSessionRow(row) : null;
  }

  getSessionByThread(chatId: number, threadId = 0): SessionRecord | null {
    return this.getSessionByChannelThread("telegram", String(chatId), String(threadId));
  }

  listSessions(options?: {
    channel?: ChannelId;
    externalChatId?: ExternalChatId;
    ownerPrincipalId?: PrincipalId;
    chatId?: number;
    ownerUserId?: PrincipalId | number;
    includeArchived?: boolean;
    limit?: number;
  }): SessionRecord[] {
    const includeArchived = options?.includeArchived ?? false;
    const limit = options?.limit ?? 50;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!includeArchived) {
      clauses.push("archived = 0");
    }
    if (options?.channel !== undefined) {
      clauses.push("channel = ?");
      params.push(options.channel);
    }
    if (options?.externalChatId !== undefined) {
      clauses.push("external_chat_id = ?");
      params.push(options.externalChatId);
    }
    if (options?.chatId !== undefined) {
      clauses.push("chat_id = ?");
      params.push(options.chatId);
    }
    const ownerRef = options?.ownerPrincipalId ?? options?.ownerUserId;
    if (ownerRef !== undefined) {
      const normalized = normalizePrincipalId(ownerRef, options?.channel ?? "telegram");
      const parsed = parsePrincipalId(normalized);
      const numericId = toLegacyNumericId(normalized);
      if (parsed.channel === "telegram" && numericId > 0) {
        clauses.push(
          "(owner_principal_id = ? OR (owner_principal_id IS NULL AND (owner_user_id = ? OR chat_id = ?)))",
        );
        params.push(normalized, numericId, numericId);
      } else {
        clauses.push("owner_principal_id = ?");
        params.push(normalized);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM sessions ${where} ORDER BY updated_at DESC LIMIT ?`;
    params.push(limit);
    return this.db
      .query<RawSessionRow, Array<string | number>>(sql)
      .all(...params)
      .map(mapSessionRow);
  }

  createSessionRecord(input: CreateSessionInput): SessionRecord {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    const channel: ChannelId = input.channel ?? "telegram";
    const externalChatId = input.externalChatId ?? String(input.chatId ?? 0);
    const externalThreadId =
      input.externalThreadId !== undefined
        ? input.externalThreadId
        : channel === "telegram"
          ? String(input.threadId ?? 0)
          : "";
    const ownerPrincipalId = input.ownerPrincipalId
      ? normalizePrincipalId(input.ownerPrincipalId, channel)
      : input.ownerUserId !== undefined
        ? formatPrincipalId(channel, input.ownerUserId)
        : formatPrincipalId(channel, externalChatId);

    const chatId = input.chatId ?? toLegacyNumericId(externalChatId);
    const threadId = input.threadId ?? toLegacyNumericId(externalThreadId);
    const ownerUserId = input.ownerUserId ?? toLegacyNumericId(ownerPrincipalId);

    this.db
      .query(
        `INSERT INTO sessions (
          id, channel, external_chat_id, external_thread_id, owner_principal_id, channel_meta_json,
          chat_id, owner_user_id, thread_id, runtime_id, workspace_root, acp_session_id,
          title, approval_mode, code_mode, show_thinking, show_tools,
          archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        channel,
        externalChatId,
        externalThreadId,
        ownerPrincipalId,
        input.channelMetaJson ?? null,
        chatId,
        ownerUserId,
        threadId,
        input.runtimeId,
        input.workspaceRoot,
        input.acpSessionId ?? null,
        input.title,
        input.approvalMode ?? "auto_all",
        input.codeMode ?? "off",
        input.showThinking ? 1 : 0,
        input.showTools ? 1 : 0,
        now,
        now,
      );
    const created = this.getSessionById(id);
    if (!created) throw new Error(`Failed to reload created session ${id}`);
    return created;
  }

  updateSessionRecord(id: string, patch: UpdateSessionPatch): SessionRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

    if (patch.runtimeId !== undefined) {
      sets.push("runtime_id = ?");
      params.push(patch.runtimeId);
    }
    if (patch.workspaceRoot !== undefined) {
      sets.push("workspace_root = ?");
      params.push(patch.workspaceRoot);
    }
    if (patch.acpSessionId !== undefined) {
      sets.push("acp_session_id = ?");
      params.push(patch.acpSessionId);
    }
    if (patch.title !== undefined) {
      sets.push("title = ?");
      params.push(patch.title);
    }
    if (patch.approvalMode !== undefined) {
      sets.push("approval_mode = ?");
      params.push(patch.approvalMode);
    }
    if (patch.codeMode !== undefined) {
      sets.push("code_mode = ?");
      params.push(patch.codeMode);
    }
    if (patch.showThinking !== undefined) {
      sets.push("show_thinking = ?");
      params.push(patch.showThinking ? 1 : 0);
    }
    if (patch.showTools !== undefined) {
      sets.push("show_tools = ?");
      params.push(patch.showTools ? 1 : 0);
    }
    if (patch.configSnapshotJson !== undefined) {
      sets.push("config_snapshot_json = ?");
      params.push(patch.configSnapshotJson);
    }
    if (patch.capabilitiesJson !== undefined) {
      sets.push("capabilities_json = ?");
      params.push(patch.capabilitiesJson);
    }
    if (patch.availableCommandsJson !== undefined) {
      sets.push("available_commands_json = ?");
      params.push(patch.availableCommandsJson);
    }
    if (patch.channelMetaJson !== undefined) {
      sets.push("channel_meta_json = ?");
      params.push(patch.channelMetaJson);
    }
    if (patch.statusMessageId !== undefined) {
      sets.push("status_message_id = ?");
      params.push(patch.statusMessageId);
    }
    if (patch.widgetMessageId !== undefined) {
      sets.push("widget_message_id = ?");
      params.push(patch.widgetMessageId);
    }
    if (patch.archived !== undefined) {
      sets.push("archived = ?");
      params.push(patch.archived ? 1 : 0);
    }
    if (patch.customTitle !== undefined) {
      sets.push("custom_title = ?");
      params.push(patch.customTitle);
    }
    if (patch.agentTitle !== undefined) {
      sets.push("agent_title = ?");
      params.push(patch.agentTitle);
    }
    if (patch.titleLocked !== undefined) {
      sets.push("title_locked = ?");
      params.push(patch.titleLocked ? 1 : 0);
    }

    if (sets.length === 0) return this.getSessionById(id);

    sets.push("updated_at = ?");
    params.push(Date.now());
    params.push(id);

    this.db.query(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return this.getSessionById(id);
  }

  setSessionCustomTitle(id: string, title: string | null): SessionRecord | null {
    const clean = title?.trim() ? title.trim().slice(0, 80) : null;
    return this.updateSessionRecord(id, {
      customTitle: clean,
      titleLocked: clean !== null,
    });
  }

  setSessionAgentTitle(id: string, title: string): SessionRecord | null {
    const clean = title.trim().slice(0, 80);
    if (!clean) return this.getSessionById(id);
    return this.updateSessionRecord(id, { agentTitle: clean });
  }

  archiveSessionRecord(id: string): SessionRecord | null {
    return this.updateSessionRecord(id, { archived: true });
  }

  getUserPrefs(userId: PrincipalId | number): UserPrefsRecord | null {
    const principalId = normalizePrincipalId(userId);
    const row = this.db
      .query<{
        principal_id: string;
        user_id: number | null;
        default_runtime_id: string | null;
        default_workspace: string | null;
        active_session_id: string | null;
        pinned_workspaces_json?: string | null;
        show_thinking: number;
        show_tools: number;
        updated_at: number;
      }, [string]>("SELECT * FROM user_prefs WHERE principal_id = ?")
      .get(principalId);
    if (!row) return null;
    let pinnedWorkspaces: string[] = [];
    if (row.pinned_workspaces_json) {
      try {
        const parsed = JSON.parse(row.pinned_workspaces_json) as unknown;
        if (Array.isArray(parsed)) {
          pinnedWorkspaces = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        }
      } catch {
        pinnedWorkspaces = [];
      }
    }
    return {
      principalId: row.principal_id,
      userId: row.user_id ?? toLegacyNumericId(row.principal_id),
      defaultRuntimeId: row.default_runtime_id,
      defaultWorkspace: row.default_workspace,
      activeSessionId: row.active_session_id ?? null,
      pinnedWorkspaces,
      showThinking: Boolean(row.show_thinking),
      showTools: Boolean(row.show_tools),
      updatedAt: row.updated_at,
    };
  }

  upsertUserPrefs(input: {
    principalId?: PrincipalId;
    userId?: PrincipalId | number;
    defaultRuntimeId?: string | null;
    defaultWorkspace?: string | null;
    activeSessionId?: string | null;
    pinnedWorkspaces?: string[];
    showThinking?: boolean;
    showTools?: boolean;
  }): UserPrefsRecord {
    const rawId = input.principalId ?? input.userId;
    if (rawId === undefined) {
      throw new Error("upsertUserPrefs requires principalId or userId");
    }
    const principalId = normalizePrincipalId(rawId);
    const numericUserId = toLegacyNumericId(principalId);
    const existing = this.getUserPrefs(principalId);
    const now = Date.now();
    const defaultRuntimeId =
      input.defaultRuntimeId !== undefined ? input.defaultRuntimeId : existing?.defaultRuntimeId ?? null;
    const defaultWorkspace =
      input.defaultWorkspace !== undefined ? input.defaultWorkspace : existing?.defaultWorkspace ?? null;
    const activeSessionId =
      input.activeSessionId !== undefined ? input.activeSessionId : existing?.activeSessionId ?? null;
    const pinnedWorkspaces =
      input.pinnedWorkspaces !== undefined
        ? Array.from(new Set(input.pinnedWorkspaces.map((p) => p.trim()).filter(Boolean))).slice(0, 20)
        : existing?.pinnedWorkspaces ?? [];
    const showThinking = input.showThinking !== undefined ? input.showThinking : existing?.showThinking ?? false;
    const showTools = input.showTools !== undefined ? input.showTools : existing?.showTools ?? false;

    this.db
      .query(
        `INSERT INTO user_prefs (principal_id, user_id, default_runtime_id, default_workspace, active_session_id, pinned_workspaces_json, show_thinking, show_tools, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET
           user_id = excluded.user_id,
           default_runtime_id = excluded.default_runtime_id,
           default_workspace = excluded.default_workspace,
           active_session_id = excluded.active_session_id,
           pinned_workspaces_json = excluded.pinned_workspaces_json,
           show_thinking = excluded.show_thinking,
           show_tools = excluded.show_tools,
           updated_at = excluded.updated_at`,
      )
      .run(
        principalId,
        numericUserId > 0 ? numericUserId : null,
        defaultRuntimeId,
        defaultWorkspace,
        activeSessionId,
        JSON.stringify(pinnedWorkspaces),
        showThinking ? 1 : 0,
        showTools ? 1 : 0,
        now,
      );

    return this.getUserPrefs(principalId)!;
  }

  listRecentWorkspaces(userId: PrincipalId | number, limit = 12): RecentWorkspaceStat[] {
    const principalId = normalizePrincipalId(userId);
    const parsed = parsePrincipalId(principalId);
    const numericId = toLegacyNumericId(principalId);
    const rows =
      parsed.channel === "telegram" && numericId > 0
        ? this.db
            .query<
              { workspace_root: string; use_count: number; last_used_at: number },
              [string, number, number]
            >(
              `SELECT workspace_root, COUNT(*) AS use_count, MAX(updated_at) AS last_used_at
               FROM sessions
               WHERE owner_principal_id = ? OR (owner_principal_id IS NULL AND (owner_user_id = ? OR owner_user_id IS NULL))
               GROUP BY workspace_root
               ORDER BY last_used_at DESC, use_count DESC
               LIMIT ?`,
            )
            .all(principalId, numericId, limit)
        : this.db
            .query<
              { workspace_root: string; use_count: number; last_used_at: number },
              [string, number]
            >(
              `SELECT workspace_root, COUNT(*) AS use_count, MAX(updated_at) AS last_used_at
               FROM sessions
               WHERE owner_principal_id = ?
               GROUP BY workspace_root
               ORDER BY last_used_at DESC, use_count DESC
               LIMIT ?`,
            )
            .all(principalId, limit);
    return rows.map((r) => ({
      workspaceRoot: r.workspace_root,
      useCount: r.use_count,
      lastUsedAt: r.last_used_at,
    }));
  }

  appendEventLog(input: {
    sessionId?: string | null;
    kind: string;
    summary: string;
    payload?: unknown;
  }): void {
    const payloadJson = input.payload !== undefined ? JSON.stringify(input.payload) : null;
    this.db
      .query(
        "INSERT INTO event_log (session_id, kind, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.sessionId ?? null, input.kind, input.summary, payloadJson, Date.now());
  }

  listEventLogs(sessionId?: string, limit = 30): EventLogRecord[] {
    const rows = sessionId
      ? this.db
          .query<{
            id: number;
            session_id: string | null;
            kind: string;
            summary: string;
            payload_json: string | null;
            created_at: number;
          }, [string, number]>(
            "SELECT * FROM event_log WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(sessionId, limit)
      : this.db
          .query<{
            id: number;
            session_id: string | null;
            kind: string;
            summary: string;
            payload_json: string | null;
            created_at: number;
          }, [number]>("SELECT * FROM event_log ORDER BY created_at DESC LIMIT ?")
          .all(limit);

    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      kind: r.kind,
      summary: r.summary,
      payloadJson: r.payload_json,
      createdAt: r.created_at,
    }));
  }

  saveTurnRecord(input: SaveTurnInput, maxPerSession = 100): TurnRecord {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO turns (
          id, session_id, user_prompt, answer_markdown, thought_text,
          tools_json, plan_json, attachments_json, output_images_json, segments_json,
          model_label, thinking_label, mode_label,
          phase, elapsed_sec, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          user_prompt = excluded.user_prompt,
          answer_markdown = excluded.answer_markdown,
          thought_text = excluded.thought_text,
          tools_json = excluded.tools_json,
          plan_json = excluded.plan_json,
          attachments_json = excluded.attachments_json,
          output_images_json = excluded.output_images_json,
          segments_json = excluded.segments_json,
          model_label = excluded.model_label,
          thinking_label = excluded.thinking_label,
          mode_label = excluded.mode_label,
          phase = excluded.phase,
          elapsed_sec = excluded.elapsed_sec,
          error_message = excluded.error_message`,
      )
      .run(
        id,
        input.sessionId,
        input.userPrompt,
        input.answerMarkdown,
        input.thoughtText,
        JSON.stringify(input.tools ?? []),
        JSON.stringify(input.plan ?? []),
        JSON.stringify(input.attachments ?? []),
        JSON.stringify(input.outputImages ?? []),
        JSON.stringify(input.segments ?? []),
        input.modelLabel,
        input.thinkingLabel,
        input.modeLabel,
        input.phase,
        Math.max(0, Math.round(input.elapsedSec)),
        input.errorMessage ?? null,
        now,
      );

    if (maxPerSession > 0) {
      this.db
        .query(
          `DELETE FROM turns WHERE rowid IN (
            SELECT rowid FROM turns WHERE session_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
          )`,
        )
        .run(input.sessionId, maxPerSession);
    }

    return this.getTurnById(id)!;
  }

  markInterruptedTurns(sessionId?: string, excludeTurnIds?: string[]): number {
    const message = "服务意外中断，已保留中断前落盘的部分进度";
    const excludes = (excludeTurnIds ?? []).filter(Boolean);
    const excludeClause =
      excludes.length > 0 ? ` AND id NOT IN (${excludes.map(() => "?").join(", ")})` : "";
    const result = sessionId
      ? this.db
          .query(
            `UPDATE turns
             SET phase = 'interrupted',
                 error_message = COALESCE(error_message, ?)
             WHERE session_id = ? AND phase IN ('thinking', 'tooling', 'answering')${excludeClause}`,
          )
          .run(message, sessionId, ...excludes)
      : this.db
          .query(
            `UPDATE turns
             SET phase = 'interrupted',
                 error_message = COALESCE(error_message, ?)
             WHERE phase IN ('thinking', 'tooling', 'answering')${excludeClause}`,
          )
          .run(message, ...excludes);
    return Number(result.changes ?? 0);
  }

  getTurnById(id: string): TurnRecord | null {
    const row = this.db
      .query<{
        id: string;
        session_id: string;
        user_prompt: string;
        answer_markdown: string;
        thought_text: string;
        tools_json: string;
        plan_json: string;
        attachments_json?: string;
        output_images_json?: string;
        segments_json?: string;
        model_label: string;
        thinking_label: string;
        mode_label: string;
        phase: string;
        elapsed_sec: number;
        error_message: string | null;
        created_at: number;
      }, [string]>("SELECT * FROM turns WHERE id = ?")
      .get(id);
    if (!row) return null;
    return {
      id: row.id,
      sessionId: row.session_id,
      userPrompt: row.user_prompt,
      answerMarkdown: row.answer_markdown,
      thoughtText: row.thought_text,
      toolsJson: row.tools_json,
      planJson: row.plan_json,
      attachmentsJson: row.attachments_json ?? "[]",
      outputImagesJson: row.output_images_json ?? "[]",
      segmentsJson: row.segments_json ?? "[]",
      modelLabel: row.model_label,
      thinkingLabel: row.thinking_label,
      modeLabel: row.mode_label,
      phase: row.phase,
      elapsedSec: row.elapsed_sec,
      errorMessage: row.error_message,
      createdAt: row.created_at,
    };
  }

  *completedAnswers(sessionId: string): Iterable<string> {
    const answers = this.db.query<{ answer_markdown: string }, [string]>(
      "SELECT answer_markdown FROM turns WHERE session_id = ? AND phase = 'done' ORDER BY created_at DESC, rowid DESC",
    );
    for (const row of answers.iterate(sessionId)) yield row.answer_markdown;
  }

  listTurnsBySession(sessionId: string, limit = 30, offset = 0): TurnRecord[] {
    const rows = this.db
      .query<{
        id: string;
        session_id: string;
        user_prompt: string;
        answer_markdown: string;
        thought_text: string;
        tools_json: string;
        plan_json: string;
        attachments_json?: string;
        output_images_json?: string;
        segments_json?: string;
        model_label: string;
        thinking_label: string;
        mode_label: string;
        phase: string;
        elapsed_sec: number;
        error_message: string | null;
        created_at: number;
      }, [string, number, number]>(
        "SELECT * FROM turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
      )
      .all(sessionId, limit, offset);
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      userPrompt: row.user_prompt,
      answerMarkdown: row.answer_markdown,
      thoughtText: row.thought_text,
      toolsJson: row.tools_json,
      planJson: row.plan_json,
      attachmentsJson: row.attachments_json ?? "[]",
      outputImagesJson: row.output_images_json ?? "[]",
      segmentsJson: row.segments_json ?? "[]",
      modelLabel: row.model_label,
      thinkingLabel: row.thinking_label,
      modeLabel: row.mode_label,
      phase: row.phase,
      elapsedSec: row.elapsed_sec,
      errorMessage: row.error_message,
      createdAt: row.created_at,
    }));
  }

  private mapPendingPromptRow(row: {
    state: PendingPromptRecord["state"];
    attempt_count: number;
    next_attempt_at: number | null;
    last_error: PromptFailure | null;
    id: string;
    session_id: string;
    request_id: string | null;
    mode: string;
    priority: number;
    prompt_text: string;
    display_prompt: string;
    attachments_json: string;
    attachment_ids_json: string;
    images_json: string;
    channel: string;
    external_chat_id: string;
    inbound_external_thread_id: string;
    chat_id: number | null;
    inbound_thread_id: number | null;
    reply_to_message_id: string | null;
    created_at: number;
  }): PendingPromptRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      requestId: row.request_id,
      state: row.state,
      attemptCount: row.attempt_count,
      nextAttemptAt: row.next_attempt_at,
      lastError: row.last_error,
      mode: row.mode === "steer" ? "steer" : "follow_up",
      priority: row.priority,
      promptText: row.prompt_text,
      displayPrompt: row.display_prompt,
      attachmentsJson: row.attachments_json ?? "[]",
      attachmentIdsJson: row.attachment_ids_json ?? "[]",
      imagesJson: row.images_json ?? "[]",
      channel: row.channel || "telegram",
      externalChatId: row.external_chat_id ?? "",
      inboundExternalThreadId: row.inbound_external_thread_id ?? "",
      chatId: row.chat_id,
      inboundThreadId: row.inbound_thread_id,
      replyToMessageId: row.reply_to_message_id,
      createdAt: row.created_at,
    };
  }

  getPendingPromptByRequestId(sessionId: string, requestId: string): PendingPromptRecord | null {
    const clean = requestId.trim();
    if (!clean) return null;
    const row = this.db
      .query<any, [string, string]>(
        "SELECT * FROM pending_prompts WHERE session_id = ? AND request_id = ?",
      )
      .get(sessionId, clean);
    return row ? this.mapPendingPromptRow(row) : null;
  }

  enqueuePendingPrompt(input: EnqueuePendingPromptInput): {
    record: PendingPromptRecord;
    deduplicated: boolean;
  } {
    const cleanReqId = input.requestId?.trim() || null;
    if (cleanReqId) {
      const existing = this.getPendingPromptByRequestId(input.sessionId, cleanReqId);
      if (existing) {
        return { record: existing, deduplicated: true };
      }
    }

    const id = input.id ?? randomUUID();
    const now = Date.now();
    let priority = input.priority ?? 0;
    if (input.mode === "steer" && input.priority === undefined) {
      const maxRow = this.db
        .query<{ max_p: number | null }, [string]>(
          "SELECT MAX(priority) AS max_p FROM pending_prompts WHERE session_id = ?",
        )
        .get(input.sessionId);
      priority = Math.max(0, maxRow?.max_p ?? 0) + 1;
    }

    this.db
      .query(
        `INSERT INTO pending_prompts (
          id, session_id, request_id, mode, priority,
          prompt_text, display_prompt,
          attachments_json, attachment_ids_json, images_json,
          channel, external_chat_id, inbound_external_thread_id,
          chat_id, inbound_thread_id, reply_to_message_id,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        cleanReqId,
        input.mode,
        priority,
        input.promptText,
        input.displayPrompt,
        JSON.stringify(input.attachments ?? []),
        JSON.stringify(input.attachmentIds ?? []),
        JSON.stringify(input.images ?? []),
        input.channel ?? "telegram",
        input.externalChatId ?? "",
        input.inboundExternalThreadId ?? "",
        input.chatId ?? null,
        input.inboundThreadId ?? null,
        input.replyToMessageId !== undefined ? String(input.replyToMessageId) : null,
        now,
      );

    const inserted = this.db
      .query<any, [string]>("SELECT * FROM pending_prompts WHERE id = ?")
      .get(id);
    return { record: this.mapPendingPromptRow(inserted), deduplicated: false };
  }

  saveMeasurement(sessionId: string, sample: TurnMeasurement): void {
    this.db.transaction(() => {
      // Archiving can race a late finish. Do not recreate history for a closed session.
      const written = this.db.query(
        `INSERT INTO session_metrics
          (session_id, finished_at, outcome, duration_ms, first_text_ms, tools, peak, failed_tools, timed_tools, tool_ms)
         SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM sessions WHERE id = ? AND archived = 0`,
      ).run(
        sample.finishedAt, sample.outcome, sample.durationMs, sample.firstTextMs, sample.tools,
        sample.peak, sample.failedTools, sample.timedTools, sample.toolMs, sessionId,
      );
      if (!written.changes) return;
      this.db.query(
        `DELETE FROM session_metrics WHERE session_id = ? AND id <= (
           SELECT id FROM session_metrics WHERE session_id = ? ORDER BY id DESC LIMIT 1 OFFSET 30
         )`,
      ).run(sessionId, sessionId);
      this.db.query(
        `DELETE FROM session_metrics WHERE session_id IN (
           SELECT session_id FROM session_metrics GROUP BY session_id ORDER BY MAX(id) DESC LIMIT -1 OFFSET 128
         )`,
      ).run();
    })();
  }

  listMeasurements(sessionId: string): TurnMeasurement[] {
    return this.db.query<TurnMeasurement, [string]>(
      `SELECT finished_at AS finishedAt, outcome, duration_ms AS durationMs, first_text_ms AS firstTextMs,
              tools, peak, failed_tools AS failedTools, timed_tools AS timedTools, tool_ms AS toolMs
       FROM session_metrics WHERE session_id = ? ORDER BY id DESC LIMIT 30`,
    ).all(sessionId);
  }

  countQueuedPrompts(sessionId: string): number {
    return this.db.query<{ total: number }, [string]>(
      "SELECT count(*) AS total FROM pending_prompts WHERE session_id = ? AND state != 'claimed'",
    ).get(sessionId)?.total ?? 0;
  }

  listPendingPrompts(sessionId: string): PendingPromptRecord[] {
    const rows = this.db
      .query<any, [string]>(
        `SELECT * FROM pending_prompts
         WHERE session_id = ? AND state != 'claimed'
         ORDER BY priority DESC, created_at ASC, rowid ASC`,
      )
      .all(sessionId);
    return rows.map((r) => this.mapPendingPromptRow(r));
  }

  listAllPendingPrompts(): PendingPromptRecord[] {
    const rows = this.db
      .query<any, []>(
        `SELECT * FROM pending_prompts WHERE state != 'claimed'
         ORDER BY session_id ASC, priority DESC, created_at ASC, rowid ASC`,
      )
      .all();
    return rows.map((r) => this.mapPendingPromptRow(r));
  }

  peekPendingPrompt(sessionId: string): PendingPromptRecord | null {
    const row = this.db.query<Parameters<BotRepository["mapPendingPromptRow"]>[0], [string]>(
      `SELECT * FROM pending_prompts WHERE session_id = ?
       ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT 1`,
    ).get(sessionId);
    return row ? this.mapPendingPromptRow(row) : null;
  }

  claimPendingPrompt(sessionId: string, id: string, turnId: string): boolean {
    const now = Date.now();
    return this.db.query(
      `UPDATE pending_prompts SET state = 'claimed', turn_id = ?, claimed_at = ?, updated_at = ?,
       attempt_count = attempt_count + 1, next_attempt_at = NULL, last_error = NULL
       WHERE session_id = ? AND id = ? AND (state = 'pending' OR (state = 'retry_wait' AND next_attempt_at <= ?))
       AND NOT EXISTS (SELECT 1 FROM pending_prompts WHERE session_id = ? AND state = 'claimed')`,
    ).run(turnId, now, now, sessionId, id, now, sessionId).changes === 1;
  }

  // Called once per gateway, after the first valid Worker hello. Claimed rows
  // have never crossed the transactional dispatch boundary below.
  recoverPendingClaims(): void {
    this.db.query(
      `UPDATE pending_prompts SET state = 'pending', turn_id = NULL, claimed_at = NULL,
       updated_at = ? WHERE state = 'claimed'`,
    ).run(Date.now());
  }

  failPendingClaim(turnId: string, error: PromptFailure, retryAt: number | null): void {
    this.db.query(
      `UPDATE pending_prompts SET state = ?, last_error = ?, next_attempt_at = ?, updated_at = ?,
       turn_id = NULL, claimed_at = NULL WHERE turn_id = ? AND state = 'claimed'`,
    ).run(retryAt === null ? "failed" : "retry_wait", error, retryAt, Date.now(), turnId);
  }

  pausePendingRetries(sessionId: string): boolean {
    return this.db.query(
      `UPDATE pending_prompts SET state = 'failed', last_error = 'stopped', next_attempt_at = NULL,
       claimed_at = NULL, turn_id = NULL, updated_at = ?
       WHERE session_id = ? AND (state IN ('retry_wait', 'claimed') OR last_error = 'auth')`,
    ).run(Date.now(), sessionId).changes > 0;
  }

  resumeAuthPrompt(sessionId: string): boolean {
    return this.db.query(
      `UPDATE pending_prompts SET state = 'pending', attempt_count = 0, updated_at = ?, last_error = NULL
       WHERE session_id = ? AND state = 'failed' AND last_error = 'auth'`,
    ).run(Date.now(), sessionId).changes > 0;
  }

  commitPendingClaim(turn: SaveTurnInput & { id: string }, maxPerSession: number): boolean {
    return this.db.transaction(() => {
      const removed = this.db.query(
        "DELETE FROM pending_prompts WHERE session_id = ? AND turn_id = ? AND state = 'claimed'",
      ).run(turn.sessionId, turn.id);
      if (!removed.changes) return false;
      this.saveTurnRecord(turn, maxPerSession);
      return true;
    })();
  }

  promotePendingPrompt(sessionId: string, queueId: string): PendingPromptRecord | null {
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query<any, [string, string]>(
          "SELECT * FROM pending_prompts WHERE session_id = ? AND id = ? AND state != 'claimed'",
        )
        .get(sessionId, queueId);
      if (!existing) return null;
      const maxRow = this.db
        .query<{ max_p: number | null }, [string]>(
          "SELECT MAX(priority) AS max_p FROM pending_prompts WHERE session_id = ?",
        )
        .get(sessionId);
      const nextPriority = Math.max(0, maxRow?.max_p ?? 0) + 1;
      this.db
        .query(
          `UPDATE pending_prompts SET state = 'pending', last_error = NULL, attempt_count = 0,
           next_attempt_at = NULL, updated_at = ?, mode = 'steer', priority = ?
           WHERE session_id = ? AND id = ? AND state != 'claimed'`,
        )
        .run(Date.now(), nextPriority, sessionId, queueId);
      const updated = this.db
        .query<any, [string]>("SELECT * FROM pending_prompts WHERE id = ?")
        .get(queueId);
      return updated ? this.mapPendingPromptRow(updated) : null;
    });
    return tx();
  }

  deletePendingPrompt(sessionId: string, queueId: string): boolean {
    const res = this.db
      .query("DELETE FROM pending_prompts WHERE session_id = ? AND id = ? AND state != 'claimed'")
      .run(sessionId, queueId);
    return Number(res.changes ?? 0) > 0;
  }

  clearPendingPrompts(sessionId: string): number {
    const res = this.db
      .query("DELETE FROM pending_prompts WHERE session_id = ? AND state != 'claimed'")
      .run(sessionId);
    return Number(res.changes ?? 0);
  }
}
