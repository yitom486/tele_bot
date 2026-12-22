import type { Database } from "bun:sqlite";
import type { TurnSpendDto } from "../shared/contracts";
import { SAMPLE_WINDOW_MS } from "../shared/operations";
import type { TurnTrace } from "../shared/telemetry";

type Batch = Omit<TurnTrace, "traceId">;
interface Row {
  traceId: string;
  gateway: string | null;
  worker: string | null;
}

// A detached Worker and its gateway each commit one bounded batch, in either order.
export class TraceStore {
  constructor(
    private readonly db: Database,
    private readonly collectUsage = false,
  ) {}
  save(sessionId: string, traceId: string, role: "gateway" | "worker", batch: Batch, spend?: TurnSpendDto) {
    this.db.transaction(() => {
      const written = this.db
        .query(
          `INSERT INTO turn_traces(session_id,trace_id,${role})
           SELECT id,?,? FROM sessions WHERE id=? AND archived=0
           ON CONFLICT(session_id,trace_id) DO UPDATE SET ${role}=excluded.${role}`,
        )
        .run(traceId, JSON.stringify(batch), sessionId);
      if (!written.changes) return;
      // Only the executing host has acp.run. Gateway delivery and Worker replay cannot add charges.
      const agent = this.collectUsage && batch.spans.find((s) => s.name === "acp.run");
      if (agent) {
        const generated = spend
          ? spend.outputTokens + (spend.reasoningIncludedInOutput ? 0 : spend.reasoningTokens)
          : null;
        this.db
          .query(
            `INSERT INTO agent_usage
          (session_id,trace_id,finished_at,failed,uncached_input,cached_read,cached_write,generated,cost_usd)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,trace_id) DO NOTHING`,
          )
          .run(
            sessionId,
            traceId,
            agent.startedAt + agent.durationMs,
            Number(agent.status === "error"),
            spend?.uncachedInputTokens ?? null,
            spend?.cachedReadTokens ?? null,
            spend?.cachedWriteTokens ?? null,
            generated,
            spend?.costUsd ?? null,
          );
        this.db.query("DELETE FROM agent_usage WHERE finished_at < ?").run(Date.now() - SAMPLE_WINDOW_MS);
        this.db.query("DELETE FROM agent_usage WHERE id <= (SELECT max(id) - 10000 FROM agent_usage)").run();
      }
      this.db
        .query(
          `DELETE FROM turn_traces WHERE id IN
           (SELECT id FROM turn_traces WHERE session_id=? ORDER BY id DESC LIMIT -1 OFFSET 5)`,
        )
        .run(sessionId);
      this.db
        .query(
          `DELETE FROM turn_traces WHERE session_id IN (
             SELECT session_id FROM turn_traces GROUP BY session_id ORDER BY MAX(id) DESC LIMIT -1 OFFSET 128
           )`,
        )
        .run();
    })();
  }
  read(sessionId: string): TurnTrace[] {
    return this.db
      .query<Row, [string]>(
        "SELECT trace_id AS traceId,gateway,worker FROM turn_traces WHERE session_id=? ORDER BY id DESC LIMIT 5",
      )
      .all(sessionId)
      .map((row) => {
        const parts: Batch[] = [row.gateway, row.worker].flatMap((raw) => (raw ? [JSON.parse(raw)] : []));
        return {
          traceId: row.traceId,
          spans: parts
            .flatMap((p) => p.spans)
            .sort((a, b) => {
              if (a.parentSpanId === b.spanId) return 1;
              if (b.parentSpanId === a.spanId) return -1;
              return a.startedAt - b.startedAt || b.durationMs - a.durationMs;
            }),
          truncated: parts.some((p) => p.truncated),
        };
      });
  }
}
