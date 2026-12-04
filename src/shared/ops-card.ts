import type {
  OpsCardDto,
  OpsHealthCardDto,
  OpsHealthStatusDto,
  OpsLogsCardDto,
  OpsMetricsCardDto,
  OpsMetricsSeriesDto,
  OpsTraceCardDto,
  OpsTraceSpanDto,
} from "./contracts";

const MAX_SERVICES = 16;
const MAX_GAUGES = 8;
const MAX_KPIS = 8;
const MAX_SERIES = 5;
const MAX_POINTS = 60;
const MAX_SPANS = 20;
const MAX_CLUSTERS = 12;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function str(val: unknown, maxLen = 120): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function num(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function healthStatus(val: unknown): OpsHealthStatusDto {
  const s = typeof val === "string" ? val.toLowerCase().trim() : "";
  if (s === "ok" || s === "healthy" || s === "active" || s === "up") return "ok";
  if (s === "warn" || s === "warning" || s === "degraded") return "warn";
  if (s === "critical" || s === "error" || s === "failed" || s === "down") return "critical";
  return "unknown";
}

function sanitizeHealthCard(rec: Record<string, unknown>): OpsHealthCardDto | undefined {
  const title = str(rec.title, 100);
  if (!title) return undefined;

  const services: NonNullable<OpsHealthCardDto["services"]> = [];
  if (Array.isArray(rec.services)) {
    for (const item of rec.services.slice(0, MAX_SERVICES)) {
      const s = asRecord(item);
      const name = s ? str(s.name, 80) : undefined;
      if (!s || !name) continue;
      const detail = str(s.detail, 120);
      services.push({
        name,
        status: healthStatus(s.status),
        ...(detail ? { detail } : {}),
      });
    }
  }

  const gauges: NonNullable<OpsHealthCardDto["gauges"]> = [];
  if (Array.isArray(rec.gauges)) {
    for (const item of rec.gauges.slice(0, MAX_GAUGES)) {
      const g = asRecord(item);
      const label = g ? str(g.label, 48) : undefined;
      const percent = g ? num(g.percent) : undefined;
      if (!g || !label || percent === undefined) continue;
      const valueText = str(g.valueText, 48);
      gauges.push({
        label,
        percent: Math.max(0, Math.min(100, Math.round(percent * 10) / 10)),
        ...(valueText ? { valueText } : {}),
        ...(g.status !== undefined ? { status: healthStatus(g.status) } : {}),
      });
    }
  }

  const kpis: NonNullable<OpsHealthCardDto["kpis"]> = [];
  if (Array.isArray(rec.kpis)) {
    for (const item of rec.kpis.slice(0, MAX_KPIS)) {
      const k = asRecord(item);
      const label = k ? str(k.label, 48) : undefined;
      const value = k ? str(k.value, 48) : undefined;
      if (!k || !label || !value) continue;
      kpis.push({
        label,
        value,
        ...(k.status !== undefined ? { status: healthStatus(k.status) } : {}),
      });
    }
  }

  if (services.length === 0 && gauges.length === 0 && kpis.length === 0 && !str(rec.summary, 240)) {
    return undefined;
  }

  const host = str(rec.host, 80);
  const env = str(rec.env, 40);
  const updatedAt = str(rec.updatedAt, 48);
  const summary = str(rec.summary, 240);

  return {
    kind: "ops_health",
    title,
    ...(host ? { host } : {}),
    ...(env ? { env } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(services.length ? { services } : {}),
    ...(gauges.length ? { gauges } : {}),
    ...(kpis.length ? { kpis } : {}),
  };
}

function sanitizeMetricsCard(rec: Record<string, unknown>): OpsMetricsCardDto | undefined {
  const title = str(rec.title, 100);
  if (!title || !Array.isArray(rec.series)) return undefined;

  const series: OpsMetricsSeriesDto[] = [];
  for (const rawSeries of rec.series.slice(0, MAX_SERIES)) {
    const s = asRecord(rawSeries);
    if (!s || !Array.isArray(s.points)) continue;
    const name = str(s.name, 60) ?? `series-${series.length + 1}`;
    const color = str(s.color, 24);
    const points: Array<{ t: string; v: number }> = [];
    for (const rawPt of s.points.slice(0, MAX_POINTS)) {
      const p = asRecord(rawPt);
      if (!p) continue;
      const t = str(p.t ?? p.time ?? p.label, 32);
      const v = num(p.v ?? p.value);
      if (t && v !== undefined) {
        points.push({ t, v });
      }
    }
    if (points.length > 0) {
      series.push({ name, ...(color ? { color } : {}), points });
    }
  }
  if (series.length === 0) return undefined;

  const subtitle = str(rec.subtitle, 120);
  const unit = str(rec.unit, 20);
  const timeRange = str(rec.timeRange, 40);
  const chartType = rec.chartType === "bar" ? "bar" : "line";

  let threshold: OpsMetricsCardDto["threshold"];
  const thRec = asRecord(rec.threshold);
  if (thRec) {
    const val = num(thRec.value);
    if (val !== undefined) {
      const label = str(thRec.label, 48);
      threshold = {
        value: val,
        ...(label ? { label } : {}),
        level: thRec.level === "warn" ? "warn" : "critical",
      };
    }
  }

  return {
    kind: "ops_metrics",
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(unit ? { unit } : {}),
    chartType,
    ...(timeRange ? { timeRange } : {}),
    ...(threshold ? { threshold } : {}),
    series,
  };
}

function sanitizeTraceCard(rec: Record<string, unknown>): OpsTraceCardDto | undefined {
  const title = str(rec.title, 100);
  if (!title || !Array.isArray(rec.spans)) return undefined;

  const spans: OpsTraceSpanDto[] = [];
  let maxEnd = 0;
  for (const rawSpan of rec.spans.slice(0, MAX_SPANS)) {
    const sp = asRecord(rawSpan);
    if (!sp) continue;
    const name = str(sp.name, 96);
    const startMs = num(sp.startMs);
    const durationMs = num(sp.durationMs);
    if (!name || startMs === undefined || durationMs === undefined || startMs < 0 || durationMs < 0) {
      continue;
    }
    const service = str(sp.service, 48);
    const status = sp.status === "error" ? "error" : "ok";
    maxEnd = Math.max(maxEnd, startMs + durationMs);
    spans.push({
      name,
      ...(service ? { service } : {}),
      startMs,
      durationMs,
      status,
    });
  }
  if (spans.length === 0) return undefined;

  const totalDurationMs = Math.max(num(rec.totalDurationMs) ?? 0, maxEnd, 1);
  const traceId = str(rec.traceId, 64);
  const rootService = str(rec.rootService, 64);

  return {
    kind: "ops_trace",
    title,
    ...(traceId ? { traceId } : {}),
    ...(rootService ? { rootService } : {}),
    totalDurationMs,
    spans,
  };
}

function sanitizeLogsCard(rec: Record<string, unknown>): OpsLogsCardDto | undefined {
  const title = str(rec.title, 100);
  if (!title || !Array.isArray(rec.clusters)) return undefined;

  const clusters: OpsLogsCardDto["clusters"] = [];
  for (const rawCluster of rec.clusters.slice(0, MAX_CLUSTERS)) {
    const c = asRecord(rawCluster);
    if (!c) continue;
    const fingerprint = str(c.fingerprint ?? c.message, 180);
    const count = num(c.count);
    if (!fingerprint || count === undefined || count < 0) continue;
    const rawLevel = typeof c.level === "string" ? c.level.toLowerCase() : "error";
    const level: "error" | "warn" | "info" =
      rawLevel === "warn" || rawLevel === "warning"
        ? "warn"
        : rawLevel === "info"
          ? "info"
          : "error";
    const sample = str(c.sample, 320);
    clusters.push({
      level,
      count: Math.round(count),
      fingerprint,
      ...(sample ? { sample } : {}),
    });
  }
  if (clusters.length === 0) return undefined;

  const service = str(rec.service, 64);
  const timeRange = str(rec.timeRange, 40);
  const totalCount = num(rec.totalCount);

  return {
    kind: "ops_logs",
    title,
    ...(service ? { service } : {}),
    ...(timeRange ? { timeRange } : {}),
    ...(totalCount !== undefined ? { totalCount: Math.round(totalCount) } : {}),
    clusters,
  };
}

function parseCandidateRecord(rec: Record<string, unknown>): OpsCardDto | undefined {
  const kind = rec.kind;
  if (kind === "ops_health") return sanitizeHealthCard(rec);
  if (kind === "ops_metrics") return sanitizeMetricsCard(rec);
  if (kind === "ops_trace") return sanitizeTraceCard(rec);
  if (kind === "ops_logs") return sanitizeLogsCard(rec);
  return undefined;
}

function tryParseJsonString(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  if (!body.startsWith("{") || !body.endsWith("}")) return undefined;
  if (body.length > 64_000) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * Extracts and validates an OTel-ready `OpsCardDto` from MCP `structuredContent`,
 * tool `rawOutput`, or JSON text blocks. Returns `undefined` for non-ops payloads.
 */
export function extractOpsCardFromPayload(raw: unknown): OpsCardDto | undefined {
  if (typeof raw === "string") {
    const parsed = tryParseJsonString(raw);
    return parsed ? extractOpsCardFromPayload(parsed) : undefined;
  }
  const rec = asRecord(raw);
  if (!rec) return undefined;

  const direct = parseCandidateRecord(rec);
  if (direct) return direct;

  if (rec.opsCard !== undefined) {
    const nested = extractOpsCardFromPayload(rec.opsCard);
    if (nested) return nested;
  }
  if (rec.structuredContent !== undefined) {
    const nested = extractOpsCardFromPayload(rec.structuredContent);
    if (nested) return nested;
  }
  if (typeof rec.text === "string") {
    const nested = extractOpsCardFromPayload(rec.text);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Concise plain-text summary for Telegram / non-WebApp channels.
 */
export function summarizeOpsCardText(card: OpsCardDto): string {
  switch (card.kind) {
    case "ops_health": {
      const parts = [card.host ? `${card.title} (${card.host})` : card.title];
      if (card.services?.length) {
        parts.push(
          card.services
            .slice(0, 6)
            .map((s) => `${s.name}:${s.status}`)
            .join(", "),
        );
      }
      if (card.gauges?.length) {
        parts.push(
          card.gauges
            .slice(0, 4)
            .map((g) => `${g.label} ${g.valueText ?? `${g.percent}%`}`)
            .join(" | "),
        );
      }
      return parts.join("\n");
    }
    case "ops_metrics": {
      const unit = card.unit ? ` ${card.unit}` : "";
      const seriesSummary = card.series
        .slice(0, 3)
        .map((s) => {
          const vals = s.points.map((p) => p.v);
          const latest = vals[vals.length - 1];
          const max = Math.max(...vals);
          return `${s.name}: 最新 ${latest}${unit} / 峰值 ${max}${unit}`;
        })
        .join("；");
      return `${card.title}${card.timeRange ? ` (${card.timeRange})` : ""}\n${seriesSummary}`;
    }
    case "ops_trace": {
      const errCount = card.spans.filter((s) => s.status === "error").length;
      const slowest = [...card.spans].sort((a, b) => b.durationMs - a.durationMs)[0];
      return `${card.title} · 总耗时 ${Math.round(card.totalDurationMs)}ms · ${card.spans.length} spans${errCount ? ` · ${errCount} 异常` : ""}${slowest ? `\n最慢：${slowest.name} (${Math.round(slowest.durationMs)}ms)` : ""}`;
    }
    case "ops_logs": {
      const top = card.clusters
        .slice(0, 3)
        .map((c) => `[${c.level.toUpperCase()} ×${c.count}] ${c.fingerprint}`)
        .join("\n");
      return `${card.title}${card.totalCount !== undefined ? ` (共 ${card.totalCount} 条)` : ""}\n${top}`;
    }
  }
}
