import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openBotDatabase(dbPath: string): Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      chat_id INTEGER NOT NULL,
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

    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_chat_thread_active
      ON sessions(chat_id, thread_id)
      WHERE archived = 0;

    CREATE INDEX IF NOT EXISTS idx_sessions_runtime
      ON sessions(runtime_id, archived, updated_at DESC);

    CREATE TABLE IF NOT EXISTS user_prefs (
      user_id INTEGER PRIMARY KEY,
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

    CREATE INDEX IF NOT EXISTS idx_turns_session_created
      ON turns(session_id, created_at DESC);
  `);

  ensureColumn(db, "sessions", "owner_user_id", "INTEGER");
  ensureColumn(db, "sessions", "custom_title", "TEXT");
  ensureColumn(db, "sessions", "agent_title", "TEXT");
  ensureColumn(db, "sessions", "title_locked", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "user_prefs", "active_session_id", "TEXT");
  ensureColumn(db, "user_prefs", "pinned_workspaces_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "turns", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "turns", "output_images_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "turns", "segments_json", "TEXT NOT NULL DEFAULT '[]'");
}

function ensureColumn(db: Database, table: string, column: string, definition: string): void {
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}
