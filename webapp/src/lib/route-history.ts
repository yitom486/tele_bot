import type { Latencies, Route } from "./connection";
import type { IceDiagnostics } from "./webrtc-transport";

const WINDOW_MS = 15 * 60_000;
const LIMIT = 12;
const MIN_SAMPLES = 3;

type Timed = { at: number };
type Sample = Timed & { ms: number | null };
type Heartbeat = Timed & { outcome: "passed" | "recovered" | "failed" };
type Path = "direct" | "relay" | "unknown";
type Attempt = Sample & { path: Path; timedOut: boolean };

export function icePath(stats?: IceDiagnostics): Path {
  if (stats?.localType === "relay" || stats?.remoteType === "relay") return "relay";
  return stats?.localType && stats.remoteType ? "direct" : "unknown";
}

// effectiveType and RTT fluctuate on the same network. Only use a reported
// physical transport as a hint, never try to identify a particular device.
export function networkKind(): string {
  if (typeof navigator === "undefined") return "unknown";
  const info = (navigator as Navigator & { connection?: { type?: string } }).connection;
  return info?.type || "unknown";
}

function percentile(values: number[], fraction: number) {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}

function bounded(value: number, low: number, high: number) {
  return Math.min(high, Math.max(low, Math.ceil(value)));
}

// A fast run may shorten the next deadline. After a timeout, widen it
// immediately, without waiting for a successful slow sample to get through.
function deadline(samples: Sample[], initial: number, floor: number, ceiling: number, factor: number) {
  if (!samples.length) return initial;
  if (samples.at(-1)?.ms == null) return ceiling;
  const recent = samples.slice(-MIN_SAMPLES);
  if (recent.length < MIN_SAMPLES || recent.some(s => s.ms == null)) return initial;
  const times = samples.flatMap(s => s.ms == null ? [] : [s.ms]);
  return bounded(percentile(times, 0.9) * factor + 500, floor, ceiling);
}

/** One gateway and one network epoch. No URLs, credentials, IPs or persistent storage. */
export class RouteHistory {
  private readonly rtts: Record<Route, Sample[]> = { entry: [], lan: [], tailscale: [], easytier: [], webrtc: [] };
  private readonly probes: Record<Exclude<Route, "webrtc">, Sample[]> = { entry: [], lan: [], tailscale: [], easytier: [] };
  private readonly handshakes: Attempt[] = [];
  private readonly heartbeats: Heartbeat[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  private recent<T extends Timed>(samples: T[]): T[] {
    const cutoff = this.now() - WINDOW_MS;
    while (samples.length && samples[0].at <= cutoff) samples.shift();
    return samples;
  }

  private add<T extends Timed>(samples: T[], sample: T) {
    this.recent(samples).push(sample);
    if (samples.length > LIMIT) samples.shift();
  }

  record(route: Route, ms: number | null) {
    this.add(this.rtts[route], { at: this.now(), ms });
  }

  recordProbe(route: Exclude<Route, "webrtc">, rtt: number | null, totalMs: number, timedOut: boolean) {
    this.record(route, rtt);
    if (rtt != null || timedOut) {
      this.add(this.probes[route], { at: this.now(), ms: timedOut ? null : totalMs });
    }
  }

  recordHandshake(ms: number | null, timedOut = false) {
    const sample: Attempt = { at: this.now(), ms, path: "unknown", timedOut };
    this.add(this.handshakes, sample);
    return sample;
  }

  // One completed application check, including its optional timeout confirmation.
  recordHeartbeat(outcome: Heartbeat["outcome"]) {
    this.add(this.heartbeats, { at: this.now(), outcome });
  }

  probeMs(route: Exclude<Route, "webrtc">) {
    return deadline(this.recent(this.probes[route]), 2_500, 1_200, 5_000, 3);
  }

  heartbeatMs() {
    return deadline(this.recent(this.rtts.webrtc), 2_500, 1_500, 5_000, 5);
  }

  handshakeMs(turn: boolean) {
    const attempts = this.recent(this.handshakes);
    if (attempts.at(-1)?.timedOut) return 20_000;
    if (attempts.at(-1)?.ms === null) return 12_000;
    return deadline(attempts, 12_000, turn ? 12_000 : 6_000, 20_000, 3);
  }

  summary(turn: boolean) {
    const attempts = this.recent(this.handshakes);
    const successes = attempts.filter(s => s.ms != null);
    const heartbeats = this.recent(this.heartbeats);
    return {
      heartbeat: {
        checks: heartbeats.length,
        passed: heartbeats.filter(s => s.outcome !== "failed").length,
        recovered: heartbeats.filter(s => s.outcome === "recovered").length,
      },
      attempts: attempts.length,
      successes: successes.length,
      direct: successes.filter(s => s.path === "direct").length,
      relay: successes.filter(s => s.path === "relay").length,
      unknown: successes.filter(s => s.path === "unknown").length,
      handshakeMs: this.handshakeMs(turn),
    };
  }

  // Adjust scores only. A failed live probe stays unavailable, and the UI
  // always shows measured RTT. Limit the influence of old failures and jitter.
  scores(live: Latencies): Latencies {
    const result = { ...live };
    for (const route of ["entry", "tailscale", "easytier", "webrtc"] as const) {
      const ms = live[route];
      if (ms == null) continue;
      const samples = this.recent(this.rtts[route]);
      if (samples.length < MIN_SAMPLES) continue;
      const times = samples.flatMap(s => s.ms == null ? [] : [s.ms]);
      const failureRate = 1 - times.length / samples.length;
      const jitter = times.length ? Math.max(0, percentile(times, 0.75) - ms) : 0;
      result[route] = ms + Math.round(Math.min(100, failureRate * 120 + jitter * 0.35));
    }
    return result;
  }
}
