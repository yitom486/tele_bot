import type { ToolTraceItemDto } from "./contracts";

export function isToolExecution(tool: { approvalOnly?: unknown; kind?: unknown }): boolean {
  return !tool.approvalOnly && tool.kind !== "subagent" && tool.kind !== "plan_proposed";
}

export function isRunningTool(status: unknown): boolean {
  return status === "in_progress" || status === "running";
}

export function isSettledTool(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" ||
    status === "canceled" || status === "interrupted";
}

export function summarizeTools(tools: readonly ToolTraceItemDto[]) {
  const stats = { total: 0, running: 0, pending: 0, completed: 0, failed: 0, cancelled: 0, peak: 0 };
  for (const tool of tools) {
    if (!isToolExecution(tool)) continue;
    stats.total++;
    if (isRunningTool(tool.status)) stats.running++;
    else if (tool.status === "pending") stats.pending++;
    else if (tool.status === "completed") stats.completed++;
    else if (tool.status === "failed") stats.failed++;
    else if (isSettledTool(tool.status)) stats.cancelled++;
    stats.peak = Math.max(stats.peak, tool.concurrencyAtStart ?? 0);
  }
  stats.peak = Math.max(stats.peak, stats.running);
  return stats;
}

export function formatToolActivity(s: ReturnType<typeof summarizeTools>, live = true): string {
  if (!s.total) return "";
  return [
    `已调用 ${s.total} 项`,
    live && s.running && `${s.running} 项执行中`,
    live && s.pending && `${s.pending} 项待执行`,
    s.completed && `${s.completed} 项完成`,
    s.failed && `${s.failed} 项失败`,
    s.cancelled && `${s.cancelled} 项中止`,
    s.peak && `并发峰值 ${s.peak}`,
  ].filter(Boolean).join(" · ");
}
