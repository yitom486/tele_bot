import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { expect, test } from "bun:test";
import { SessionMetrics } from "../src/application/session-metrics";
import type { LiveStreamDeltaDto } from "../src/shared/contracts";
import { createIntegrationHarness } from "./integration/harness";

test("session metrics stay owner scoped, content free and separate from other sessions", async () => {
  const other = 812345;
  const h = await createIntegrationHarness({ extraAllowedUserIds: [other] });
  try {
    const make = (threadId: number) =>
      h.container.repo.createSessionRecord({
        chatId: h.ownerId,
        ownerUserId: h.ownerId,
        threadId,
        workspaceRoot: h.wsA,
        runtimeId: "antigravity-cli",
        title: "private-name",
      }).id;
    const id = make(81);
    const path = (sid: string) => "/api/sessions/" + sid + "/metrics";
    await h.container.turnService.executeTurn({ sessionId: id, promptText: "private-input" });
    h.container.repo.enqueuePendingPrompt({
      sessionId: id,
      mode: "follow_up",
      promptText: "private-queue",
      displayPrompt: "private-queue",
    });
    expect((await h.apiFetch(path(id), {}, other)).status).toBe(403);
    const res = await h.apiFetch(path(id));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).not.toMatch(/private-|Default mock|workspace|prompt/i);
    expect(body).not.toContain(id);
    expect(JSON.parse(body)).toMatchObject({
      running: false,
      queued: 1,
      recent: [{ outcome: "done", firstTextMs: expect.any(Number) }],
    });
    expect(await (await h.apiFetch(path(make(82)))).json()).toMatchObject({ recent: [], queued: 0 });
  } finally {
    await h.dispose();
  }
});

test("only new submissions start timers, tool snapshots replace totals and completion is counted once", () => {
  const { db, repo } = createSqliteRepository(":memory:");
  const create = (id: string, threadId: number) =>
    repo.createSessionRecord({
      id,
      chatId: 1,
      threadId,
      runtimeId: "codex-native",
      workspaceRoot: "/tmp",
      title: "test",
    });
  create("s", 1);
  let now = 100;
  const metrics = new SessionMetrics(
    { isSessionTurnRunning: () => true, isDraining: () => false },
    repo,
    () => "connected",
    () => now,
  );
  const payload: LiveStreamDeltaDto = {
    sessionId: "s",
    startedAt: 100,
    userPrompt: "secret",
    phase: "thinking",
    elapsedSec: 0,
    thoughtText: "secret",
    thoughtLength: 6,
    toolCount: 0,
    answerLength: 0,
    answerPreview: "",
    answerMarkdown: "",
  };
  const finish = () => metrics.observe({ type: "turn.finished", sessionId: "s", turnId: "t" });
  const update = (delta: Partial<LiveStreamDeltaDto>) =>
    metrics.observe({
      type: "turn.delta",
      payload: { ...payload, turnId: "t", ...delta },
    });
  update({ answerLength: 12 });
  finish();
  expect(metrics.read("s").recent).toEqual([]);
  metrics.observe({ type: "turn.delta", payload, initial: true });
  const tool = { id: "1", title: "private-tool", status: "running", concurrencyAtStart: 1 };
  update({ tools: [tool, { ...tool, id: "2", approvalOnly: true }] });
  expect(metrics.read("s").activeTools).toBe(1);
  now = 160;
  update({ turnId: "old", answerLength: 20 });
  metrics.observe({ type: "turn.finished", sessionId: "s", turnId: "old" });
  now = 180;
  update({ answerLength: 1, answerDelta: "a" });
  now = 420;
  for (let i = 0; i < 2; i++)
    update({
      answerLength: 5,
      tools: [
        { ...tool, status: "failed", durationMs: 80 },
        { ...tool, id: "3", kind: "subagent" },
      ],
    });
  finish();
  finish();
  expect(metrics.read("s").recent).toEqual([
    {
      outcome: "unconfirmed",
      finishedAt: 420,
      durationMs: 320,
      firstTextMs: 80,
      peak: 1,
      failedTools: 1,
      tools: 1,
      timedTools: 1,
      toolMs: 80,
    },
  ]);
  for (let i = 0; i < 31; i++) {
    metrics.observe({ type: "turn.delta", payload, initial: true });
    finish();
  }
  expect(metrics.read("s").recent).toHaveLength(30);
  expect(metrics.read("s").recent[0].firstTextMs).toBeNull();
  for (let i = 0; i < 128; i++) {
    create(String(i), i + 2);
    metrics.observe({ type: "turn.delta", payload: { ...payload, sessionId: String(i) }, initial: true });
    metrics.observe({ type: "turn.finished", sessionId: String(i), turnId: "" });
  }
  expect(metrics.read("s").recent).toHaveLength(0);
  expect(metrics.read("127").recent).toHaveLength(1);
  db.close();
});

test("local measurements survive closing SQLite and do not retain content", () => {
  const dir = mkdtempSync(join(tmpdir(), "tele-metrics-"));
  const path = join(dir, "test.sqlite");
  const turns = { isSessionTurnRunning: () => false, isDraining: () => false };
  const id = "local";
  let store = createSqliteRepository(path);
  try {
    store.repo.createSessionRecord({
      id,
      chatId: 1,
      threadId: 1,
      runtimeId: "codex-native",
      workspaceRoot: dir,
      title: "private-title",
    });
    const metrics = new SessionMetrics(turns, store.repo, () => "embedded");
    metrics.observe({
      type: "turn.delta",
      initial: true,
      payload: {
        sessionId: id,
        startedAt: Date.now(),
        userPrompt: "private-input",
        phase: "thinking",
        elapsedSec: 0,
        thoughtText: "private-thought",
        thoughtLength: 15,
        toolCount: 0,
        answerLength: 0,
        answerMarkdown: "",
        answerPreview: "",
      },
    });
    metrics.observe({ type: "turn.finished", turnId: "", sessionId: id });
    const before = metrics.read(id).recent;
    expect(before).toHaveLength(1);
    store.db.close();
    store = createSqliteRepository(path);
    const restarted = new SessionMetrics(turns, store.repo, () => "embedded");
    expect(restarted.read(id).recent).toEqual(before);
    const rows = store.db.query("SELECT * FROM session_metrics").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("private-");
    store.repo.archiveSessionRecord(id);
    store.repo.saveMeasurement(id, before[0]);
    expect(restarted.read(id).recent).toEqual([]);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
