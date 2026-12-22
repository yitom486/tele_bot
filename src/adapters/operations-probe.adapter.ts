import { readFileSync } from "node:fs";
import { cpus, totalmem, freemem } from "node:os";
import { z } from "zod";
import type { OperationsConfig, ServiceTarget } from "../config/schema";
import { InfrastructureProbe } from "./operations-infrastructure";
import { probeLocalServices, type ProbeCommand } from "./operations-local-services";
import type { OperationsProbePort } from "../ports/outbound";
import type { HostReading, HostSample, ServiceReading } from "../shared/operations";

const percent = z.number().min(0).max(100);
const count = z.number().int().nonnegative().safe();
const Reading = z
  .object({
    cpu: percent.nullable(),
    memory: percent,
    rssMiB: count,
    active: count,
    queued: count,
    worker: z.enum(["embedded", "connected", "connecting", "disconnected"]),
    draining: z.boolean(),
  })
  .strict();

function cpuTimes() {
  let idle = 0,
    total = 0;
  for (const { times: t } of cpus()) {
    idle += t.idle;
    total += t.idle + t.user + t.nice + t.sys + t.irq;
  }
  return { idle, total };
}

const pct = (ratio: number) => Math.min(100, Math.max(0, Math.round(ratio * 1000) / 10));

function memoryPercent() {
  if (process.platform === "linux") {
    try {
      const info = readFileSync("/proc/meminfo", "utf8");
      const total = Number(/^MemTotal:\s+(\d+)/m.exec(info)?.[1]);
      const available = Number(/^MemAvailable:\s+(\d+)/m.exec(info)?.[1]);
      if (total > 0 && Number.isFinite(available)) return pct(1 - available / total);
    } catch {
      /* Restricted environments may not mount procfs. */
    }
  }
  return pct(1 - freemem() / totalmem());
}

async function readSmallResponse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) return null;
      chunks.push(value);
    }
    return Reading.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data;
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class OperationsProbe implements OperationsProbePort {
  private previous?: ReturnType<typeof cpuTimes>;

  constructor(
    private readonly status: () => Pick<HostReading, "active" | "queued" | "worker" | "draining">,
    private readonly command?: ProbeCommand,
    private readonly infrastructure = new InfrastructureProbe(),
  ) {}

  local(): HostReading {
    const now = cpuTimes();
    const prev = this.previous;
    this.previous = now;
    const cpu =
      prev && now.total > prev.total && now.idle >= prev.idle
        ? pct(1 - (now.idle - prev.idle) / (now.total - prev.total))
        : null;
    return {
      ...this.status(),
      cpu,
      memory: memoryPercent(),
      rssMiB: Math.round(process.memoryUsage().rss / 1048576),
    };
  }

  async services(targets: ServiceTarget[], signal: AbortSignal): Promise<ServiceReading[]> {
    const [http, local, infrastructure] = await Promise.all([
      Promise.all(targets.filter((t) => t.kind === "http").map((t) => this.http(t, signal))),
      probeLocalServices(
        targets.filter((t) => t.kind === "systemd" || t.kind === "docker"),
        signal,
        this.command,
      ),
      Promise.all(
        targets
          .filter((t) => t.kind !== "http" && t.kind !== "systemd" && t.kind !== "docker")
          .map((t) => this.infrastructure.read(t, signal)),
      ),
    ]);
    return [...http, ...local, ...infrastructure];
  }

  private async http(
    { name, url }: Extract<ServiceTarget, { kind: "http" }>,
    signal: AbortSignal,
  ): Promise<ServiceReading> {
    const at = Date.now();
    const start = performance.now();
    let httpStatus: number | null = null;
    try {
      const res = await fetch(url, {
        redirect: "manual",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
      httpStatus = res.status;
      await res.body?.cancel();
    } catch {
      // Never persist a remote error, body, URL or response headers.
    }
    return { name, kind: "http", at, httpStatus, durationMs: Math.round(performance.now() - start) };
  }

  async remote(peer: OperationsConfig["peers"][number], signal: AbortSignal): Promise<HostSample> {
    const at = Date.now();
    try {
      const res = await fetch(new URL("/api/operations/sample", peer.origin), {
        headers: { Authorization: "Bearer " + peer.key },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return {
          at,
          value: null,
          issue: res.status === 401 || res.status === 403 ? "denied" : "unreachable",
        };
      }
      const value = await readSmallResponse(res);
      return value ? { at, value, issue: null } : { at, value: null, issue: "invalid" };
    } catch {
      return { at, value: null, issue: "unreachable" };
    }
  }
}
