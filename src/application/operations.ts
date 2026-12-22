import { diagnoseServices } from "./operations-services";
import type { OperationsConfig } from "../config/schema";
import type { OperationsUseCases } from "../ports/inbound";
import type { OperationsProbePort, OperationsStorePort } from "../ports/outbound";
import {
  SAMPLE_MS,
  SAMPLE_WINDOW_MS,
  type DiagnosisCode,
  type OperationsDiagnosis,
  type HostSample,
  type ServiceCode,
  type HostReading,
  type OperationsAlert,
  type OperationsReport,
} from "../shared/operations";

// Derive incidents from the same rolling window as the graph. Missing values never imply recovery.
export function operationsAlerts(samples: HostSample[], thresholds: OperationsReport["thresholds"]) {
  const alerts: OperationsAlert[] = [];
  for (const kind of ["cpu", "memory", "worker", "peer"] as const) {
    let streak = 0;
    let open: OperationsAlert | undefined;
    let previous = 0;
    const limit = kind === "cpu" || kind === "memory" ? 3 : 2;
    for (const { at, value, issue } of samples) {
      if (at - previous >= SAMPLE_MS * 2) streak = 0;
      previous = at;
      const bad =
        kind === "peer"
          ? !!issue
          : !value
            ? null
            : kind === "worker"
              ? value.worker === "disconnected" || value.worker === "connecting"
              : value[kind] === null
                ? null
                : value[kind] >= thresholds[kind];
      if (bad === null) {
        streak = 0;
        continue;
      }
      if (!bad) {
        if (open) open.recoveredAt = at;
        open = undefined;
        streak = 0;
        continue;
      }
      if (++streak >= limit && !open) {
        open = { kind: kind === "peer" ? (issue ?? "unreachable") : kind, startedAt: at, recoveredAt: null };
        alerts.push(open);
      } else if (open && kind === "peer" && issue) {
        open.kind = issue;
      }
    }
  }
  return alerts.sort((a, b) => b.startedAt - a.startedAt);
}

export class OperationsMonitor implements OperationsUseCases {
  private readonly stopSignal = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private latest?: HostSample;
  private busy = false;

  constructor(
    private readonly config: OperationsConfig,
    private readonly probe: OperationsProbePort,
    private readonly store: OperationsStorePort,
    private readonly metrics?: () => Promise<import("../shared/telemetry").GatewayMetrics>,
  ) {}

  start() {
    if (this.timer || this.stopSignal.signal.aborted) return;
    const tick = () =>
      void this.collect().catch(() => console.warn("[tele_bot] Could not save operations readings"));
    tick();
    this.timer = setInterval(tick, SAMPLE_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.stopSignal.abort();
  }

  async collect() {
    const { signal } = this.stopSignal;
    if (this.busy || signal.aborted) return;
    this.busy = true;
    try {
      const at = Date.now();
      try {
        this.latest = { at, value: this.probe.local(), issue: null };
      } catch {
        this.latest = { at, value: null, issue: "unreachable" };
      }
      if (!this.config.principals.length) return;
      const [peers, services] = await Promise.all([
        Promise.all(
          this.config.peers.map(async (peer) => {
            const sample = await this.probe.remote(peer, signal);
            return { name: peer.name, sample: { ...sample, at } };
          }),
        ),
        this.probe.services(this.config.services, signal),
      ]);
      if (!signal.aborted)
        this.store.saveOperations([{ name: this.config.name, sample: this.latest }, ...peers], services);
    } finally {
      this.busy = false;
    }
  }

  local(): HostReading | null {
    if (!this.latest || Date.now() - this.latest.at > SAMPLE_MS * 2) return null;
    return this.latest.value;
  }

  diagnose(minutes: number) {
    return diagnoseOperations(this.config, this.store, minutes);
  }

  async report(): Promise<OperationsReport> {
    const { thresholds, name, peers } = this.config;
    return {
      thresholds,
      telemetry: await this.metrics?.().catch(() => undefined),
      nodes: [name, ...peers.map((p) => p.name)].map((name) => {
        const samples = this.store.readOperations(name, Date.now() - SAMPLE_WINDOW_MS);
        return { name, samples, alerts: operationsAlerts(samples, thresholds) };
      }),
    };
  }
}

const nextChecks: Record<Exclude<DiagnosisCode, ServiceCode>, string> = {
  stale: "检查网关进程、采样时间和节点时钟。",
  cpu: "核对活跃任务和高 CPU 进程，推迟非必要构建。",
  memory: "核对进程内存与空闲 Agent，保留运行中的任务。",
  worker: "检查 Worker 服务、套接字和最近一次握手。",
  denied: "核对两端采样密钥配置，勿输出密钥。",
  unreachable: "检查网关健康状态和采样网络连通性。",
  invalid: "核对两端采样接口版本和响应格式。",
  draining: "核对发布进度和未结束任务，避免重复重载。",
  queue_auth: "检查运行时登录状态，恢复认证后先确认队列是否已唤醒。",
  queue_attachment: "检查附件是否存在且可读，避免原样重试。",
  queue_open: "检查运行时是否可用及工作区访问权限。",
  queue_failed: "检查任务准备阶段，确认未执行再重试。",
  retry_overdue: "检查 Worker 连接和队列调度，避免重复提交。",
  agent_error: "按失败时段检查 Agent 认证、配额和执行链路。",
};

export function diagnoseOperations(
  config: OperationsConfig,
  store: OperationsStorePort,
  minutes: number,
  now = Date.now(),
): OperationsDiagnosis {
  const issues: OperationsDiagnosis["issues"] = [];
  const add = (node: string, code: Exclude<DiagnosisCode, ServiceCode>, count?: number) =>
    issues.push({ node, code, next: nextChecks[code], ...(count === undefined ? {} : { count }) });
  let critical = false;
  const nodes = [config.name, ...config.peers.map((p) => p.name)].map((name) => {
    const samples = store.readOperations(name, now - SAMPLE_WINDOW_MS);
    const last = samples.at(-1);
    const age = last ? now - last.at : null;
    const ageSec = age === null ? null : Math.floor(age / 1000);
    if (!last || age === null || age < 0 || age > 2 * SAMPLE_MS) {
      add(name, "stale");
      return { name, ageSec, reading: null };
    }
    // A single failed sample deserves a check. Escalate only confirmed outages.
    const open = operationsAlerts(samples, config.thresholds).filter((a) => a.recoveredAt === null);
    const codes = new Set<Exclude<DiagnosisCode, ServiceCode>>(open.map((a) => a.kind));
    if (open.some((a) => a.kind !== "cpu" && a.kind !== "memory")) critical = true;
    if (last.issue) codes.add(last.issue);
    if (last.value?.worker === "disconnected" || last.value?.worker === "connecting") codes.add("worker");
    if (last.value?.draining) codes.add("draining");
    for (const code of codes) {
      const since = open.find((a) => a.kind === code)?.startedAt ?? last.at;
      const load =
        code === "cpu" || code === "memory"
          ? { percent: last.value?.[code] ?? null, threshold: config.thresholds[code] }
          : {};
      issues.push({ node: name, code, next: nextChecks[code], since, ...load });
    }
    return { name, ageSec, reading: last.value };
  });
  const services = diagnoseServices(config.services, config.services.length ? store.readServices() : [], now);
  issues.push(...services.issues);
  if (services.critical) critical = true;
  const local = store.diagnosticStats(now - minutes * 60_000, now);
  const { failed, auth, attachment, open } = local.queue;
  if (auth) add(config.name, "queue_auth", auth);
  if (attachment) add(config.name, "queue_attachment", attachment);
  if (open) add(config.name, "queue_open", open);
  const other = failed - auth - attachment - open;
  if (other) add(config.name, "queue_failed", other);
  if (local.queue.retryOverdue) add(config.name, "retry_overdue", local.queue.retryOverdue);
  if (local.usage?.failed) add(config.name, "agent_error", local.usage.failed);
  const status = !issues.length
    ? "ok"
    : critical
      ? "critical"
      : issues.every((i) => i.code === "stale" || i.code === "service_stale")
        ? "unknown"
        : "warning";
  return {
    status,
    windowMinutes: minutes,
    nodes,
    ...(config.services.length ? { services: services.readings } : {}),
    local,
    issues,
  };
}
