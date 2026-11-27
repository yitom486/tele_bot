import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ApprovalMode, CodeModeSetting } from "../config/schema";

export interface SessionRecord {
  id: string;
  chatId: number;
  threadId: number;
  runtimeId: string;
  workspaceRoot: string;
  acpSessionId: string | null;
  title: string;
  approvalMode: ApprovalMode;
  codeMode: CodeModeSetting;
  showThinking: boolean;
  showTools: boolean;
  configSnapshotJson: string | null;
  capabilitiesJson: string | null;
  statusMessageId: number | null;
  widgetMessageId: number | null;
  archived: boolean;
  customTitle: string | null;
  agentTitle: string | null;
  titleLocked: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSessionInput {
  id?: string;
  chatId: number;
  threadId: number;
  runtimeId: string;
  workspaceRoot: string;
  acpSessionId?: string | null;
  title: string;
  approvalMode?: ApprovalMode;
  codeMode?: CodeModeSetting;
  showThinking?: boolean;
  showTools?: boolean;
}

export interface UpdateSessionPatch {
  runtimeId?: string;
  workspaceRoot?: string;
  acpSessionId?: string | null;
  title?: string;
  approvalMode?: ApprovalMode;
  codeMode?: CodeModeSetting;
  showThinking?: boolean;
  showTools?: boolean;
  configSnapshotJson?: string | null;
  capabilitiesJson?: string | null;
  statusMessageId?: number | null;
  widgetMessageId?: number | null;
  archived?: boolean;
  customTitle?: string | null;
  agentTitle?: string | null;
  titleLocked?: boolean;
}

export interface UserPrefsRecord {
  userId: number;
  defaultRuntimeId: string | null;
  defaultWorkspace: string | null;
  activeSessionId: string | null;
  showThinking: boolean;
  showTools: boolean;
  updatedAt: number;
}

export interface EventLogRecord {
  id: number;
  sessionId: string | null;
  kind: string;
  summary: string;
  payloadJson: string | null;
  createdAt: number;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  toolsJson: string;
  planJson: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage: string | null;
  createdAt: number;
}

export interface SaveTurnInput {
  id?: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  tools: unknown[];
  plan: unknown[];
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage?: string | null;
}

interface RawSessionRow {
  id: string;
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
  custom_title: string | null;
  agent_title: string | null;
  title_locked: number;
  created_at: number;
  updated_at: number;
}

function mapSessionRow(row: RawSessionRow): SessionRecord {
  return {
    id: row.id,
    chatId: row.chat_id,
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

export class BotRepository {
  constructor(private readonly db: Database) {}

  getSessionById(id: string): SessionRecord | null {
    const row = this.db
      .query<RawSessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
      .get(id);
    return row ? mapSessionRow(row) : null;
  }

  getSessionByThread(chatId: number, threadId = 0): SessionRecord | null {
    const row = this.db
      .query<RawSessionRow, [number, number]>(
        "SELECT * FROM sessions WHERE chat_id = ? AND thread_id = ? AND archived = 0 LIMIT 1",
      )
      .get(chatId, threadId);
    return row ? mapSessionRow(row) : null;
  }

  listSessions(options?: { chatId?: number; includeArchived?: boolean; limit?: number }): SessionRecord[] {
    const includeArchived = options?.includeArchived ?? false;
    const limit = options?.limit ?? 50;
    if (options?.chatId !== undefined) {
      const sql = includeArchived
        ? "SELECT * FROM sessions WHERE chat_id = ? ORDER BY updated_at DESC LIMIT ?"
        : "SELECT * FROM sessions WHERE chat_id = ? AND archived = 0 ORDER BY updated_at DESC LIMIT ?";
      return this.db.query<RawSessionRow, [number, number]>(sql).all(options.chatId, limit).map(mapSessionRow);
    }
    const sql = includeArchived
      ? "SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?"
      : "SELECT * FROM sessions WHERE archived = 0 ORDER BY updated_at DESC LIMIT ?";
    return this.db.query<RawSessionRow, [number]>(sql).all(limit).map(mapSessionRow);
  }

  createSessionRecord(input: CreateSessionInput): SessionRecord {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO sessions (
          id, chat_id, thread_id, runtime_id, workspace_root, acp_session_id,
          title, approval_mode, code_mode, show_thinking, show_tools,
          archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.chatId,
        input.threadId,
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

  getUserPrefs(userId: number): UserPrefsRecord | null {
    const row = this.db
      .query<{
        user_id: number;
        default_runtime_id: string | null;
        default_workspace: string | null;
        active_session_id: string | null;
        show_thinking: number;
        show_tools: number;
        updated_at: number;
      }, [number]>("SELECT * FROM user_prefs WHERE user_id = ?")
      .get(userId);
    if (!row) return null;
    return {
      userId: row.user_id,
      defaultRuntimeId: row.default_runtime_id,
      defaultWorkspace: row.default_workspace,
      activeSessionId: row.active_session_id ?? null,
      showThinking: Boolean(row.show_thinking),
      showTools: Boolean(row.show_tools),
      updatedAt: row.updated_at,
    };
  }

  upsertUserPrefs(input: {
    userId: number;
    defaultRuntimeId?: string | null;
    defaultWorkspace?: string | null;
    activeSessionId?: string | null;
    showThinking?: boolean;
    showTools?: boolean;
  }): UserPrefsRecord {
    const existing = this.getUserPrefs(input.userId);
    const now = Date.now();
    const defaultRuntimeId =
      input.defaultRuntimeId !== undefined ? input.defaultRuntimeId : existing?.defaultRuntimeId ?? null;
    const defaultWorkspace =
      input.defaultWorkspace !== undefined ? input.defaultWorkspace : existing?.defaultWorkspace ?? null;
    const activeSessionId =
      input.activeSessionId !== undefined ? input.activeSessionId : existing?.activeSessionId ?? null;
    const showThinking = input.showThinking !== undefined ? input.showThinking : existing?.showThinking ?? false;
    const showTools = input.showTools !== undefined ? input.showTools : existing?.showTools ?? false;

    this.db
      .query(
        `INSERT INTO user_prefs (user_id, default_runtime_id, default_workspace, active_session_id, show_thinking, show_tools, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           default_runtime_id = excluded.default_runtime_id,
           default_workspace = excluded.default_workspace,
           active_session_id = excluded.active_session_id,
           show_thinking = excluded.show_thinking,
           show_tools = excluded.show_tools,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.userId,
        defaultRuntimeId,
        defaultWorkspace,
        activeSessionId,
        showThinking ? 1 : 0,
        showTools ? 1 : 0,
        now,
      );

    return this.getUserPrefs(input.userId)!;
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
          tools_json, plan_json, model_label, thinking_label, mode_label,
          phase, elapsed_sec, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.userPrompt,
        input.answerMarkdown,
        input.thoughtText,
        JSON.stringify(input.tools ?? []),
        JSON.stringify(input.plan ?? []),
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
