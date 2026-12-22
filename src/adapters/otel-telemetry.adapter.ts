import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import {
  ExportResultCode,
  W3CTraceContextPropagator,
  hrTimeToMilliseconds,
  type ExportResult,
} from "@opentelemetry/core";
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { z } from "zod";
import type { Database } from "bun:sqlite";
import type { NormalizedAgentEvent } from "../domain/models";
import type { EndStage, TelemetryPort, TraceMcp, TurnTracePort } from "../ports/telemetry";
import { isRunningTool, isSettledTool, isToolExecution } from "../shared/tool-activity";
import { spanNames, type SpanName, type SpanResult, type TurnSpan } from "../shared/telemetry";
import { TraceStore } from "../storage/turn-traces";
import { GatewayMeter } from "./otel-metrics";

const propagation = new W3CTraceContextPropagator();
const maxCalls = 32;
const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cumulative = z.object({
  accounting: z.literal("turn_cumulative"),
  uncachedInputTokens: tokens,
  cachedReadTokens: tokens,
  cachedWriteTokens: tokens,
  outputTokens: tokens,
  reasoningTokens: tokens,
  reasoningIncludedInOutput: z.boolean(),
  costUsd: z.number().finite().nonnegative().optional(),
});
interface Batch {
  spend?: z.infer<typeof cumulative>;
  sessionId: string;
  rootId: string;
  spans: TurnSpan[];
  truncated: boolean;
}

// The session key stays in this process. Never export arbitrary attributes, events or resource metadata.
class LocalExporter implements SpanExporter {
  readonly pending = new Map<string, Batch>();
  constructor(
    readonly store: TraceStore,
    readonly meter?: GatewayMeter,
  ) {}
  export(spans: ReadableSpan[], done: (result: ExportResult) => void) {
    try {
      for (const span of spans) {
        const { traceId, spanId } = span.spanContext();
        const batch = this.pending.get(traceId);
        const name = spanNames.find((n) => n === span.name);
        if (!batch || !name) continue;
        const outcome = span.attributes["tele_bot.outcome"];
        const status =
          outcome === "ok" || outcome === "error" || outcome === "stopped" ? outcome : "incomplete";
        const durationMs = Math.max(0, Math.round(hrTimeToMilliseconds(span.duration)));
        batch.spans.push({
          name,
          spanId,
          parentSpanId: span.parentSpanContext?.spanId ?? null,
          startedAt: Math.round(hrTimeToMilliseconds(span.startTime)),
          durationMs,
          status,
        });
        if (spanId !== batch.rootId) continue;
        this.pending.delete(traceId);
        const role = name === "worker.run" ? "worker" : "gateway";
        if (role === "gateway") this.meter?.record(status, durationMs);
        this.store.save(
          batch.sessionId,
          traceId,
          role,
          { spans: batch.spans, truncated: batch.truncated },
          batch.spend,
        );
      }
      done({ code: ExportResultCode.SUCCESS });
    } catch {
      done({ code: ExportResultCode.FAILED, error: new Error("Could not store local telemetry") });
    }
  }
  async shutdown() {
    this.pending.clear();
  }
}

function end(span: Span, status: SpanResult, at = Date.now()) {
  span.setAttribute("tele_bot.outcome", status);
  span.setStatus({
    code:
      status === "error" ? SpanStatusCode.ERROR : status === "ok" ? SpanStatusCode.OK : SpanStatusCode.UNSET,
  });
  span.end(at);
}

class Execution implements TurnTracePort {
  readonly traceparent: string;
  private readonly context: Context;
  private readonly active = new Set<EndStage>();
  private readonly tools = new Map<string, EndStage>();
  private agent?: Span;
  private firstText?: EndStage;
  private calls = 0;
  private finished = false;
  constructor(
    private readonly tracer: Tracer,
    private readonly root: Span,
    private readonly batch: Batch,
    private readonly release: () => void,
  ) {
    this.context = trace.setSpan(ROOT_CONTEXT, root);
    const carrier: Record<string, string> = {};
    propagation.inject(this.context, carrier, {
      set: (c, k, v) => {
        c[k] = v;
      },
    });
    this.traceparent = carrier.traceparent;
  }
  stage(name: "session.open" | "turn.prepare" | "worker.dispatch" | "channel.deliver") {
    return this.child(name, this.context);
  }
  private child(name: SpanName, parent: Context) {
    const span = this.tracer.startSpan(
      name,
      {
        startTime: Date.now(),
        kind: name === "mcp.call" || name === "worker.dispatch" ? SpanKind.CLIENT : SpanKind.INTERNAL,
      },
      parent,
    );
    const close: EndStage = (status) => {
      if (this.active.delete(close)) end(span, status);
    };
    this.active.add(close);
    return close;
  }
  startAgent() {
    if (this.agent || this.finished) return;
    this.agent = this.tracer.startSpan("acp.run", { startTime: Date.now() }, this.context);
    this.firstText = this.child("acp.first_text", trace.setSpan(this.context, this.agent));
  }
  call(name: "acp.tool" | "mcp.call" | "pi.codemode") {
    if (!this.agent) return;
    if (this.calls >= maxCalls) {
      this.batch.truncated = true;
      return;
    }
    this.calls++;
    return this.child(name, trace.setSpan(this.context, this.agent));
  }
  observe(ev: NormalizedAgentEvent) {
    if (!this.agent) return;
    if (ev.type === "usage_updated" && ev.usage.turnSpend) {
      // The runtime can repeat the running total many times within the same turn.
      const spend = cumulative.safeParse(ev.usage.turnSpend);
      if (spend.success) this.batch.spend = spend.data;
      return;
    }
    if ((ev.type === "message_delta" || ev.type === "message_item") && ev.text) {
      this.firstText?.("ok");
      this.firstText = undefined;
    }
    if (ev.type !== "tool_call" && ev.type !== "tool_call_update") return;
    if (!isToolExecution(ev) || !ev.status) return;
    const id = ev.toolCallId;
    if (isRunningTool(ev.status) && !this.tools.has(id)) {
      const close = this.call("acp.tool");
      if (close) this.tools.set(id, close);
    } else if (isSettledTool(ev.status)) {
      this.tools.get(id)?.(ev.status === "completed" ? "ok" : ev.status === "failed" ? "error" : "stopped");
      this.tools.delete(id);
    }
  }
  endAgent(status: SpanResult) {
    if (!this.agent) return;
    for (const close of this.active) close("incomplete");
    this.tools.clear();
    end(this.agent, status);
    this.agent = undefined;
  }
  finish(status: SpanResult) {
    if (this.finished) return;
    this.finished = true;
    this.endAgent(status);
    for (const close of this.active) close("incomplete");
    this.release();
    end(this.root, status);
  }
}

export class LocalTelemetry implements TelemetryPort {
  private readonly exporter: LocalExporter;
  private readonly provider: BasicTracerProvider;
  private readonly tracer: Tracer;
  private readonly active = new Map<string, Execution>();
  constructor(
    db: Database,
    private readonly meter?: GatewayMeter,
    collectUsage = false,
  ) {
    this.exporter = new LocalExporter(new TraceStore(db, collectUsage), meter);
    this.provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(this.exporter)] });
    this.tracer = this.provider.getTracer("tele_bot");
  }
  begin(sessionId: string, startedAt: number, queuedAt?: number) {
    return this.start(sessionId, startedAt, ROOT_CONTEXT, false, queuedAt);
  }
  worker(sessionId: string, traceparent?: string) {
    if (!traceparent || typeof traceparent !== "string" || traceparent.length !== 55) return;
    const ctx = propagation.extract(
      ROOT_CONTEXT,
      { traceparent },
      { keys: Object.keys, get: (v, key) => (key === "traceparent" ? v.traceparent : undefined) },
    );
    if (!trace.getSpanContext(ctx)) return;
    return this.start(sessionId, Date.now(), ctx, true);
  }
  private start(sessionId: string, at: number, parent: Context, worker: boolean, queuedAt?: number) {
    const incoming = trace.getSpanContext(parent);
    if (this.active.has(sessionId) || (incoming && this.exporter.pending.has(incoming.traceId))) return;
    const startTime = queuedAt !== undefined && queuedAt < at ? queuedAt : at;
    const root = this.tracer.startSpan(
      worker ? "worker.run" : "gateway.turn",
      { startTime, kind: worker ? SpanKind.SERVER : SpanKind.INTERNAL },
      parent,
    );
    const { traceId, spanId } = root.spanContext();
    if (!root.isRecording()) return;
    const batch: Batch = { sessionId, rootId: spanId, spans: [], truncated: false };
    this.exporter.pending.set(traceId, batch);
    const run = new Execution(this.tracer, root, batch, () => this.active.delete(sessionId));
    this.active.set(sessionId, run);
    if (queuedAt !== undefined)
      end(this.tracer.startSpan("queue.wait", { startTime }, trace.setSpan(parent, root)), "ok", at);
    return run;
  }
  readonly traceMcp: TraceMcp = (sessionId, name) => this.active.get(sessionId)?.call(name);
  read(sessionId: string) {
    try {
      return this.exporter.store.read(sessionId);
    } catch {
      return [];
    }
  }
  async shutdown() {
    for (const run of this.active.values()) run.finish("incomplete");
    await this.provider.shutdown();
    await this.meter?.shutdown();
  }
}
