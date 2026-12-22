import { expect, test } from "bun:test";
import { LocalTelemetry } from "../src/adapters/otel-telemetry.adapter";
import { GatewayMeter } from "../src/adapters/otel-metrics";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { createIntegrationHarness } from "./integration/harness";
import type { TurnTrace } from "../src/shared/telemetry";

test("local OTel spans follow a single execution without leaking tool details or principals", async () => {
  const h = await createIntegrationHarness({
    operations: { principals: ["telegram:123456789"] },
    extraAllowedUserIds: [767],
  });
  try {
    const make = (threadId: number) =>
      h.container.repo.createSessionRecord({
        chatId: h.ownerId,
        ownerUserId: h.ownerId,
        threadId,
        workspaceRoot: h.wsA,
        runtimeId: "antigravity-cli",
        title: "sensitive-name",
      }).id;
    const id = make(21);
    h.acp.nextScript = {
      answerChunks: ["sensitive-answer"],
      toolCall: { id: "sensitive-id", title: "sensitive-tool", kind: "read", detail: "sensitive-detail" },
    };
    await h.container.turnService.executeTurn({ sessionId: id, promptText: "sensitive-input" });
    const path = "/api/sessions/" + id + "/metrics";
    expect((await h.apiFetch(path, {}, 767)).status).toBe(403);
    const data = await (await h.apiFetch(path)).json();
    expect(data.traces).toHaveLength(1);
    const turn: TurnTrace = data.traces[0];
    expect(turn.traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.stringify(turn)).not.toMatch(/sensitive|telegram|workspace/i);
    expect(JSON.stringify(turn)).not.toContain(id);
    const span = (name: string) => turn.spans.find((s) => s.name === name);
    expect(span("gateway.turn")?.parentSpanId).toBeNull();
    expect(span("session.open")?.parentSpanId).toBe(span("gateway.turn")?.spanId);
    expect(span("acp.first_text")?.parentSpanId).toBe(span("acp.run")?.spanId);
    expect(span("acp.tool")?.parentSpanId).toBe(span("acp.run")?.spanId);
    expect(span("channel.deliver")?.status).toBe("ok");
    expect(h.container.sessionMetrics.read(make(22)).traces).toEqual([]);
    const report = await (await h.apiFetch("/api/operations")).json();
    expect(report.telemetry).toMatchObject({ executions: 1, errors: 0, meanMs: expect.any(Number) });
    expect(JSON.stringify(report)).not.toContain(turn.traceId);
    h.container.repo.archiveSessionRecord(id);
    expect(h.container.sessionMetrics.read(id).traces).toEqual([]);
  } finally {
    await h.dispose();
  }
});

test("tool budgets, malformed trace parents, partial turns and late completions stay isolated", async () => {
  const { db, repo } = createSqliteRepository(":memory:");
  const meter = new GatewayMeter();
  const tel = new LocalTelemetry(db, meter);
  try {
    const make = (id: string, threadId: number) =>
      repo.createSessionRecord({
        id,
        chatId: 10,
        threadId,
        runtimeId: "antigravity-cli",
        workspaceRoot: "/tmp",
        title: "test",
      });
    make("one", 1);
    make("two", 2);
    expect(tel.worker("one", "garbage")).toBeUndefined();
    expect(tel.worker("one", "00-" + "0".repeat(32) + "-" + "0".repeat(16) + "-01")).toBeUndefined();
    const run = tel.begin("one", Date.now());
    run?.startAgent();
    const second = tel.begin("two", Date.now());
    second?.startAgent();
    const late = tel.traceMcp("one", "mcp.call");
    for (let i = 0; i < 40; i++) tel.traceMcp("one", "mcp.call")?.("ok");
    tel.traceMcp("two", "mcp.call")?.("error");
    run?.finish("ok");
    late?.("ok");
    second?.finish("error");
    expect(tel.read("one")[0].truncated).toBe(true);
    expect(tel.read("one")[0].spans.filter((s) => s.name === "mcp.call")).toHaveLength(32);
    expect(tel.read("two")[0].spans.filter((s) => s.name === "mcp.call")).toMatchObject([
      { status: "error" },
    ]);
    expect(await meter.reader.snapshot()).toMatchObject({ executions: 2, errors: 1 });
    for (let i = 0; i < 6; i++) tel.begin("one", Date.now())?.finish("stopped");
    expect(tel.read("one")).toHaveLength(5);
    const archived = tel.begin("one", Date.now());
    repo.archiveSessionRecord("one");
    archived?.finish("incomplete");
    expect(tel.read("one")).toEqual([]);
    expect(await meter.reader.snapshot()).toMatchObject({ executions: 8, errors: 1 });
  } finally {
    await tel.shutdown();
    db.close();
  }
});

test("failed trace storage does not change a successful turn or stall the next one", async () => {
  const h = await createIntegrationHarness();
  try {
    const { id } = h.container.repo.createSessionRecord({
      chatId: h.ownerId,
      threadId: 90,
      ownerUserId: h.ownerId,
      runtimeId: "antigravity-cli",
      workspaceRoot: h.wsA,
      title: "test",
    });
    h.container.db.exec(
      "CREATE TRIGGER reject_trace BEFORE INSERT ON turn_traces BEGIN SELECT RAISE(FAIL,'trace unavailable'); END",
    );
    await h.container.turnService.executeTurn({ sessionId: id, promptText: "first" });
    h.container.db.exec("DROP TRIGGER reject_trace");
    await h.container.turnService.executeTurn({ sessionId: id, promptText: "second" });
    expect(h.container.turnService.listTurns(id).map((t) => t.phase)).toEqual(["done", "done"]);
    expect(h.container.sessionMetrics.read(id).traces).toHaveLength(1);
  } finally {
    await h.dispose();
  }
});
