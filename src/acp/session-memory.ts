import { readFileSync } from "node:fs";
import { DEFAULT_RUNTIME_REGISTRY, type AcpRuntimeInfo } from "@yitom/acp-client";

function procFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// MemAvailable includes reclaimable cache. Swap occupancy alone can remain high after a build.
export function underMemoryPressure(meminfo: string, psi: string): boolean {
  const total = Number(/^MemTotal:\s+(\d+) kB$/m.exec(meminfo)?.[1]);
  const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1]);
  if (total > 0 && available <= total * 0.15) return true;
  const full = /^full avg10=([\d.]+) avg60=([\d.]+)/m.exec(psi);
  return Boolean(full && Number(full[1]) >= 10 && Number(full[2]) >= 3);
}

export function hostMemoryPressure(): boolean {
  return process.platform === "linux" &&
    underMemoryPressure(procFile("/proc/meminfo"), procFile("/proc/pressure/memory"));
}

export function underCpuPressure(psi: string): boolean {
  const some = /^some avg10=([\d.]+) avg60=([\d.]+)/m.exec(psi);
  return Boolean(some && Number(some[1]) >= 20 && Number(some[2]) >= 10);
}

let cachedPressure: "normal" | "cpu" | "memory" = "normal";
let nextSample = 0;

export function hostToolPressure() {
  const now = performance.now();
  if (process.platform === "linux" && now >= nextSample) {
    nextSample = now + 1000;
    cachedPressure = hostMemoryPressure() ? "memory"
      : underCpuPressure(procFile("/proc/pressure/cpu")) ? "cpu" : "normal";
  }
  return cachedPressure;
}

export function agentRuntime(runtime: AcpRuntimeInfo, highMiB: number): AcpRuntimeInfo {
  if (!highMiB || DEFAULT_RUNTIME_REGISTRY.get(runtime.id)?.transport?.launch) return runtime;
  if (process.platform !== "linux") throw new Error("Agent 内存隔离需要 Linux 和 systemd 用户服务。");

  // A new scope for every connection attempt. Never infer the owner from a caller-supplied unit name.
  const owner = /^0::.*\/(tele-bot(?:-worker)?\.service)$/m.exec(procFile("/proc/self/cgroup"))?.[1];
  return {
    ...runtime,
    command: "/usr/bin/systemd-run",
    args: [
      "--user", "--scope", "--quiet", "--collect", "--expand-environment=no",
      `--unit=tele-bot-agent-${crypto.randomUUID()}.scope`,
      `--property=MemoryHigh=${highMiB}M`,
      ...(owner ? [`--property=BindsTo=${owner}`] : []),
      "--", runtime.command, ...runtime.args,
    ],
  };
}
