import type { WebRoutingDto } from "@shared/contracts";

export type Route = "entry" | keyof WebRoutingDto["origins"];
export type Preference = Route | "auto";
export type Latencies = Partial<Record<Route, number | null>>;
type RequestFn = (path: string, init?: RequestInit) => Promise<Response>;

interface ConnectionState {
  active: Route;
  preference: Preference;
  latency: Latencies;
  probing: boolean;
}

export function selectRoute(latency: Latencies, current: Route, preference: Preference): Route {
  if (preference !== "auto") return latency[preference] != null ? preference : "entry";
  let best: Route = "entry";
  for (const key of ["lan", "tailscale"] as const) {
    if ((latency[key] ?? Infinity) < (latency[best] ?? Infinity)) best = key;
  }
  const before = latency[current];
  const after = latency[best];
  // Avoid reconnecting live sessions on small fluctuations.
  return before != null && after != null && before - after < Math.max(8, before * 0.2)
    ? current : best;
}

function initialState(): ConnectionState {
  return { active: "entry", preference: "auto", latency: {}, probing: false };
}

export class ConnectionManager {
  private state = initialState();
  private config?: WebRoutingDto;
  private generation = 0;
  private readonly listeners = new Set<() => void>();
  private readonly cooldown = new Map<Route, number>();

  constructor(private readonly request: RequestFn = (path, init) => fetch(path, init)) {}

  snapshot = () => this.state;
  origin = () => this.originFor(this.state.active);
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private originFor(route: Route): string {
    return route === "entry" ? "" : this.config?.origins[route] ?? "";
  }

  private update(change: Partial<ConnectionState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  // Only accept fresh, authenticated same-origin bootstrap data. Never use localStorage or URL params.
  configure(config?: WebRoutingDto) {
    if (this.config?.instance === config?.instance) return;
    this.generation++;
    this.cooldown.clear();
    this.config = config;
    const latency: Latencies = {};
    if (config) {
      latency.entry = null;
      for (const key of ["lan", "tailscale"] as const) {
        const origin = config.origins[key];
        if (!origin) continue;
        try {
          const url = new URL(origin);
          if (url.protocol === "https:" && url.origin === origin) latency[key] = null;
        } catch { /* Ignore malformed endpoints from incompatible servers. */ }
      }
    }
    this.update({ ...initialState(), latency });
  }

  prefer(preference: Preference) {
    if (preference !== "auto" && !(preference in this.state.latency)) return;
    this.update({ preference, active: selectRoute(this.state.latency, this.state.active, preference) });
    if (preference !== "entry") return this.probe(true);
  }

  private async measure(route: Route, instance: string): Promise<number | null> {
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), 2500);
    const url = this.originFor(route) + "/api/route-probe";
    try {
      // Discard DNS, TLS and tunnel setup time. Measure only a warm round trip.
      let elapsed = 0;
      for (let i = 0; i < 2; i++) {
        const start = performance.now();
        const response = await this.request(url, {
          cache: "no-store", credentials: "omit", redirect: "error", signal: abort.signal,
          referrerPolicy: "no-referrer",
        });
        if (!response.ok || (await response.json()).instance !== instance) return null;
        elapsed = Math.round(performance.now() - start);
      }
      return elapsed;
    } catch {
      return null;
    } finally {
      clearTimeout(deadline);
    }
  }

  async probe(manual = false) {
    if (!this.config || this.state.probing || (!manual && this.state.preference === "entry")) return;
    const generation = ++this.generation;
    const { instance } = this.config;
    const latency: Latencies = {};
    this.update({ probing: true });
    await Promise.all((["entry", "lan", "tailscale"] as const).map(async (route) => {
      if (!(route in this.state.latency)) return;
      latency[route] = !manual && (this.cooldown.get(route) ?? 0) > Date.now()
        ? null : await this.measure(route, instance);
    }));
    if (generation !== this.generation) return;
    this.update({
      latency, probing: false,
      active: selectRoute(latency, this.state.active, this.state.preference),
    });
  }

  failed(origin: string) {
    if (!origin || origin !== this.origin()) return;
    this.generation++;
    this.cooldown.set(this.state.active, Date.now() + 90_000);
    this.update({
      active: "entry", probing: false,
      latency: { ...this.state.latency, [this.state.active]: null },
    });
  }

  async fetchApi(path: string, init: RequestInit = {}) {
    const origin = this.origin();
    if (path.startsWith("/api/bootstrap")) return this.request(path, { ...init, redirect: "error" });
    if (!origin) return this.request(path, init);
    const readOnly = (init.method ?? "GET") === "GET" && !path.includes("connect=1");
    try {
      const response = await this.request(origin + path, {
        ...init, redirect: "error", credentials: "omit",
        signal: init.signal ?? (readOnly ? AbortSignal.timeout?.(8_000) : undefined),
      });
      if (![502, 503, 504].includes(response.status)) return response;
      this.failed(origin);
      if (!readOnly) return response;
    } catch (err) {
      if (init.signal?.aborted) throw err;
      this.failed(origin);
      if (!readOnly) throw err;
    }
    return this.request(path, init);
  }

  socketUrl(origin: string, path: "/ws" | "/ws/terminal", params: URLSearchParams) {
    const url = new URL(path, origin || window.location.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.search = params.toString();
    return url.href;
  }
}

export const connection = new ConnectionManager();
