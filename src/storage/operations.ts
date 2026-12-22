import type { Database } from "bun:sqlite";
import type { OperationsStorePort } from "../ports/outbound";
import {
  SAMPLE_WINDOW_MS,
  SAMPLE_LIMIT,
  type HostSample,
  type ServiceReading,
  type LocalDiagnostics,
  type ExecutionUsage,
  SAMPLE_MS,
} from "../shared/operations";

export class OperationsStore implements OperationsStorePort {
  constructor(private readonly db: Database) {}

  diagnosticStats(since: number, now: number): LocalDiagnostics {
    const queue = this.db
      .query<LocalDiagnostics["queue"], [number]>(
        `
      SELECT count(*) FILTER (WHERE state='failed' AND last_error IS NOT 'stopped') AS failed,
             count(*) FILTER (WHERE state='failed' AND last_error='auth') AS auth,
             count(*) FILTER (WHERE state='failed' AND last_error='attachment') AS attachment,
             count(*) FILTER (WHERE state='failed' AND last_error='open') AS open,
             count(*) FILTER (WHERE state='retry_wait' AND next_attempt_at < ?) AS retryOverdue
      FROM pending_prompts`,
      )
      .get(now - 2 * SAMPLE_MS)!;
    // A read-only CLI may run before the gateway first migrates this database.
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_usage'").get())
      return { queue, usage: null };
    const usage = this.db
      .query<ExecutionUsage, [number, number]>(
        `
      SELECT count(*) AS runs, count(*) FILTER (WHERE failed=1) AS failed,
             count(uncached_input) AS tokenReports, count(cost_usd) AS costReports,
             sum(uncached_input) AS uncachedInputTokens, sum(cached_read) AS cachedReadTokens,
             sum(cached_write) AS cachedWriteTokens, sum(generated) AS generatedTokens,
             sum(cost_usd) AS reportedUsd, sum(cost_usd) FILTER (WHERE failed=1) AS failedUsd
      FROM agent_usage WHERE finished_at BETWEEN ? AND ?`,
      )
      .get(since, now);
    return { queue, usage };
  }

  queued() {
    return (
      this.db
        .query<{ n: number }, []>("SELECT count(*) AS n FROM pending_prompts WHERE state != 'claimed'")
        .get()?.n ?? 0
    );
  }

  readServices(): ServiceReading[] {
    // The read-only CLI may precede gateway migration. Old rows were all HTTP.
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(operations_services)").all();
    if (!columns.length) return [];
    const extra = columns.some((c) => c.name === "restarts") ? "kind,state,restarts" : "'http' AS kind";
    const metrics = columns.some((c) => c.name === "size_mib")
      ? ",expires_at AS expiresAt, used_percent AS usedPercent, free_mib AS freeMiB, size_mib AS sizeMiB"
      : "";
    const rows = this.db
      .query<ServiceReading, []>(
        `
      SELECT name, sampled_at AS at, http_status AS httpStatus, duration_ms AS durationMs, ${extra}${metrics}
      FROM operations_services`,
      )
      .all();
    return rows.map((row) => {
      const { name, at, durationMs, kind } = row;
      const base = { name, at, durationMs };
      switch (kind) {
        case "http":
          return { ...base, kind, httpStatus: row.httpStatus };
        case "disk":
          return { ...base, kind, usedPercent: row.usedPercent, freeMiB: row.freeMiB };
        case "tls":
          return { ...base, kind, state: row.state, expiresAt: row.expiresAt };
        case "redis":
          return { ...base, kind, state: row.state };
        case "sqlite":
          return { ...base, kind, state: row.state, sizeMiB: row.sizeMiB };
        case "systemd":
        case "docker":
          return { ...base, kind, state: row.state, restarts: row.restarts };
      }
    });
  }

  saveOperations(batch: { name: string; sample: HostSample }[], services: ServiceReading[] = []) {
    this.db.transaction(() => {
      // Replace this bounded snapshot atomically, including removal of deconfigured targets.
      this.db.query("DELETE FROM operations_services").run();
      for (const s of services)
        this.db
          .query(
            `INSERT INTO operations_services(name,sampled_at,http_status,duration_ms,kind,state,restarts,
              expires_at,used_percent,free_mib,size_mib) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            s.name,
            s.at,
            s.kind === "http" ? s.httpStatus : null,
            s.durationMs,
            s.kind,
            "state" in s ? s.state : null,
            "restarts" in s ? s.restarts : null,
            s.kind === "tls" ? s.expiresAt : null,
            s.kind === "disk" ? s.usedPercent : null,
            s.kind === "disk" ? s.freeMiB : null,
            s.kind === "sqlite" ? s.sizeMiB : null,
          );
      for (const { name, sample } of batch) {
        this.db
          .query("INSERT INTO operations_samples (node,sampled_at,payload) VALUES (?,?,?)")
          .run(name, sample.at, JSON.stringify(sample));
        this.db
          .query(
            `DELETE FROM operations_samples WHERE id IN (
            SELECT id FROM operations_samples WHERE node=? ORDER BY sampled_at DESC, id DESC LIMIT -1 OFFSET ?
          )`,
          )
          .run(name, SAMPLE_LIMIT);
      }
      this.db
        .query(
          "DELETE FROM operations_samples WHERE sampled_at < ? OR node NOT IN (SELECT value FROM json_each(?))",
        )
        .run(Date.now() - SAMPLE_WINDOW_MS, JSON.stringify(batch.map((n) => n.name)));
    })();
  }

  readOperations(name: string, since: number): HostSample[] {
    return this.db
      .query<{ payload: string }, [string, number]>(
        "SELECT payload FROM operations_samples WHERE node=? AND sampled_at>=? ORDER BY sampled_at, id",
      )
      .all(name, since)
      .map((row) => JSON.parse(row.payload));
  }
}
