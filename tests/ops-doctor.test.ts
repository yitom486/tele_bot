import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { LocalTelemetry } from "../src/adapters/otel-telemetry.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { diagnoseOperations } from "../src/application/operations";
import { OperationsSchema } from "../src/config/schema";
import { OperationsStore } from "../src/storage/operations";
import { createIntegrationHarness } from "./integration/harness";

const config = OperationsSchema.parse({ principals: ["telegram:123456789"], name: "Main" });
const spend = {
  accounting: "turn_cumulative" as const,
  uncachedInputTokens: 11,
  cachedReadTokens: 50,
  cachedWriteTokens: 3,
  outputTokens: 6,
  reasoningTokens: 2,
  reasoningIncludedInOutput: true,
  costUsd: 0.25,
};

test("the compact diagnosis is operator-only and omits private data", async () => {
  const h = await createIntegrationHarness({ operations: config, extraAllowedUserIds: [7788] });
  try {
    const path = "/api/operations/diagnosis";
    expect((await h.apiFetch(path, {}, 7788)).status).toBe(403);
    expect((await fetch(h.baseUrl + path, { headers: { "x-dev-bypass": "1" } })).status).toBe(403);
    for (const minutes of ["0", "61", "1.2", "abc"])
      expect((await h.apiFetch(path + "?minutes=" + minutes)).status).toBe(400);
    const id = h.container.repo.createSessionRecord({
      chatId: h.ownerId,
      ownerUserId: h.ownerId,
      threadId: 21,
      workspaceRoot: h.wsA,
      runtimeId: "antigravity-cli",
      title: "private-name",
    }).id;
    h.acp.nextScript = { usage: { used: 98765, size: 123456, turnSpend: spend } };
    await h.container.turnService.executeTurn({ sessionId: id, promptText: "private-text" });
    const res = await h.apiFetch(path + "?minutes=5");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const data = await res.json();
    expect(data).toMatchObject({
      status: "ok",
      windowMinutes: 5,
      issues: [],
      local: { usage: { runs: 1, tokenReports: 1, costReports: 1, reportedUsd: 0.25, generatedTokens: 6 } },
    });
    expect(JSON.stringify(data)).not.toMatch(/private|telegram|98765|samples|traceId/);
    expect(JSON.stringify(data)).not.toContain(id);
  } finally {
    await h.dispose();
  }
});

test("one cumulative reading per execution, excluding replay, snapshots and unreported costs", async () => {
  const { db, repo } = createSqliteRepository(":memory:");
  const tel = new LocalTelemetry(db, undefined, true);
  const worker = new LocalTelemetry(db, undefined, true);
  try {
    const id = repo.createSessionRecord({
      chatId: 10,
      threadId: 1,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp",
      title: "test",
    }).id;
    const parent = tel.begin(id, Date.now())!;
    const exec = worker.worker(id, parent.traceparent)!;
    exec.startAgent();
    for (const tokens of [1, 11, 11])
      exec.observe({
        type: "usage_updated",
        sessionId: id,
        usage: { turnSpend: { ...spend, uncachedInputTokens: tokens } },
      });
    exec.finish("error");
    parent.finish("error");
    for (const turnSpend of [
      { ...spend, accounting: "snapshot" },
      { ...spend, outputTokens: -1 },
      { ...spend, reasoningIncludedInOutput: false, costUsd: undefined },
    ]) {
      const run = tel.begin(id, Date.now())!;
      run.startAgent();
      run.observe({ type: "usage_updated", sessionId: id, usage: { used: 9999, turnSpend } });
      run.finish("ok");
    }
    const read = () => diagnoseOperations(config, new OperationsStore(db), 15).local.usage;
    expect(read()).toMatchObject({
      runs: 4,
      failed: 1,
      tokenReports: 2,
      costReports: 1,
      uncachedInputTokens: 22,
      cachedReadTokens: 100,
      cachedWriteTokens: 6,
      generatedTokens: 14,
      reportedUsd: 0.25,
      failedUsd: 0.25,
    });
    repo.archiveSessionRecord(id);
    expect(read()).toMatchObject({ runs: 0, reportedUsd: null, generatedTokens: null });
  } finally {
    await tel.shutdown();
    await worker.shutdown();
    db.close();
  }
});

test("stale nodes, sustained overload and overdue retries have bounded actionable evidence", () => {
  const { db } = createSqliteRepository(":memory:");
  try {
    const store = new OperationsStore(db);
    const now = Date.now();
    const read = () => diagnoseOperations(config, store, 15, now);
    expect(read().status).toBe("unknown");
    const value = {
      cpu: 95,
      memory: 30,
      worker: "connected" as const,
      active: 0,
      queued: 0,
      rssMiB: 12,
      draining: false,
    };
    store.saveOperations(
      [90, 60, 30].map((s) => ({ name: "Main", sample: { at: now - s * 1000, value, issue: null } })),
    );
    expect(read().issues).toContainEqual(
      expect.objectContaining({ code: "cpu", node: "Main", next: expect.any(String) }),
    );
    expect(diagnoseOperations(config, store, 15, now + 90000).issues[0].code).toBe("stale");
    db.query(
      "INSERT INTO pending_prompts(id,session_id,prompt_text,display_prompt,created_at,state,next_attempt_at) VALUES (?,?,?,?,?,?,?)",
    ).run("p", "s", "private", "private", now - 120000, "retry_wait", now - 90000);
    store.saveOperations([{ name: "Main", sample: { at: now, value: null, issue: "denied" } }]);
    expect(read().local.queue.retryOverdue).toBe(1);
    expect(read().issues.map((i) => i.code)).toEqual(expect.arrayContaining(["denied", "retry_overdue"]));
    expect(JSON.stringify(read())).not.toContain("private");
  } finally {
    db.close();
  }
});

test("issues-only CLI checks an old database without migrating it and separates queue actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-doctor-"));
  const { db } = createSqliteRepository(join(dir, "tele_bot.sqlite"));
  try {
    const file = join(dir, "config.yaml");
    await Bun.write(file, JSON.stringify({ operations: config, session: { dataDir: dir } }));
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/scripts/ops-doctor.ts"), ...args], {
        cwd: dir,
        env: { TELE_BOT_CONFIG: file },
      });
    db.exec("DROP TABLE agent_usage");
    const store = new OperationsStore(db);
    const value = {
      cpu: 20,
      memory: 30,
      worker: "connected" as const,
      active: 0,
      queued: 0,
      rssMiB: 12,
      draining: false,
    };
    store.saveOperations([{ name: "Main", sample: { at: Date.now(), value, issue: null } }]);
    const insert = db.query(
      "INSERT INTO pending_prompts(id,session_id,prompt_text,display_prompt,created_at,state,last_error) VALUES (?,'s','secret','secret',1,'failed',?)",
    );
    insert.run("1", "stopped");
    const ok = run("--issues-only");
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString().trim()).toBe('{"status":"ok"}');
    expect(run("--minutes", "999").exitCode).toBe(2);
    insert.run("2", "auth");
    insert.run("3", "attachment");
    const warning = run("--issues-only");
    expect(warning.exitCode).toBe(1);
    const fingerprint = JSON.parse(warning.stdout.toString()).fingerprint;
    expect(fingerprint).toMatch(/^[a-f0-9]{16}$/);
    const repeat = run("--previous", fingerprint);
    expect(repeat.exitCode).toBe(1);
    expect(JSON.parse(repeat.stdout.toString())).toEqual({ status: "warning", fingerprint, unchanged: true });
    expect(run("--previous", "invalid").exitCode).toBe(2);
    expect(warning.stdout.toString()).not.toContain("secret");
    expect(JSON.parse(warning.stdout.toString()).issues.map((i: { code: string }) => i.code)).toEqual([
      "queue_auth",
      "queue_attachment",
    ]);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='agent_usage'").get()).toBeNull();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage collection is opt-in, windowed and independent of trace eviction", async () => {
  const { db, repo } = createSqliteRepository(":memory:");
  const disabled = new LocalTelemetry(db);
  const enabled = new LocalTelemetry(db, undefined, true);
  try {
    const id = repo.createSessionRecord({
      chatId: 10,
      threadId: 1,
      runtimeId: "antigravity-cli",
      workspaceRoot: "/tmp",
      title: "test",
    }).id;
    const store = new OperationsStore(db);
    const execute = (tel: LocalTelemetry) => {
      const run = tel.begin(id, Date.now())!;
      run.startAgent();
      run.observe({ type: "usage_updated", sessionId: id, usage: { turnSpend: { ...spend, costUsd: 0 } } });
      run.finish("ok");
    };
    execute(disabled);
    expect(diagnoseOperations(config, store, 15).local.usage?.runs).toBe(0);
    for (let i = 0; i < 7; i++) execute(enabled);
    expect(enabled.read(id)).toHaveLength(5);
    const now = Date.now() + 120_000;
    expect(diagnoseOperations(config, store, 1, now).local.usage?.runs).toBe(0);
    expect(diagnoseOperations(config, store, 15, now).local.usage).toMatchObject({
      runs: 7,
      costReports: 7,
      reportedUsd: 0,
      failedUsd: null,
    });
    const late = enabled.begin(id, Date.now())!;
    late.startAgent();
    repo.archiveSessionRecord(id);
    late.finish("error");
    expect(diagnoseOperations(config, store, 15).local.usage?.runs).toBe(0);
  } finally {
    await disabled.shutdown();
    await enabled.shutdown();
    db.close();
  }
});
