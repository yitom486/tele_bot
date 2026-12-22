import type { ServiceTarget } from "../config/schema";
import {
  SAMPLE_MS,
  TLS_REFRESH_MS,
  type ServiceReading,
  type ServiceCode,
  type LocalServiceState,
  type OperationsDiagnosis,
} from "../shared/operations";

const nextChecks: Record<ServiceCode, string> = {
  service_probe: "检查监控进程权限、命令可用性及本机服务管理器连接。",
  service_state: "检查服务状态、最近发布和重启次数。",
  service_stale: "检查监控端采样和服务配置。",
  service_unreachable: "检查监控端到服务的网络、证书和超时。",
  service_http: "检查健康接口状态码、访问权限和最近发布。",
  tls_expiring: "核对证书续期和部署进度。",
  tls_expired: "当前证书已过期，检查证书部署和监控端时钟。",
  tls_invalid: "检查主机名、信任链、有效期和监控端时钟。",
  tls_unreachable: "检查监控端 DNS、网络和 TLS 握手。",
  disk_high: "核对数据目录和日志增长速度，检查剩余空间。",
  disk_unavailable: "检查挂载点是否可用及目录访问权限。",
  database_unavailable: "检查数据库是否可用、路径和访问权限。",
  redis_auth: "Redis 需要认证，匿名 PING 无法确认就绪状态。",
};

const serviceHints: Partial<Record<LocalServiceState, string>> = {
  denied: "核对采集账号的访问权限，勿自动提权。",
  timeout: "查询超时，检查服务管理器负载和本机连接。",
  unavailable: "检查本机命令、systemd 总线或 Docker 套接字是否可用。",
  invalid: "核对命令输出格式和服务规范名称。",
  missing: "核对配置的名称、所在主机和服务作用域。",
  unhealthy: "核对容器健康检查及依赖服务。",
  restarting: "对照重启计数和最近发布，排查循环重启。",
  paused: "确认是否为维护期间的主动暂停。",
};

export function diagnoseServices(targets: ServiceTarget[], samples: ServiceReading[], now: number) {
  const issues: OperationsDiagnosis["issues"] = [];
  let critical = false;
  const add = (node: string, code: ServiceCode) => issues.push({ node, code, next: nextChecks[code] });
  const readings = targets.flatMap<ServiceReading>((target) => {
    const { name, kind } = target;
    const sample = samples.find((s) => s.name === name && s.kind === kind);
    const ttl =
      sample?.kind === "tls" && sample.state === "valid" ? TLS_REFRESH_MS + 2 * SAMPLE_MS : 2 * SAMPLE_MS;
    if (!sample || sample.at > now || now - sample.at > ttl) {
      add(name, "service_stale");
      return [];
    }
    if (sample.kind === "tls") {
      if (target.kind !== "tls") return [];
      const cf = target.managedBy === "cloudflare";
      const remaining = sample.expiresAt === null ? null : sample.expiresAt - now;
      const threshold = (target.warnDays ?? (cf ? 2 : 14)) * 86400000;
      let code: ServiceCode | undefined;
      if (sample.state === "unreachable") code = "tls_unreachable";
      else if (sample.state === "expired" || (remaining !== null && remaining <= 0)) code = "tls_expired";
      else if (sample.state === "invalid" || remaining === null) code = "tls_invalid";
      else if (remaining <= threshold) code = "tls_expiring";
      if (code) {
        if (code === "tls_invalid" || code === "tls_expired") critical = true;
        const next =
          cf && code !== "tls_unreachable"
            ? "核对 Cloudflare 边缘证书、域名覆盖和验证状态。"
            : nextChecks[code];
        issues.push({
          node: name,
          kind,
          code,
          next,
          ...(remaining === null ? {} : { hoursLeft: Math.ceil(remaining / 3600000) }),
        });
      }
      return [sample];
    }
    if (sample.kind === "disk") {
      if (target.kind !== "disk") return [];
      const { usedPercent, freeMiB } = sample;
      if (usedPercent === null || freeMiB === null) add(name, "disk_unavailable");
      else if (usedPercent >= target.warnPercent || freeMiB === 0) {
        if (freeMiB === 0 || usedPercent >= 98) critical = true;
        issues.push({
          node: name,
          kind,
          code: "disk_high",
          next: nextChecks.disk_high,
          percent: usedPercent,
          threshold: target.warnPercent,
          freeMiB,
        });
      }
      return [sample];
    }
    if (sample.kind === "sqlite" || sample.kind === "redis") {
      if (sample.state !== "ready") {
        const code = sample.state === "auth_required" ? "redis_auth" : "database_unavailable";
        const next =
          sample.kind === "redis" && code === "database_unavailable"
            ? "检查本机 Redis 监听端口和 PING 响应。"
            : nextChecks[code];
        issues.push({ node: name, kind, code, state: sample.state, next });
      }
      return [sample];
    }
    if (sample.kind !== "http") {
      const { state, restarts } = sample;
      if (state !== "running") {
        const probeError = ["denied", "invalid", "timeout", "unavailable"].includes(state);
        const code = probeError ? "service_probe" : "service_state";
        if (["failed", "unhealthy", "inactive", "paused"].includes(state)) critical = true;
        issues.push({
          node: name,
          kind: sample.kind,
          code,
          state,
          next: serviceHints[state] ?? nextChecks[code],
          ...(restarts === null ? {} : { restarts }),
        });
      }
      return [sample];
    }
    const { httpStatus } = sample;
    if (httpStatus === null) add(name, "service_unreachable");
    else if (httpStatus < 200 || httpStatus >= 300) {
      const next =
        httpStatus === 525
          ? "若使用 Cloudflare，检查边缘到源站 TLS 握手和 SNI。"
          : httpStatus === 526
            ? "若使用 Cloudflare，检查源站证书的域名、有效期和信任链。"
            : nextChecks.service_http;
      issues.push({ node: name, code: "service_http", httpStatus, next });
    }
    return [sample];
  });
  return { readings, issues, critical };
}
