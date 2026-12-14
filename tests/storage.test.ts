import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateDatabase, openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";

describe("SQLite repository", () => {
  test("isolates sessions by (chat_id, thread_id) and persists preferences, titles, and active session", () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);

    const s1 = repo.createSessionRecord({
      chatId: 100,
      threadId: 11,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/repo/a",
      title: "[Antigravity · a]",
    });
    const s2 = repo.createSessionRecord({
      chatId: 100,
      threadId: 12,
      runtimeId: "opencode",
      workspaceRoot: "/repo/b",
      title: "[OpenCode · b]",
      approvalMode: "auto_readonly",
    });

    expect(s1.approvalMode).toBe("auto_all");
    expect(s2.approvalMode).toBe("auto_readonly");

    expect(repo.getSessionByThread(100, 11)?.runtimeId).toBe("antigravity-cli");
    expect(repo.getSessionByThread(100, 12)?.runtimeId).toBe("opencode");

    repo.updateSessionRecord(s1.id, { acpSessionId: "acp-1", widgetMessageId: 555 });
    repo.setSessionAgentTitle(s1.id, "调试网关");
    let reloaded = repo.getSessionById(s1.id)!;
    expect(reloaded.acpSessionId).toBe("acp-1");
    expect(reloaded.widgetMessageId).toBe(555);
    expect(reloaded.agentTitle).toBe("调试网关");
    expect(reloaded.titleLocked).toBe(false);

    repo.setSessionCustomTitle(s1.id, "自定义主题");
    reloaded = repo.getSessionById(s1.id)!;
    expect(reloaded.customTitle).toBe("自定义主题");
    expect(reloaded.titleLocked).toBe(true);

    repo.setSessionCustomTitle(s1.id, null);
    reloaded = repo.getSessionById(s1.id)!;
    expect(reloaded.customTitle).toBeNull();
    expect(reloaded.titleLocked).toBe(false);

    repo.archiveSessionRecord(s1.id);
    expect(repo.getSessionByThread(100, 11)).toBeNull();

    // Archiving frees the (chat_id, thread_id) slot for a new session
    const s3 = repo.createSessionRecord({
      chatId: 100,
      threadId: 11,
      runtimeId: "codex-acp",
      workspaceRoot: "/repo/c",
      title: "[ChatGPT · c]",
    });
    expect(repo.getSessionByThread(100, 11)?.id).toBe(s3.id);

    const prefs = repo.upsertUserPrefs({
      userId: 100,
      defaultRuntimeId: "opencode",
      activeSessionId: s3.id,
    });
    expect(prefs.defaultRuntimeId).toBe("opencode");
    expect(prefs.activeSessionId).toBe(s3.id);

    repo.appendEventLog({ sessionId: s3.id, kind: "test", summary: "ok" });
    expect(repo.listEventLogs(s3.id).length).toBe(1);

    const t1 = repo.saveTurnRecord(
      {
        sessionId: s3.id,
        userPrompt: "First",
        answerMarkdown: "Answer 1",
        thoughtText: "Think 1",
        tools: [{ id: "a", title: "toolA", status: "completed" }],
        plan: [],
        modelLabel: "Model A",
        thinkingLabel: "High",
        modeLabel: "Default",
        phase: "done",
        elapsedSec: 3,
      },
      2,
    );
    const t2 = repo.saveTurnRecord(
      {
        sessionId: s3.id,
        userPrompt: "Second",
        answerMarkdown: "Answer 2",
        thoughtText: "",
        tools: [],
        plan: [],
        modelLabel: "Model A",
        thinkingLabel: "High",
        modeLabel: "Default",
        phase: "done",
        elapsedSec: 4,
      },
      2,
    );
    const t3 = repo.saveTurnRecord(
      {
        sessionId: s3.id,
        userPrompt: "Third",
        answerMarkdown: "Answer 3",
        thoughtText: "",
        tools: [],
        plan: [],
        modelLabel: "Model A",
        thinkingLabel: "High",
        modeLabel: "Default",
        phase: "done",
        elapsedSec: 5,
      },
      2,
    );
    expect(repo.getTurnById(t1.id)).toBeNull();
    expect(repo.getTurnById(t2.id)?.answerMarkdown).toBe("Answer 2");
    expect(repo.listTurnsBySession(s3.id).map((t) => t.id)).toEqual([t3.id, t2.id]);

    db.close();
  });

  test("migrates tied timestamps to indexed pagination and prunes only the target session", () => {
    const db = openBotDatabase(":memory:");
    try {
      const repo = new BotRepository(db);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_turns_session_created ON turns(session_id, created_at DESC);
        INSERT INTO turns(id, session_id, user_prompt, answer_markdown, created_at)
        VALUES ('a', 's', '', '', 10), ('b', 's', '', '', 10), ('c', 's', '', '', 10),
               ('d', 's', '', '', 10), ('other', 'another', '', '', 1);
      `);
      migrateDatabase(db);
      migrateDatabase(db);
      expect(repo.listTurnsBySession("s", 2, 1).map((turn) => turn.id)).toEqual(["c", "b"]);
      repo.saveTurnRecord({
        id: "c", sessionId: "s", userPrompt: "", answerMarkdown: "updated", thoughtText: "",
        tools: [], plan: [], modelLabel: "", thinkingLabel: "", modeLabel: "", phase: "done", elapsedSec: 1,
      }, 2);
      expect(repo.listTurnsBySession("s").map((turn) => turn.id)).toEqual(["d", "c"]);
      expect(repo.getTurnById("other")?.sessionId).toBe("another");
      const plan = db.query<{ detail: string }, []>(`
        EXPLAIN QUERY PLAN SELECT * FROM turns WHERE session_id = 's'
        ORDER BY created_at DESC, rowid DESC LIMIT 2 OFFSET 1
      `).all();
      expect(plan.map((step) => step.detail).join(" ")).not.toContain("TEMP B-TREE");
    } finally {
      db.close();
    }
  });

  test("idempotently migrates legacy tables lacking new title and active_session_id columns", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        thread_id INTEGER NOT NULL DEFAULT 0,
        runtime_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        acp_session_id TEXT,
        title TEXT NOT NULL,
        approval_mode TEXT NOT NULL DEFAULT 'auto_all',
        code_mode TEXT NOT NULL DEFAULT 'off',
        show_thinking INTEGER NOT NULL DEFAULT 1,
        show_tools INTEGER NOT NULL DEFAULT 1,
        config_snapshot_json TEXT,
        capabilities_json TEXT,
        status_message_id INTEGER,
        widget_message_id INTEGER,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE user_prefs (
        user_id INTEGER PRIMARY KEY,
        default_runtime_id TEXT,
        default_workspace TEXT,
        show_thinking INTEGER NOT NULL DEFAULT 1,
        show_tools INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO sessions (id, chat_id, thread_id, runtime_id, workspace_root, title, created_at, updated_at)
      VALUES ('legacy-1', 55, 99, 'antigravity-cli', '/tmp', 'Legacy', 1, 1);
    `);

    migrateDatabase(db);
    const repo = new BotRepository(db);
    const loaded = repo.getSessionById("legacy-1");
    expect(loaded).not.toBeNull();
    expect(loaded!.channel).toBe("telegram");
    expect(loaded!.externalChatId).toBe("55");
    expect(loaded!.externalThreadId).toBe("99");
    expect(loaded!.ownerPrincipalId).toBe("telegram:55");
    expect(loaded!.customTitle).toBeNull();
    expect(loaded!.agentTitle).toBeNull();
    expect(loaded!.titleLocked).toBe(false);

    // Non-numeric string channel principals & chat IDs (e.g. WeCom) coexist in the same DB
    const wecomSess = repo.createSessionRecord({
      channel: "wecom",
      externalChatId: "wrOgQhAA_room1",
      externalThreadId: "s:alpha",
      ownerPrincipalId: "wecom:zhangsan",
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp/wecom-ws",
      title: "WeCom Session",
    });
    expect(wecomSess.channel).toBe("wecom");
    expect(wecomSess.externalChatId).toBe("wrOgQhAA_room1");
    expect(wecomSess.externalThreadId).toBe("s:alpha");
    expect(wecomSess.ownerPrincipalId).toBe("wecom:zhangsan");
    expect(repo.getSessionByChannelThread("wecom", "wrOgQhAA_room1", "s:alpha")?.id).toBe(
      wecomSess.id,
    );

    const wecomPrefs = repo.upsertUserPrefs({
      principalId: "wecom:zhangsan",
      activeSessionId: wecomSess.id,
      pinnedWorkspaces: ["/tmp/wecom-ws"],
    });
    expect(wecomPrefs.principalId).toBe("wecom:zhangsan");
    expect(wecomPrefs.activeSessionId).toBe(wecomSess.id);
    expect(repo.getUserPrefs("wecom:zhangsan")?.pinnedWorkspaces).toEqual(["/tmp/wecom-ws"]);
    expect(repo.listRecentWorkspaces("wecom:zhangsan").map((r) => r.workspaceRoot)).toEqual([
      "/tmp/wecom-ws",
    ]);

    // Re-running migrateDatabase is idempotent and preserves non-telegram externalThreadId
    migrateDatabase(db);
    expect(repo.getSessionById(wecomSess.id)?.externalThreadId).toBe("s:alpha");
    db.close();
  });
});
