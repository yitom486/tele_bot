import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ApprovalMode, CodeModeSetting } from "../config/schema";
import type {
  ChannelId,
  CreateSessionInput,
  EventLogRecord,
  ExternalChatId,
  ExternalThreadId,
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          `DELETE FROM turns WHERE session_id = ? AND id NOT IN (
            SELECT id FROM turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
          )`,
        )
        .run(input.sessionId, input.sessionId, maxPerSession);
    }

    return this.getTurnById(id)!;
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
}
