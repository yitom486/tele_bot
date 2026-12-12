import type { WebRoutingDto } from "@shared/contracts";
import { getAuthHeaders } from "./platform";
import {
  BrowserWebRtcTransport,
  type SocketLike,
  type WebRtcTransportLike,
} from "./webrtc-transport";

export type Route = "entry" | "lan" | "webrtc" | "tailscale";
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
  if (preference !== "auto") {
    if (latency[preference] != null) return preference;
    return latency.lan != null ? "lan" : "entry";
  }

  // LAN is unconditionally top priority whenever reachable.
  if (latency.lan != null) return "lan";

  let best: Route = "entry";
  const entryRtt = latency.entry ?? Infinity;
  if (latency.webrtc != null && latency.webrtc < entryRtt) {
    best = "webrtc";
  }
  if (latency.tailscale != null && latency.tailscale < entryRtt) {
    if (best !== "webrtc") {
      best = "tailscale";
    } else if (latency.webrtc! - latency.tailscale > Math.max(15, latency.tailscale * 0.35)) {
      best = "tailscale";
    }
  }

  const before = latency[current];
  const after = latency[best];
  // Avoid reconnecting live sessions on small fluctuations.
  return before != null && after != null && before - after < Math.max(8, before * 0.2)
    ? current
    : best;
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
  private webrtcTransport: WebRtcTransportLike | null = null;

  constructor(
    private readonly request: RequestFn = (path, init) => fetch(path, init),
    private readonly createWebRtcTransport: () => WebRtcTransportLike = () => new BrowserWebRtcTransport(),
    private readonly authHeadersProvider: () => Record<string, string> = getAuthHeaders,
  ) {}

  snapshot = () => this.state;

  origin = (): string => {
    const active = this.state.active;
    if (active === "lan" || active === "tailscale") {
      return this.originFor(active);
    }
    if (active === "webrtc") {
      if (this.state.latency.lan != null) return this.originFor("lan");
      if (this.state.latency.tailscale != null) return this.originFor("tailscale");
      return "";
    }
    return "";
  };

  routeKey = (): string => {
    return this.state.active === "webrtc" ? "webrtc" : this.origin();
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private originFor(route: Route): string {
    return route === "lan" || route === "tailscale" ? this.config?.origins[route] ?? "" : "";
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
    this.webrtcTransport?.close();
    this.webrtcTransport = null;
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
        } catch {
          /* Ignore malformed endpoints from incompatible servers. */
        }
      }
      if (config.webrtc?.enabled && config.webrtc.iceServers?.length > 0) {
        latency.webrtc = null;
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
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: abort.signal,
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

    await Promise.all(
      (["entry", "lan", "tailscale"] as const).map(async (route) => {
        if (!(route in this.state.latency)) return;
        latency[route] =
          !manual && (this.cooldown.get(route) ?? 0) > Date.now()
            ? null
            : await this.measure(route, instance);
      }),
    );
    if (generation !== this.generation) return;

    if ("webrtc" in this.state.latency) {
      const inCooldown = !manual && (this.cooldown.get("webrtc") ?? 0) > Date.now();
      // When LAN is already reachable in auto mode, avoid unnecessary ICE setup.
      const skipNewWebRtcForLan =
        latency.lan != null &&
        !manual &&
        this.state.preference === "auto" &&
        !this.webrtcTransport?.isOpen();

      if (inCooldown || skipNewWebRtcForLan) {
        latency.webrtc = null;
      } else {
        try {
          if (!this.webrtcTransport || !this.webrtcTransport.isOpen()) {
            const intermediateLatency = { ...this.state.latency, ...latency };
            this.update({
              latency: intermediateLatency,
              active: selectRoute(intermediateLatency, this.state.active, this.state.preference),
            });
            const transport = this.createWebRtcTransport();
            await transport.connect(
              this.config.webrtc!.iceServers,
              instance,
              this.authHeadersProvider(),
              () => this.failed("webrtc"),
            );
            if (generation !== this.generation) {
              transport.close();
              return;
            }
            this.webrtcTransport?.close();
            this.webrtcTransport = transport;
          }
          latency.webrtc = await this.webrtcTransport.ping(instance, 2_500);
        } catch {
          this.webrtcTransport?.close();
          this.webrtcTransport = null;
          this.cooldown.set("webrtc", Date.now() + 90_000);
          latency.webrtc = null;
        }
      }
    }

    if (generation !== this.generation) return;
    const nextActive = selectRoute(latency, this.state.active, this.state.preference);
    if (nextActive === "lan" && this.webrtcTransport) {
      this.webrtcTransport.close();
      this.webrtcTransport = null;
    }
    this.update({
      latency,
      probing: false,
      active: nextActive,
    });
  }

  failed(routeKeyOrOrigin: string) {
    if (!routeKeyOrOrigin) return;
    if (routeKeyOrOrigin === "webrtc") {
      if (this.state.active !== "webrtc") return;
      this.generation++;
      this.webrtcTransport?.close();
      this.webrtcTransport = null;
      this.cooldown.set("webrtc", Date.now() + 90_000);
      const nextLatency = { ...this.state.latency, webrtc: null };
      const fallback = selectRoute(nextLatency, "entry", this.state.preference);
      this.update({ active: fallback, probing: false, latency: nextLatency });
      return;
    }

    const failedHttpRoute = (["lan", "tailscale"] as const).find(
      (route) => this.originFor(route) === routeKeyOrOrigin,
    );
    if (!failedHttpRoute) return;
    if (failedHttpRoute !== this.state.active && routeKeyOrOrigin !== this.origin()) return;

    this.generation++;
    this.cooldown.set(failedHttpRoute, Date.now() + 90_000);
    const nextLatency = { ...this.state.latency, [failedHttpRoute]: null };
    const nextActive =
      failedHttpRoute === this.state.active
        ? selectRoute(nextLatency, "entry", this.state.preference)
        : this.state.active;
    this.update({
      active: nextActive,
      probing: false,
      latency: nextLatency,
    });
  }

  async fetchApi(path: string, init: RequestInit = {}) {
    if (path.startsWith("/api/bootstrap") || path.startsWith("/api/rtc/")) {
      return this.request(path, { ...init, redirect: "error" });
    }
    const readOnly = (init.method ?? "GET") === "GET" && !path.includes("connect=1");

    if (this.state.active === "webrtc" && this.webrtcTransport?.isOpen()) {
      try {
        const response = await this.webrtcTransport.fetchApi(path, init);
        if (![502, 503, 504].includes(response.status)) return response;
        this.failed("webrtc");
        if (!readOnly) return response;
      } catch (err) {
        if (init.signal?.aborted) throw err;
        this.failed("webrtc");
        if (!readOnly) throw err;
      }
    }

    const origin = this.origin();
    if (!origin) return this.request(path, init);
    try {
      const response = await this.request(origin + path, {
        ...init,
        redirect: "error",
        credentials: "omit",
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

  openSocket(
    path: "/ws" | "/ws/terminal",
    params: URLSearchParams,
  ): { socket: SocketLike; routeKey: string } {
    if (this.state.active === "webrtc" && this.webrtcTransport?.isOpen()) {
      return {
        socket: this.webrtcTransport.openSocket(path, params),
        routeKey: "webrtc",
      };
    }
    const origin = this.origin();
    return {
      socket: new WebSocket(this.socketUrl(origin, path, params)),
      routeKey: origin,
    };
  }

  socketUrl(origin: string, path: "/ws" | "/ws/terminal", params: URLSearchParams) {
    const url = new URL(path, origin || window.location.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.search = params.toString();
    return url.href;
  }
}

export const connection = new ConnectionManager();
