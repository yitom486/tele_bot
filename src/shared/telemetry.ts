export const spanNames = [
  "gateway.turn",
  "queue.wait",
  "session.open",
  "turn.prepare",
  "worker.dispatch",
  "worker.run",
  "acp.run",
  "acp.first_text",
  "acp.tool",
  "pi.codemode",
  "mcp.call",
  "channel.deliver",
] as const;
export type SpanName = (typeof spanNames)[number];
export type SpanResult = "ok" | "error" | "stopped" | "incomplete";
export interface TurnSpan {
  spanId: string;
  parentSpanId: string | null;
  name: SpanName;
  startedAt: number;
  durationMs: number;
  status: SpanResult;
}
export interface TurnTrace {
  traceId: string;
  spans: TurnSpan[];
  truncated: boolean;
}
export interface GatewayMetrics {
  executions: number;
  errors: number;
  meanMs: number | null;
}
