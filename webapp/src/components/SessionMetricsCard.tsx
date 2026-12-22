import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, ChevronDown, RefreshCw } from "lucide-react";
import type { TurnTrace, SpanName } from "@shared/telemetry";
import type { TurnMeasurement } from "@shared/session-metrics";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";

const workers = {
  embedded: "进程内运行",
  connected: "Worker 在线",
  connecting: "Worker 连接中",
  disconnected: "Worker 离线",
};
const outcomes = {
  done: "完成",
  error: "失败",
  interrupted: "中断",
  stopped: "已停止",
  unconfirmed: "未确认",
};

function time(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
  return (ms / 60000).toFixed(1) + " min";
}

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  if (fraction === 0.5 && sorted.length && sorted.length % 2 === 0) {
    return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  }
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
}

function RecentMetrics({ recent }: { recent: readonly TurnMeasurement[] }) {
  if (!recent.length) {
    return <p className="text-muted-foreground">暂无样本。当前会话的下一次请求结束后，指标会显示在这里。</p>;
  }
  const first = recent.flatMap((r) => (r.firstTextMs === null ? [] : [r.firstTextMs]));
  const timed = recent.reduce((n, r) => n + r.timedTools, 0);
  const totalMs = recent.reduce((n, r) => n + r.toolMs, 0);
  const counts = recent.reduce((map, r) => {
    map.set(r.outcome, (map.get(r.outcome) ?? 0) + 1);
    return map;
  }, new Map<TurnMeasurement["outcome"], number>());
  return (
    <div className="space-y-3">
      <p>
        最近 {recent.length} 次请求 · {Array.from(counts, ([key, n]) => outcomes[key] + " " + n).join(" / ")}
      </p>
      <dl className="grid grid-cols-2 gap-2 text-muted-foreground">
        <div>
          <dt>请求耗时中位数</dt>
          <dd className="text-foreground">
            {time(
              percentile(
                recent.map((r) => r.durationMs),
                0.5,
              ),
            )}
          </dd>
        </div>
        <div>
          <dt>首字 P95 · {first.length} 次</dt>
          <dd className="text-foreground">{time(percentile(first, 0.95))}</dd>
        </div>
        <div>
          <dt>平均工具耗时 · {timed} 次</dt>
          <dd className="text-foreground">{time(timed ? totalMs / timed : null)}</dd>
        </div>
        <div>
          <dt>工具并发峰值</dt>
          <dd className="text-foreground">{Math.max(...recent.map((r) => r.peak))}</dd>
        </div>
      </dl>
      <table className="w-full text-right">
        <caption className="sr-only">最近五次请求，最新在前</caption>
        <thead className="text-muted-foreground">
          <tr>
            <th className="text-left">结果 / 结束时间</th>
            <th>首字</th>
            <th>耗时</th>
            <th>工具 / 失败</th>
          </tr>
        </thead>
        <tbody>
          {recent.slice(0, 5).map((r, i) => (
            <tr key={i} className="border-t">
              <td className="py-1.5 text-left">
                <span>{outcomes[r.outcome]}</span>
                <time
                  className="block text-[11px] text-muted-foreground"
                  dateTime={new Date(r.finishedAt).toISOString()}
                >
                  {new Date(r.finishedAt).toLocaleString("zh-CN", {
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })}
                </time>
              </td>
              <td>{time(r.firstTextMs)}</td>
              <td>{time(r.durationMs)}</td>
              <td>
                {r.tools} / {r.failedTools}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-muted-foreground">
        仅保留当前会话最近 30 次请求的本地统计。首字从开始执行计至收到正文，不含排队。无记录显示为 —。
      </p>
    </div>
  );
}

const stages: Record<SpanName, string> = {
  "gateway.turn": "网关总耗时",
  "queue.wait": "排队等待",
  "session.open": "打开会话",
  "turn.prepare": "准备请求",
  "worker.dispatch": "Worker 接收确认",
  "worker.run": "Worker 执行",
  "acp.run": "Agent 执行",
  "acp.first_text": "等待首字",
  "acp.tool": "Agent 工具",
  "pi.codemode": "Pi 沙箱执行",
  "mcp.call": "MCP 调用含等待",
  "channel.deliver": "回复投递",
};
const spanStatus = { error: "失败", ok: "完成", stopped: "停止", incomplete: "未确认" };

function TraceDetails({ traces }: { traces: TurnTrace[] }) {
  const [selected, select] = useState<string>();
  const index = Math.max(
    0,
    traces.findIndex((t) => t.traceId === selected),
  );
  const current = traces[index];
  if (!current?.spans.length) return null;
  const start = current.spans[0].startedAt;
  return (
    <section className="mt-3 space-y-2 border-t pt-3" aria-label="请求链路">
      <div className="flex items-center justify-between gap-1">
        <h4 className="font-medium">
          请求链路 · {index + 1}/{traces.length}
        </h4>
        <div className="flex gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={!index}
            onClick={() => select(traces[index - 1].traceId)}
          >
            较新
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={index + 1 >= traces.length}
            onClick={() => select(traces[index + 1].traceId)}
          >
            较早
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground">
        {new Date(start).toLocaleTimeString("zh-CN", { hour12: false })} · Trace ID
      </p>
      <code className="block select-all break-all text-[11px]">{current.traceId}</code>
      <table className="w-full text-right" aria-label="各阶段耗时">
        <thead className="text-muted-foreground">
          <tr>
            <th className="text-left">阶段</th>
            <th>开始偏移</th>
            <th>耗时</th>
          </tr>
        </thead>
        <tbody>
          {current.spans.map((s) => (
            <tr key={s.spanId} className="border-t">
              <td className="py-1.5 text-left">
                {stages[s.name]}
                {s.status !== "ok" && (
                  <span className={s.status === "error" ? "text-destructive" : "text-muted-foreground"}>
                    {" "}
                    · {spanStatus[s.status]}
                  </span>
                )}
              </td>
              <td className="text-muted-foreground">+{time(s.startedAt - start)}</td>
              <td>{s.name === "acp.first_text" && s.status !== "ok" ? "—" : time(s.durationMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-muted-foreground">
        {current.truncated && "工具调用只显示前 32 次。"}
        网关总耗时包含排队。各阶段可能重叠，耗时不能直接相加。
      </p>
    </section>
  );
}

export function SessionMetricsCard({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const query = useQuery({
    queryKey: ["session-metrics", sessionId],
    queryFn: () => api.sessionMetrics(sessionId),
    refetchInterval: (q) => (q.state.data?.running ? 5000 : 15000),
    retry: false,
    gcTime: 0,
  });
  const data = query.isError ? undefined : query.data;
  const first = data?.recent.flatMap((r) => (r.firstTextMs === null ? [] : [r.firstTextMs])) ?? [];
  return (
    <Card size="sm">
      <CardHeader className="flex flex-row items-center gap-2">
        <CardTitle className="flex items-center gap-1.5">
          <Activity className="size-4 text-primary" /> 运行概览
        </CardTitle>
        {data && (
          <Badge variant={data.draining || data.worker === "disconnected" ? "destructive" : "outline"}>
            {data.draining ? "网关排空中" : workers[data.worker]}
          </Badge>
        )}
        <Button
          className="ml-auto"
          size="icon-sm"
          variant="ghost"
          aria-label="刷新运行指标"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw className={query.isFetching ? "motion-safe:animate-spin" : ""} />
        </Button>
      </CardHeader>
      <CardContent className="space-y-2 text-xs tabular-nums">
        {query.isError && <p className="text-muted-foreground">暂时无法读取指标，请刷新重试。</p>}
        {query.isPending && <p className="text-muted-foreground">正在读取运行指标…</p>}
        {data && (
          <>
            <dl className="grid grid-cols-3 divide-x rounded-lg bg-muted/50 py-2 text-center">
              <div>
                <dt className="text-muted-foreground">排队</dt>
                <dd className="mt-1 font-semibold">{data.queued}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">工具并发</dt>
                <dd className="mt-1 font-semibold">{data.activeTools ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">首字中位数</dt>
                <dd className="mt-1 font-semibold">{time(percentile(first, 0.5))}</dd>
              </div>
            </dl>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">
                {data.running ? "正在执行" : "当前空闲"} ·{" "}
                {new Date(query.dataUpdatedAt).toLocaleTimeString("zh-CN", { hour12: false })} 更新
              </span>
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => setOpen(!open)}
              >
                {open ? "收起指标" : "展开指标"} <ChevronDown className={open ? "rotate-180" : ""} />
              </Button>
            </div>
            <div id={detailsId} hidden={!open}>
              {open && <RecentMetrics recent={data.recent} />}
              {open && data.traces && <TraceDetails traces={data.traces} />}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
