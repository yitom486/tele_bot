import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { SAMPLE_MS, type OperationsNode, type OperationsReport } from "@shared/operations";
import { LineChart, LineChartPlot, LineChartTooltip, LineChartLegend } from "@/components/charts/line-chart";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";

const reasons = {
  cpu: "CPU 占用过高",
  memory: "内存占用过高",
  worker: "Worker 未连接",
  unreachable: "采样失败",
  invalid: "采样格式异常",
  denied: "读取被拒绝",
};
const workers = {
  connected: "Worker 在线",
  embedded: "进程内运行",
  connecting: "Worker 连接中",
  disconnected: "Worker 离线",
};
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const percent = (value?: number | null) => (value == null ? "—" : value.toFixed(1) + "%");

function NodeDetails({
  node,
  thresholds,
}: {
  node: OperationsNode;
  thresholds: OperationsReport["thresholds"];
}) {
  const { samples, alerts } = node;
  // Break both curves across a gateway restart or a missed collection.
  const points = samples.flatMap((sample, i) => {
    const prev = samples[i - 1];
    return prev && sample.at - prev.at >= SAMPLE_MS * 2
      ? [{ at: prev.at + SAMPLE_MS, value: null }, sample]
      : [sample];
  });
  const latest = samples.at(-1);
  const reading = latest?.value;
  const open = alerts.filter((a) => a.recoveredAt === null);
  const resolved = alerts
    .filter((a) => a.recoveredAt !== null)
    .sort((a, b) => b.recoveredAt! - a.recoveredAt!);
  return (
    <>
      <Card className="gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="min-w-0 text-sm font-semibold wrap-anywhere">{node.name}</h3>
          <span className="text-muted-foreground">
            {latest ? clock.format(latest.at) + " 采样" : "等待首次采样"}
          </span>
        </div>
        {reading ? (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
            <span>{workers[reading.worker]}</span>
            {reading.draining && <span className="text-destructive">网关排空中</span>}
            <span>网关 RSS {reading.rssMiB} MiB</span>
            <span>执行 {reading.active}</span>
            <span>排队 {reading.queued}</span>
          </div>
        ) : (
          latest?.issue && <p className="text-destructive">{reasons[latest.issue]}，当前数据不可用。</p>
        )}
        <div className="flex gap-6 text-sm">
          <span>
            <span className="text-sky-500">CPU</span> <strong>{percent(reading?.cpu)}</strong>
          </span>
          <span>
            <span className="text-amber-500">内存</span> <strong>{percent(reading?.memory)}</strong>
          </span>
        </div>
        {samples.length > 1 ? (
          <LineChart
            label="CPU 与内存趋势"
            series={[
              {
                id: "cpu",
                name: "CPU",
                color: "var(--color-sky-500)",
                values: points.map((s) => s.value?.cpu ?? null),
              },
              {
                id: "memory",
                name: "内存",
                color: "var(--color-amber-500)",
                values: points.map((s) => s.value?.memory ?? null),
              },
            ]}
            categories={points.map((s) => clock.format(s.at))}
            curve="linear"
            domain={[0, 100]}
            formatValue={percent}
            formatTick={(v) => v + "%"}
            labels={{
              inspect: "查看{label}",
              noData: "暂无数据",
              missing: "无数据",
              dataCaption: "{label}数据",
              category: "时间",
            }}
          >
            <LineChartPlot height={160} />
            <LineChartTooltip />
            <LineChartLegend />
          </LineChart>
        ) : (
          <p className="text-muted-foreground">等待下一次采样后绘制趋势。</p>
        )}
      </Card>
      <Card className="gap-2 p-4">
        <h3 className="text-sm font-semibold">最近一小时告警</h3>
        {!alerts.length && <p className="text-muted-foreground">暂无告警</p>}
        {[...open, ...resolved].map((a) => (
          <div key={a.kind + a.startedAt} className="flex flex-wrap justify-between gap-1">
            <span className={a.recoveredAt ? "" : "text-destructive"}>{reasons[a.kind]}</span>
            <span className="text-muted-foreground">
              {clock.format(a.startedAt)} 触发 ·{" "}
              {a.recoveredAt ? clock.format(a.recoveredAt) + " 恢复" : "未恢复"}
            </span>
          </div>
        ))}
        <p className="border-t pt-2 leading-relaxed text-muted-foreground">
          CPU ≥ {thresholds.cpu}% 或内存 ≥ {thresholds.memory}% 连续 3 次触发。采样失败或 Worker 未连接连续 2
          次触发。
        </p>
      </Card>
    </>
  );
}

export default function OperationsPanel({
  report,
  failed,
  refreshing,
  onRefresh,
}: {
  report?: OperationsReport;
  failed: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [selected, select] = useState("");
  const nodes = report?.nodes ?? [];
  const current = nodes.find((n) => n.name === selected) ?? nodes[0];
  return (
    <ScrollArea className="h-full pr-1">
      <div className="mx-auto max-w-3xl space-y-3 pb-3 text-xs tabular-nums">
        <div className="flex items-center justify-between">
          <h2 className="font-medium">节点 {nodes.length} · 最近一小时</h2>
          <div className="flex items-center gap-1 text-muted-foreground">
            每 30 秒更新
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="刷新运维数据"
              onClick={onRefresh}
              disabled={refreshing}
            >
              <RefreshCw className={refreshing ? "motion-safe:animate-spin" : ""} />
            </Button>
          </div>
        </div>
        {!report ? (
          <p role="status">{failed ? "无法读取运维数据，请检查权限和网络后刷新。" : "正在加载节点…"}</p>
        ) : (
          <>
            {nodes.length > 1 && (
              <div className="grid gap-1.5 sm:grid-cols-2">
                {nodes.map((node) => {
                  const last = node.samples.at(-1);
                  const count = node.alerts.filter((a) => a.recoveredAt === null).length;
                  return (
                    <Button
                      key={node.name}
                      variant="outline"
                      aria-pressed={node === current}
                      onClick={() => select(node.name)}
                      className="h-auto min-h-10 min-w-0 justify-between py-2 text-xs aria-pressed:border-primary aria-pressed:bg-muted"
                    >
                      <span className="truncate">{node.name}</span>
                      <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                        {last?.value
                          ? "CPU " + percent(last.value.cpu) + " · 内存 " + percent(last.value.memory)
                          : last?.issue
                            ? reasons[last.issue]
                            : "待采样"}
                        {count > 0 && <span className="text-destructive">{count} 告警</span>}
                      </span>
                    </Button>
                  );
                })}
              </div>
            )}
            {report.telemetry && current === nodes[0] && (
              <Card className="gap-2 p-4">
                <h3 className="text-sm font-semibold">本机网关 · 本次启动以来</h3>
                <dl className="grid grid-cols-3 gap-1">
                  <div>
                    <dt className="text-muted-foreground">执行次数</dt>
                    <dd>{report.telemetry.executions}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">失败次数</dt>
                    <dd>{report.telemetry.errors}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">平均耗时</dt>
                    <dd>
                      {report.telemetry.meanMs === null
                        ? "—"
                        : (report.telemetry.meanMs / 1000).toFixed(2) + " s"}
                    </dd>
                  </div>
                </dl>
              </Card>
            )}
            {current && <NodeDetails key={current.name} node={current} thresholds={report.thresholds} />}
          </>
        )}
      </div>
    </ScrollArea>
  );
}
