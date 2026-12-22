import { DataPointType, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import type { GatewayMetrics, SpanResult } from "../shared/telemetry";

// Pull cumulative metrics only on an authorized dashboard read. No timer or network exporter.
class DashboardReader extends MetricReader {
  protected async onShutdown() {}
  protected async onForceFlush() {}
  async snapshot(): Promise<GatewayMetrics> {
    const { resourceMetrics } = await this.collect();
    let executions = 0,
      errors = 0,
      total = 0;
    for (const scope of resourceMetrics.scopeMetrics)
      for (const metric of scope.metrics) {
        if (metric.descriptor.name === "tele_bot.turns" && metric.dataPointType === DataPointType.SUM) {
          for (const point of metric.dataPoints) {
            executions += point.value;
            if (point.attributes.outcome === "error") errors += point.value;
          }
        }
        if (
          metric.descriptor.name === "tele_bot.turn.duration" &&
          metric.dataPointType === DataPointType.HISTOGRAM
        ) {
          for (const point of metric.dataPoints) total += point.value.sum ?? 0;
        }
      }
    return { executions, errors, meanMs: executions ? Math.round(total / executions) : null };
  }
}

export class GatewayMeter {
  readonly reader = new DashboardReader();
  private readonly provider = new MeterProvider({ readers: [this.reader] });
  private readonly meter = this.provider.getMeter("tele_bot.gateway");
  private readonly counter = this.meter.createCounter("tele_bot.turns");
  private readonly duration = this.meter.createHistogram("tele_bot.turn.duration", { unit: "ms" });
  record(outcome: SpanResult, ms: number) {
    if (outcome === "incomplete") return;
    this.counter.add(1, { outcome });
    this.duration.record(ms);
  }
  shutdown() {
    return this.provider.shutdown();
  }
}
