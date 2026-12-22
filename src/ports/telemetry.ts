import type { NormalizedAgentEvent } from "../domain/models";
import type { SpanResult, TurnTrace } from "../shared/telemetry";

export type EndStage = (status: SpanResult) => void;
export interface TurnTracePort {
  readonly traceparent: string;
  stage(name: "session.open" | "turn.prepare" | "worker.dispatch" | "channel.deliver"): EndStage;
  startAgent(): void;
  observe(event: NormalizedAgentEvent): void;
  endAgent(status: SpanResult): void;
  finish(status: SpanResult): void;
}
export interface TelemetryPort {
  begin(sessionId: string, startedAt: number, queuedAt?: number): TurnTracePort | undefined;
  read(sessionId: string): TurnTrace[];
}
type McpStage = "pi.codemode" | "mcp.call";
export type StartMcpSpan = (name: McpStage) => EndStage | undefined;
export type TraceMcp = (sessionId: string, name: McpStage) => EndStage | undefined;
