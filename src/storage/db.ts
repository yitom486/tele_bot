import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openBotDatabase(dbPath: string): Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL DEFAULT 'telegram',
      external_chat_id TEXT NOT NULL DEFAULT '',
      external_thread_id TEXT NOT NULL DEFAULT '',
      owner_principal_id TEXT,
      channel_meta_json TEXT,
      chat_id INTEGER NOT NULL DEFAULT 0,
      thread_id INTEGER NOT NULL DEFAULT 0,
      runtime_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      acp_session_id TEXT,
      title TEXT NOT NULL,
      approval_mode TEXT NOT NULL DEFAULT 'auto_all',
      code_mode TEXT NOT NULL DEFAULT 'off',
      show_thinking INTEGER NOT NULL DEFAULT 0,
      show_tools INTEGER NOT NULL DEFAULT 0,
      config_snapshot_json TEXT,
      capabilities_json TEXT,
      available_commands_json TEXT,
      status_message_id INTEGER,
      widget_message_id INTEGER,
      archived INTEGER NOT NULL DEFAULT 0,
      owner_user_id INTEGER,
      custom_title TEXT,
      agent_title TEXT,
      title_locked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_runtime
      ON sessions(runtime_id, archived, updated_at DESC);

    CREATE TABLE IF NOT EXISTS user_prefs (
      principal_id TEXT PRIMARY KEY,
      user_id INTEGER,
      default_runtime_id TEXT,
      default_workspace TEXT,
      active_session_id TEXT,
      pinned_workspaces_json TEXT NOT NULL DEFAULT '[]',
      show_thinking INTEGER NOT NULL DEFAULT 0,
      show_tools INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS event_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_event_log_session
      ON event_log(session_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_prompt TEXT NOT NULL,
      answer_markdown TEXT NOT NULL,
      thought_text TEXT NOT NULL DEFAULT '',
      tools_json TEXT NOT NULL DEFAULT '[]',
      plan_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      output_images_json TEXT NOT NULL DEFAULT '[]',
      segments_json TEXT NOT NULL DEFAULT '[]',
      model_label TEXT NOT NULL DEFAULT '—',
      thinking_label TEXT NOT NULL DEFAULT '—',
      mode_label TEXT NOT NULL DEFAULT '—',
      phase TEXT NOT NULL DEFAULT 'done',
      elapsed_sec INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at INTEGER NOT NULL
    );

    -- A backward scan reverses both created_at and the implicit rowid tie-breaker.
    CREATE INDEX IF NOT EXISTS idx_turns_session_time
      ON turns(session_id, created_at);
    DROP INDEX IF EXISTS idx_turns_session_created;

    CREATE TABLE IF NOT EXISTS operations_services (
      name TEXT PRIMARY KEY,
      sampled_at INTEGER NOT NULL,
      http_status INTEGER,
      duration_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS operations_samples (
      id INTEGER PRIMARY KEY,
      node TEXT NOT NULL,
      sampled_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_operations_node ON operations_samples(node, sampled_at);

    CREATE TABLE IF NOT EXISTS turn_traces (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      trace_id TEXT NOT NULL,
      gateway TEXT,
      worker TEXT,
      UNIQUE(session_id, trace_id)
    );
    CREATE INDEX IF NOT EXISTS idx_trace_session ON turn_traces(session_id, id);
    CREATE TRIGGER IF NOT EXISTS clear_archived_traces
      AFTER UPDATE OF archived ON sessions WHEN NEW.archived = 1
      BEGIN
        DELETE FROM turn_traces WHERE session_id = NEW.id;
      END;

    CREATE TABLE IF NOT EXISTS session_metrics (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      finished_at INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('done','error','stopped','interrupted','unconfirmed')),
      duration_ms INTEGER NOT NULL,
      first_text_ms INTEGER,
      tools INTEGER NOT NULL,
      peak INTEGER NOT NULL,
      failed_tools INTEGER NOT NULL,
      timed_tools INTEGER NOT NULL,
      tool_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_metrics ON session_metrics(session_id);
    CREATE TRIGGER IF NOT EXISTS clear_archived_metrics
      AFTER UPDATE OF archived ON sessions WHEN NEW.archived = 1
      BEGIN
        DELETE FROM session_metrics WHERE session_id = NEW.id;
      END;

    CREATE TABLE IF NOT EXISTS agent_usage (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      trace_id TEXT NOT NULL,
      finished_at INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      uncached_input INTEGER,
      cached_read INTEGER,
      cached_write INTEGER,
      generated INTEGER,
      cost_usd REAL,
      UNIQUE(session_id, trace_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_usage_time ON agent_usage(finished_at);
    CREATE TRIGGER IF NOT EXISTS clear_archived_usage
      AFTER UPDATE OF archived ON sessions WHEN NEW.archived = 1
      BEGIN
        DELETE FROM agent_usage WHERE session_id = NEW.id;
      END;

    CREATE TABLE IF NOT EXISTS pending_prompts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT,
      mode TEXT NOT NULL DEFAULT 'follow_up',
      priority INTEGER NOT NULL DEFAULT 0,
      prompt_text TEXT NOT NULL,
      display_prompt TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      attachment_ids_json TEXT NOT NULL DEFAULT '[]',
      images_json TEXT NOT NULL DEFAULT '[]',
      channel TEXT NOT NULL DEFAULT 'telegram',
      external_chat_id TEXT NOT NULL DEFAULT '',
      inbound_external_thread_id TEXT NOT NULL DEFAULT '',
      chat_id INTEGER,
      inbound_thread_id INTEGER,
      reply_to_message_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pending_prompts_session_order
      ON pending_prompts(session_id, priority DESC, created_at ASC);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_prompts_session_reqid
      ON pending_prompts(session_id, request_id)
      WHERE request_id IS NOT NULL AND request_id != '';
  `);

  ensureColumn(db, "operations_services", "kind", "TEXT NOT NULL DEFAULT 'http'");
  ensureColumn(db, "operations_services", "state", "TEXT");
  ensureColumn(db, "operations_services", "restarts", "INTEGER");
  ensureColumn(db, "operations_services", "expires_at", "INTEGER");
  ensureColumn(db, "operations_services", "used_percent", "REAL");
  ensureColumn(db, "operations_services", "free_mib", "INTEGER");
  ensureColumn(db, "operations_services", "size_mib", "REAL");
  ensureColumn(db, "pending_prompts", "state", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(db, "pending_prompts", "turn_id", "TEXT");
  ensureColumn(db, "pending_prompts", "attempt_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "pending_prompts", "next_attempt_at", "INTEGER");
  ensureColumn(db, "pending_prompts", "last_error", "TEXT");
  ensureColumn(db, "pending_prompts", "claimed_at", "INTEGER");
  ensureColumn(db, "pending_prompts", "updated_at", "INTEGER");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_claim ON pending_prompts(session_id) WHERE state = 'claimed'");
  ensureColumn(db, "sessions", "channel", "TEXT NOT NULL DEFAULT 'telegram'");
  ensureColumn(db, "sessions", "external_chat_id", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "sessions", "external_thread_id", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "sessions", "owner_principal_id", "TEXT");
  ensureColumn(db, "sessions", "channel_meta_json", "TEXT");
  ensureColumn(db, "sessions", "owner_user_id", "INTEGER");
  ensureColumn(db, "sessions", "custom_title", "TEXT");
  ensureColumn(db, "sessions", "agent_title", "TEXT");
  ensureColumn(db, "sessions", "title_locked", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "available_commands_json", "TEXT");

  db.exec(`
    UPDATE sessions SET channel = 'telegram' WHERE channel IS NULL OR channel = '';
    UPDATE sessions SET external_chat_id = CAST(chat_id AS TEXT) WHERE external_chat_id IS NULL OR external_chat_id = '';
    UPDATE sessions SET external_thread_id = CAST(thread_id AS TEXT) WHERE channel = 'telegram' AND (external_thread_id IS NULL OR external_thread_id = '');
    UPDATE sessions SET owner_principal_id = channel || ':' || COALESCE(owner_user_id, chat_id) WHERE owner_principal_id IS NULL OR owner_principal_id = '';

    DROP INDEX IF EXISTS idx_sessions_chat_thread_active;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_channel_chat_thread_active
      ON sessions(channel, external_chat_id, external_thread_id)
      WHERE archived = 0;
    CREATE INDEX IF NOT EXISTS idx_sessions_owner_principal
      ON sessions(owner_principal_id, archived, updated_at DESC);
  `);

  migrateUserPrefsTable(db);

  ensureColumn(db, "turns", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "turns", "output_images_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "turns", "segments_json", "TEXT NOT NULL DEFAULT '[]'");
}

function migrateUserPrefsTable(db: Database): void {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(user_prefs)").all();
  if (!cols.some((c) => c.name === "principal_id")) {
    ensureColumn(db, "user_prefs", "active_session_id", "TEXT");
    ensureColumn(db, "user_prefs", "pinned_workspaces_json", "TEXT NOT NULL DEFAULT '[]'");

    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE user_prefs_v2 (
          principal_id TEXT PRIMARY KEY,
          user_id INTEGER,
          default_runtime_id TEXT,
          default_workspace TEXT,
          active_session_id TEXT,
          pinned_workspaces_json TEXT NOT NULL DEFAULT '[]',
          show_thinking INTEGER NOT NULL DEFAULT 0,
          show_tools INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );

        INSERT INTO user_prefs_v2 (
          principal_id, user_id, default_runtime_id, default_workspace,
          active_session_id, pinned_workspaces_json, show_thinking, show_tools, updated_at
        )
        SELECT
          'telegram:' || CAST(user_id AS TEXT),
          user_id,
          default_runtime_id,
          default_workspace,
          active_session_id,
          COALESCE(pinned_workspaces_json, '[]'),
          show_thinking,
          show_tools,
          updated_at
        FROM user_prefs;

        DROP TABLE user_prefs;
        ALTER TABLE user_prefs_v2 RENAME TO user_prefs;
      `);
    });
    migrate();
  } else {
    ensureColumn(db, "user_prefs", "user_id", "INTEGER");
    ensureColumn(db, "user_prefs", "active_session_id", "TEXT");
    ensureColumn(db, "user_prefs", "pinned_workspaces_json", "TEXT NOT NULL DEFAULT '[]'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_user_prefs_user_id ON user_prefs(user_id);");
}

function ensureColumn(db: Database, table: string, column: string, definition: string): void {
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}
