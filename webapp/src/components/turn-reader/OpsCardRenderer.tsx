import { memo, useMemo, useState } from "react";
import {
  ActivityIcon,
  AlertOctagonIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  FileWarningIcon,
  GitCommitHorizontalIcon,
  ServerIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type {
  OpsCardDto,
  OpsHealthCardDto,
  OpsHealthStatusDto,
  OpsLogsCardDto,
  OpsMetricsCardDto,
  OpsTraceCardDto,
} from "@shared/contracts";

const SERIES_PALETTE = [
  "#3b82f6", // blue-500
  "#10b981", // emerald-500
  "#f59e0b", // amber-500
  "#ec4899", // pink-500
  "#8b5cf6", // violet-500
];

function statusDotClass(status: OpsHealthStatusDto): string {
  if (status === "ok") return "bg-emerald-500";
  if (status === "warn") return "bg-amber-500";
  if (status === "critical") return "bg-rose-500";
  return "bg-muted-foreground/50";
}

function gaugeBarClass(percent: number, status?: OpsHealthStatusDto): string {
  if (status === "critical" || percent >= 90) return "bg-rose-500";
  if (status === "warn" || percent >= 75) return "bg-amber-500";
  return "bg-emerald-500";
}

function formatMetricNumber(value: number): string {
  if (Math.abs(value) >= 1000) return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(Math.abs(value) < 10 ? 2 : 1);
}

const OpsHealthView = memo(function OpsHealthView({ card }: { card: OpsHealthCardDto }) {
  return (
    <div
      data-slot="ops-card-health"
      className="space-y-2.5 rounded-lg border border-border/80 bg-card/85 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <ServerIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">{card.title}</span>
          {card.host && (
            <Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
              {card.host}
            </Badge>
          )}
          {card.env && (
            <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
              {card.env}
            </Badge>
          )}
        </div>
        {card.updatedAt && (
          <span className="text-[10px] text-muted-foreground tabular-nums">{card.updatedAt}</span>
        )}
      </div>

      {card.summary && <p className="text-[11px] leading-snug text-muted-foreground">{card.summary}</p>}

      {card.kpis && card.kpis.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {card.kpis.map((kpi, idx) => (
            <div
              key={`${idx}:${kpi.label}`}
              className="rounded-md border border-border/60 bg-background/70 px-2 py-1.5"
            >
              <div className="truncate text-[10px] text-muted-foreground">{kpi.label}</div>
              <div
                className={cn(
                  "truncate font-mono text-xs font-semibold tabular-nums",
                  kpi.status === "critical" && "text-rose-500",
                  kpi.status === "warn" && "text-amber-500",
                  kpi.status === "ok" && "text-emerald-600 dark:text-emerald-400",
                )}
              >
                {kpi.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {card.gauges && card.gauges.length > 0 && (
        <div className="space-y-1.5">
          {card.gauges.map((g, idx) => (
            <div key={`${idx}:${g.label}`} className="space-y-0.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-muted-foreground">{g.label}</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {g.valueText ?? `${g.percent}%`}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn("h-full rounded-full transition-[width]", gaugeBarClass(g.percent, g.status))}
                  style={{ width: `${Math.max(2, Math.min(100, g.percent))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {card.services && card.services.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {card.services.map((svc, idx) => (
            <div
              key={`${idx}:${svc.name}`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-background/75 px-2 py-1 text-[11px]"
            >
              <span className={cn("size-2 shrink-0 rounded-full", statusDotClass(svc.status))} />
              <span className="font-mono font-medium text-foreground">{svc.name}</span>
              {svc.detail && (
                <span className="truncate text-[10px] text-muted-foreground">· {svc.detail}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const OpsMetricsView = memo(function OpsMetricsView({ card }: { card: OpsMetricsCardDto }) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const unitSuffix = card.unit ? ` ${card.unit}` : "";

  const chart = useMemo(() => {
    const width = 340;
    const height = 112;
    const padL = 34;
    const padR = 10;
    const padT = 10;
    const padB = 20;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const allVals: number[] = [];
    let maxPoints = 0;
    for (const s of card.series) {
      maxPoints = Math.max(maxPoints, s.points.length);
      for (const p of s.points) allVals.push(p.v);
    }
    if (card.threshold) allVals.push(card.threshold.value);

    const rawMin = allVals.length ? Math.min(...allVals) : 0;
    const rawMax = allVals.length ? Math.max(...allVals) : 1;
    const minVal = card.chartType === "bar" ? Math.min(0, rawMin) : rawMin;
    const span = Math.max(rawMax - minVal, 1e-6);
    const yMin = minVal;
    const yMax = rawMax + span * 0.08;
    const ySpan = Math.max(yMax - yMin, 1e-6);

    const toX = (i: number, len: number) =>
      len <= 1 ? padL + plotW / 2 : padL + (i / (len - 1)) * plotW;
    const toY = (v: number) => padT + plotH - ((v - yMin) / ySpan) * plotH;

    const primary = card.series[0];
    const primaryPoints = primary?.points ?? [];
    const primaryVals = primaryPoints.map((p) => p.v);
    const latest = primaryVals[primaryVals.length - 1] ?? 0;
    const peak = primaryVals.length ? Math.max(...primaryVals) : 0;
    const avg = primaryVals.length
      ? primaryVals.reduce((acc, cur) => acc + cur, 0) / primaryVals.length
      : 0;

    return {
      width,
      height,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      yMin,
      yMax,
      maxPoints,
      toX,
      toY,
      primaryPoints,
      stats: { latest, avg, peak },
    };
  }, [card]);

  const activeIndex =
    selectedIdx !== null && selectedIdx < chart.primaryPoints.length
      ? selectedIdx
      : chart.primaryPoints.length - 1;
  const activePoint = chart.primaryPoints[activeIndex];

  return (
    <div
      data-slot="ops-card-metrics"
      className="space-y-2 rounded-lg border border-border/80 bg-card/85 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <ActivityIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">{card.title}</span>
          {card.timeRange && (
            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
              {card.timeRange}
            </Badge>
          )}
        </div>
        {activePoint && (
          <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
            {activePoint.t}: <b className="text-foreground">{formatMetricNumber(activePoint.v)}{unitSuffix}</b>
          </span>
        )}
      </div>

      {card.subtitle && <p className="text-[11px] text-muted-foreground">{card.subtitle}</p>}

      {/* Pure responsive SVG chart */}
      <div className="w-full overflow-hidden rounded-md border border-border/60 bg-background/70 px-1 py-1">
        <svg
          viewBox={`0 0 ${chart.width} ${chart.height}`}
          className="h-28 w-full select-none"
          role="img"
          aria-label={card.title}
        >
          {/* Subtle horizontal grid lines */}
          {[0, 0.5, 1].map((ratio) => {
            const y = chart.padT + chart.plotH * ratio;
            const val = chart.yMax - (chart.yMax - chart.yMin) * ratio;
            return (
              <g key={ratio}>
                <line
                  x1={chart.padL}
                  y1={y}
                  x2={chart.width - chart.padR}
                  y2={y}
                  stroke="currentColor"
                  strokeOpacity={0.12}
                  strokeDasharray={ratio === 1 ? undefined : "2 3"}
                />
                <text
                  x={chart.padL - 4}
                  y={y + 3}
                  textAnchor="end"
                  fontSize="8"
                  fill="currentColor"
                  fillOpacity={0.55}
                >
                  {formatMetricNumber(val)}
                </text>
              </g>
            );
          })}

          {/* Optional threshold line */}
          {card.threshold && (
            <g>
              <line
                x1={chart.padL}
                y1={chart.toY(card.threshold.value)}
                x2={chart.width - chart.padR}
                y2={chart.toY(card.threshold.value)}
                stroke={card.threshold.level === "warn" ? "#f59e0b" : "#f43f5e"}
                strokeWidth="1.2"
                strokeDasharray="4 3"
              />
              {card.threshold.label && (
                <text
                  x={chart.width - chart.padR - 2}
                  y={Math.max(chart.padT + 8, chart.toY(card.threshold.value) - 3)}
                  textAnchor="end"
                  fontSize="8"
                  fill={card.threshold.level === "warn" ? "#f59e0b" : "#f43f5e"}
                >
                  {card.threshold.label}
                </text>
              )}
            </g>
          )}

          {/* Series bars or polylines */}
          {card.chartType === "bar" && chart.primaryPoints.length > 0
            ? chart.primaryPoints.map((pt, i) => {
                const count = chart.primaryPoints.length;
                const slotW = chart.plotW / Math.max(count, 1);
                const barW = Math.max(3, Math.min(18, slotW * 0.65));
                const x = chart.padL + i * slotW + (slotW - barW) / 2;
                const y = chart.toY(pt.v);
                const h = Math.max(1, chart.padT + chart.plotH - y);
                const color = card.series[0]?.color || SERIES_PALETTE[0];
                const isOver = card.threshold && pt.v >= card.threshold.value;
                return (
                  <rect
                    key={`${i}:${pt.t}`}
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx="1.5"
                    fill={isOver ? "#f43f5e" : color}
                    fillOpacity={activeIndex === i ? 0.95 : 0.65}
                    className="cursor-pointer"
                    onClick={() => setSelectedIdx(i)}
                  />
                );
              })
            : card.series.map((s, sIdx) => {
                const color = s.color || SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                const pts = s.points.map((p, i) => [chart.toX(i, s.points.length), chart.toY(p.v)]);
                const linePath = pts
                  .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
                  .join(" ");
                const baseY = chart.padT + chart.plotH;
                const areaPath =
                  sIdx === 0 && pts.length > 1
                    ? `${linePath} L${pts[pts.length - 1][0].toFixed(1)},${baseY} L${pts[0][0].toFixed(1)},${baseY} Z`
                    : "";
                return (
                  <g key={`${sIdx}:${s.name}`}>
                    {areaPath && <path d={areaPath} fill={color} fillOpacity={0.12} />}
                    <path
                      d={linePath}
                      fill="none"
                      stroke={color}
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {sIdx === 0 &&
                      pts.map(([x, y], i) => (
                        <circle
                          key={i}
                          cx={x}
                          cy={y}
                          r={activeIndex === i ? 3.2 : 2}
                          fill={color}
                          fillOpacity={activeIndex === i ? 1 : 0.35}
                          className="cursor-pointer"
                          onClick={() => setSelectedIdx(i)}
                        />
                      ))}
                  </g>
                );
              })}

          {/* First & last X axis timestamps */}
          {chart.primaryPoints.length > 0 && (
            <>
              <text
                x={chart.padL}
                y={chart.height - 4}
                textAnchor="start"
                fontSize="8"
                fill="currentColor"
                fillOpacity={0.55}
              >
                {chart.primaryPoints[0].t}
              </text>
              {chart.primaryPoints.length > 1 && (
                <text
                  x={chart.width - chart.padR}
                  y={chart.height - 4}
                  textAnchor="end"
                  fontSize="8"
                  fill="currentColor"
                  fillOpacity={0.55}
                >
                  {chart.primaryPoints[chart.primaryPoints.length - 1].t}
                </text>
              )}
            </>
          )}
        </svg>
      </div>

      {/* Compact legend + latest/avg/peak summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          {card.series.map((s, idx) => (
            <span key={`${idx}:${s.name}`} className="inline-flex items-center gap-1 text-muted-foreground">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: s.color || SERIES_PALETTE[idx % SERIES_PALETTE.length] }}
              />
              {s.name}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2 font-mono text-[10px] text-muted-foreground tabular-nums">
          <span>
            最新 <b className="text-foreground">{formatMetricNumber(chart.stats.latest)}{unitSuffix}</b>
          </span>
          <span>
            均值 <b className="text-foreground">{formatMetricNumber(chart.stats.avg)}{unitSuffix}</b>
          </span>
          <span>
            峰值 <b className="text-foreground">{formatMetricNumber(chart.stats.peak)}{unitSuffix}</b>
          </span>
        </div>
      </div>
    </div>
  );
});

const OpsTraceView = memo(function OpsTraceView({ card }: { card: OpsTraceCardDto }) {
  const total = Math.max(card.totalDurationMs, 1);
  const errorCount = card.spans.filter((s) => s.status === "error").length;

  return (
    <div
      data-slot="ops-card-trace"
      className="space-y-2 rounded-lg border border-border/80 bg-card/85 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <GitCommitHorizontalIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">{card.title}</span>
          {card.rootService && (
            <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px]">
              {card.rootService}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
          <Badge variant="outline" className="h-4.5 px-1.5">
            {Math.round(total)}ms
          </Badge>
          {errorCount > 0 && (
            <Badge variant="destructive" className="h-4.5 px-1.5">
              {errorCount} 异常
            </Badge>
          )}
        </div>
      </div>

      {card.traceId && (
        <div className="truncate font-mono text-[10px] text-muted-foreground">
          trace_id: {card.traceId}
        </div>
      )}

      <div className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
        {card.spans.map((sp, idx) => {
          const leftPct = Math.min(96, Math.max(0, (sp.startMs / total) * 100));
          const widthPct = Math.min(100 - leftPct, Math.max(2, (sp.durationMs / total) * 100));
          const isError = sp.status === "error";
          const isSlow = sp.durationMs / total >= 0.45;
          return (
            <div key={`${idx}:${sp.name}`} className="space-y-0.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex min-w-0 items-center gap-1">
                  {isError ? (
                    <AlertOctagonIcon className="size-3 shrink-0 text-rose-500" />
                  ) : (
                    <CheckCircle2Icon className="size-3 shrink-0 text-emerald-500/80" />
                  )}
                  {sp.service && (
                    <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                      {sp.service}
                    </span>
                  )}
                  <span className="truncate text-foreground/90">{sp.name}</span>
                </span>
                <span
                  className={cn(
                    "shrink-0 font-mono text-[10px] tabular-nums",
                    isError
                      ? "text-rose-500 font-semibold"
                      : isSlow
                        ? "text-amber-600 dark:text-amber-400 font-medium"
                        : "text-muted-foreground",
                  )}
                >
                  {Math.round(sp.durationMs)}ms
                </span>
              </div>
              <div className="relative h-2 w-full overflow-hidden rounded bg-muted/70">
                <div
                  className={cn(
                    "absolute top-0 bottom-0 rounded",
                    isError ? "bg-rose-500" : isSlow ? "bg-amber-500" : "bg-primary/80",
                  )}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});

const OpsLogsView = memo(function OpsLogsView({ card }: { card: OpsLogsCardDto }) {
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);

  return (
    <div
      data-slot="ops-card-logs"
      className="space-y-2 rounded-lg border border-border/80 bg-card/85 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <FileWarningIcon className="size-3.5 shrink-0 text-rose-500" />
          <span className="truncate">{card.title}</span>
          {card.service && (
            <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px]">
              {card.service}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
          {card.timeRange && <span>{card.timeRange}</span>}
          {card.totalCount !== undefined && (
            <Badge variant="outline" className="h-4.5 px-1.5 font-mono">
              共 {card.totalCount} 条
            </Badge>
          )}
        </div>
      </div>

      <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
        {card.clusters.map((cluster, idx) => {
          const isExpanded = expandedIdx === idx;
          const isError = cluster.level === "error";
          const isWarn = cluster.level === "warn";
          return (
            <div
              key={`${idx}:${cluster.fingerprint.slice(0, 24)}`}
              className="rounded-md border border-border/70 bg-background/75 p-2"
            >
              <button
                type="button"
                className="flex w-full items-start justify-between gap-2 text-left touch-manipulation"
                onClick={() =>
                  cluster.sample ? setExpandedIdx(isExpanded ? null : idx) : undefined
                }
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  {isError ? (
                    <AlertOctagonIcon className="mt-0.5 size-3.5 shrink-0 text-rose-500" />
                  ) : isWarn ? (
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
                  ) : (
                    <ActivityIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  )}
                  <span className="min-w-0 break-words font-mono text-[11px] leading-snug text-foreground/90">
                    {cluster.fingerprint}
                  </span>
                </div>
                <Badge
                  variant={isError ? "destructive" : "secondary"}
                  className="h-5 shrink-0 px-1.5 font-mono text-[10px] tabular-nums"
                >
                  ×{cluster.count}
                </Badge>
              </button>
              {isExpanded && cluster.sample && (
                <pre className="mt-1.5 max-h-28 overflow-auto rounded bg-muted/60 p-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
                  {cluster.sample}
                </pre>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

export default function OpsCardRenderer({ card }: { card: OpsCardDto }) {
  switch (card.kind) {
    case "ops_health":
      return <OpsHealthView card={card} />;
    case "ops_metrics":
      return <OpsMetricsView card={card} />;
    case "ops_trace":
      return <OpsTraceView card={card} />;
    case "ops_logs":
      return <OpsLogsView card={card} />;
  }
}
