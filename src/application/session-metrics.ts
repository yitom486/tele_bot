import type { SessionMetricsUseCases, TurnUseCases } from "../ports/inbound";
import type { AppEvent, SessionRepositoryPort } from "../ports/outbound";
import type { SessionMetricsDto, TurnMeasurement } from "../shared/session-metrics";
import { isToolExecution, summarizeTools } from "../shared/tool-activity";

interface ActiveSample extends Omit<TurnMeasurement, "outcome" | "durationMs" | "finishedAt"> {
  startedAt: number;
  turnId?: string;
  activeTools: number;
}

export class SessionMetrics implements SessionMetricsUseCases {
  private readonly active = new Map<string, ActiveSample>();

  constructor(
    private readonly turns: Pick<TurnUseCases, "isSessionTurnRunning" | "isDraining">,
    private readonly repo: Pick<
      SessionRepositoryPort,
      "countQueuedPrompts" | "saveMeasurement" | "listMeasurements"
    >,
    private readonly worker: () => SessionMetricsDto["worker"],
    private readonly now = () => Date.now(),
    private readonly telemetry?: import("../ports/telemetry").TelemetryPort,
  ) {}

  observe(event: AppEvent): void {
    if (event.type === "turn.delta") {
      const { sessionId, turnId, startedAt, answerLength, tools, answerDelta, thoughtDelta } = event.payload;
      // Only an original gateway submission starts a clock. Worker replay has no reliable first-text time.
      if (event.initial && startedAt !== undefined) {
        this.active.set(sessionId, {
          startedAt,
          firstTextMs: null,
          activeTools: 0,
          peak: 0,
          tools: 0,
          failedTools: 0,
          timedTools: 0,
          toolMs: 0,
        });
        return;
      }
      const sample = this.active.get(sessionId);
      if (!sample || startedAt !== sample.startedAt || (sample.turnId && sample.turnId !== turnId)) return;
      sample.turnId = turnId;
      if (answerLength > 0 && sample.firstTextMs === null) {
        sample.firstTextMs = Math.max(0, this.now() - sample.startedAt);
      }
      // Text deltas repeat the previous tool list. Only inspect full tool updates.
      if (!tools || answerDelta !== undefined || thoughtDelta !== undefined) return;
      const stats = summarizeTools(tools);
      sample.activeTools = stats.running;
      sample.peak = Math.max(sample.peak, stats.peak);
      sample.tools = stats.total;
      sample.failedTools = stats.failed;
      sample.toolMs = sample.timedTools = 0;
      for (const tool of tools) {
        if (!isToolExecution(tool) || tool.durationMs === undefined) continue;
        sample.timedTools++;
        sample.toolMs += tool.durationMs;
      }
      return;
    }
    if (event.type !== "turn.finished") return;
    const { sessionId, turnId, turn } = event;
    const sample = this.active.get(sessionId);
    if (!sample || (turnId && sample.turnId && turnId !== sample.turnId)) return;
    this.active.delete(sessionId);
    const phase = turn?.phase;
    const finishedAt = this.now();
    const result: TurnMeasurement = {
      finishedAt,
      outcome:
        phase === "done" || phase === "stopped" || phase === "error" || phase === "interrupted"
          ? phase
          : "unconfirmed",
      durationMs: Math.max(0, finishedAt - sample.startedAt),
      firstTextMs: sample.firstTextMs,
      tools: sample.tools,
      peak: sample.peak,
      failedTools: sample.failedTools,
      toolMs: sample.toolMs,
      timedTools: sample.timedTools,
    };
    this.repo.saveMeasurement(sessionId, result);
  }

  read(sessionId: string): SessionMetricsDto {
    const running = this.turns.isSessionTurnRunning(sessionId);
    return {
      worker: this.worker(),
      draining: this.turns.isDraining(),
      running,
      queued: this.repo.countQueuedPrompts(sessionId),
      activeTools: running ? (this.active.get(sessionId)?.activeTools ?? null) : 0,
      recent: this.repo.listMeasurements(sessionId),
      traces: this.telemetry?.read(sessionId),
    };
  }
}
