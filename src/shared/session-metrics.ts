/** Aggregate measurements only. Never attach session identifiers, tool names or content. */
export interface TurnMeasurement {
  finishedAt: number;
  outcome: "done" | "stopped" | "interrupted" | "error" | "unconfirmed";
  durationMs: number;
  firstTextMs: number | null;
  tools: number;
  peak: number;
  failedTools: number;
  timedTools: number;
  toolMs: number;
}

export interface SessionMetricsDto {
  worker: "embedded" | "connected" | "connecting" | "disconnected";
  draining: boolean;
  running: boolean;
  queued: number;
  activeTools: number | null;
  recent: readonly TurnMeasurement[];
  traces?: import("./telemetry").TurnTrace[];
}
