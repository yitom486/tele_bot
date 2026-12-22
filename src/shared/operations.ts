import type { SessionMetricsDto } from "./session-metrics";

export const SAMPLE_MS = 30_000;
export const SAMPLE_LIMIT = 120;
export const SAMPLE_WINDOW_MS = SAMPLE_LIMIT * SAMPLE_MS;

export interface HostReading {
  cpu: number | null;
  memory: number;
  rssMiB: number;
  worker: SessionMetricsDto["worker"];
  active: number;
  queued: number;
  draining: boolean;
}

export type HostSample = { at: number } & (
  { value: HostReading; issue: null } | { value: null; issue: "unreachable" | "denied" | "invalid" }
);

export interface OperationsAlert {
  kind: "cpu" | "memory" | "worker" | "unreachable" | "denied" | "invalid";
  startedAt: number;
  recoveredAt: number | null;
}

export interface OperationsNode {
  name: string;
  samples: HostSample[];
  alerts: OperationsAlert[];
}

export interface OperationsReport {
  telemetry?: import("./telemetry").GatewayMetrics;
  nodes: OperationsNode[];
  thresholds: { cpu: number; memory: number };
}

/** Aggregates for completed ACP executions on this database only. */
export interface ExecutionUsage {
  runs: number;
  failed: number;
  tokenReports: number;
  costReports: number;
  uncachedInputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  generatedTokens: number | null;
  reportedUsd: number | null;
  failedUsd: number | null;
}

export interface LocalDiagnostics {
  queue: { failed: number; auth: number; attachment: number; open: number; retryOverdue: number };
  usage: ExecutionUsage | null;
}

export type LocalServiceState =
  | "running"
  | "starting"
  | "restarting"
  | "stopping"
  | "paused"
  | "inactive"
  | "failed"
  | "unhealthy"
  | "missing"
  | "denied"
  | "timeout"
  | "unavailable"
  | "invalid";

export const TLS_REFRESH_MS = 15 * 60_000;
export type TlsStatus = "valid" | "invalid" | "expired" | "unreachable";
export type DatabaseStatus = "ready" | "auth_required" | "unavailable";

export type ServiceReading = {
  name: string;
  at: number;
  durationMs: number;
} & (
  | { kind: "tls"; state: TlsStatus; expiresAt: number | null }
  | { kind: "disk"; usedPercent: number | null; freeMiB: number | null }
  | { kind: "sqlite"; state: DatabaseStatus; sizeMiB: number | null }
  | { kind: "redis"; state: DatabaseStatus }
  | { kind: "http"; httpStatus: number | null }
  | { kind: "systemd" | "docker"; state: LocalServiceState; restarts: number | null }
);

export type ServiceCode =
  | "tls_expiring"
  | "tls_invalid"
  | "tls_expired"
  | "tls_unreachable"
  | "disk_high"
  | "disk_unavailable"
  | "database_unavailable"
  | "redis_auth"
  | "service_state"
  | "service_probe"
  | "service_http"
  | "service_unreachable"
  | "service_stale";
export type DiagnosisCode =
  | ServiceCode
  | OperationsAlert["kind"]
  | "stale"
  | "draining"
  | "queue_auth"
  | "queue_attachment"
  | "queue_open"
  | "queue_failed"
  | "retry_overdue"
  | "agent_error";
export interface OperationsDiagnosis {
  status: "ok" | "unknown" | "warning" | "critical";
  windowMinutes: number;
  nodes: { name: string; ageSec: number | null; reading: HostReading | null }[];
  services?: ServiceReading[];
  local: LocalDiagnostics;
  issues: {
    code: DiagnosisCode;
    node: string;
    next: string;
    count?: number;
    httpStatus?: number;
    kind?: ServiceReading["kind"];
    state?: LocalServiceState | TlsStatus | DatabaseStatus;
    hoursLeft?: number;
    freeMiB?: number;
    restarts?: number;
    since?: number;
    percent?: number | null;
    threshold?: number;
  }[];
}

export function diagnosisMinutes(raw?: string): number | null {
  if (raw === undefined) return 15;
  return /^[1-9]\d?$/.test(raw) && Number(raw) <= 60 ? Number(raw) : null;
}
