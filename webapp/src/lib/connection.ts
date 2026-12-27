import { icePath, networkKind, RouteHistory } from "./route-history";
import { MediaTransport } from "./media-transport";
import type { WebRoutingDto } from "@shared/contracts";
import { getAuthHeaders } from "./platform";
import {
  BrowserWebRtcTransport,
  handshakeIssue,
  type IcePong,
  type IceScope,
  type SocketLike,
  type WebRtcTransportLike,
} from "./webrtc-transport";

import { directRoutes, overlays, routeLabels, type Route } from "./routes";
export type { Route } from "./routes";
export type Preference = Route | "auto";
export type Latencies = Partial<Record<Route, number | null>>;
type RequestFn = (path: string, init?: RequestInit) => Promise<Response>;

interface ConnectionState {
  active: Route;
  preference: Preference;
  latency: Latencies;
  probing: boolean;
  rtcRetryAt?: number;
  lastPongAt?: number;
  lastRtcMs?: number;
  rtcScope?: IceScope;
  rtcIssue?: string;
  rtcRetries: number;
  recoveringIce: boolean;
  confirmingTimeout: boolean;
}

function fastestOverlay(latency: Latencies) {
  let best: typeof overlays[number] | undefined;
  for (const key of overlays) {
    const ms = latency[key];
    if (ms != null && (!best || ms < latency[best]!)) best = key;
  }
  return best;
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
  const overlay = fastestOverlay(latency);
  if (overlay) {
    const ms = latency[overlay]!;
    if (ms < entryRtt && (best !== "webrtc" || latency.webrtc! - ms > Math.max(15, ms * 0.35))) {
      best = overlay;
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
  return {
    active: "entry", preference: "auto", latency: {}, probing: false,
    rtcRetries: 0, recoveringIce: false, confirmingTimeout: false,
    lastPongAt: undefined, lastRtcMs: undefined, rtcScope: undefined, rtcIssue: undefined,
  };
}

export class ConnectionManager {
  private state = initialState();
  private media = new MediaTransport();
  private history = new RouteHistory();
  private network = networkKind();
  private config?: WebRoutingDto;
  private generation = 0;
  private rtcFailures = 0;
  private uploadCooldown = new Map<string, number>();
  private heartbeat?: Promise<number | null>;
  private heartbeatEpoch = 0;
  private readonly listeners = new Set<() => void>();
  private readonly cooldown = new Map<Route, number>();
  private webrtcTransport: WebRtcTransportLike | null = null;

  constructor(
    private readonly request: RequestFn = (path, init) => fetch(path, init),
    private readonly createWebRtcTransport: () => WebRtcTransportLike = () => new BrowserWebRtcTransport(),
    private readonly authHeadersProvider: () => Record<string, string> = getAuthHeaders,
  ) {}

  snapshot = () => this.state;

  rtcHistory() {
    return this.history.summary(!!this.config?.webrtc?.turnEnabled);
  }

  async rtcDiagnostics() {
    const rtc = this.webrtcTransport;
    const summary = await rtc?.diagnostics?.();
    return rtc === this.webrtcTransport ? summary : undefined;
  }

  origin = (): string => {
    const { active, latency } = this.state;
    if (active !== "webrtc") return this.originFor(active);
    if (latency.lan != null) return this.originFor("lan");
    return this.originFor(fastestOverlay(latency) ?? "entry");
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
    return route === "webrtc" || route === "entry" ? "" : this.config?.origins[route] ?? "";
  }

  private originLabel(origin: string) {
    return routeLabels[directRoutes.find(key => origin && this.originFor(key) === origin) ?? "entry"];
  }

  private update(change: Partial<ConnectionState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private invalidateHeartbeat() {
    this.heartbeatEpoch++;
    this.heartbeat = undefined;
  }

  private closeRtc() {
    this.invalidateHeartbeat();
    const previous = this.webrtcTransport;
    this.webrtcTransport = null;
    previous?.close();
  }

  private retryRtcAt() {
    const delay = Math.min(30_000, 2_000 * 2 ** Math.min(this.rtcFailures++, 4));
    return Date.now() + delay;
  }

  // Only accept fresh, authenticated same-origin bootstrap data. Never use localStorage or URL params.
  configure(config?: WebRoutingDto) {
    // A late sidecar health check can enable WebRTC without a gateway restart.
    if (this.config?.instance === config?.instance &&
        directRoutes.every(key => this.config?.origins[key] === config?.origins[key]) &&
        this.config?.webrtc?.enabled === config?.webrtc?.enabled &&
        this.config?.webrtc?.turnEnabled === config?.webrtc?.turnEnabled) return;
    this.generation++;
    this.cooldown.clear();
    this.uploadCooldown.clear();
    this.rtcFailures = 0;
    this.closeRtc();
    this.history = new RouteHistory();
    this.network = networkKind();
    this.config = config;
    this.media = new MediaTransport();
    const latency: Latencies = {};
    if (config) {
      latency.entry = null;
      for (const key of directRoutes) {
        const origin = config.origins[key];
        if (!origin) continue;
        try {
          const url = new URL(origin);
          if (url.protocol === "https:" && url.origin === origin) latency[key] = null;
        } catch {
          /* Ignore malformed endpoints from incompatible servers. */
        }
      }
      if (config.webrtc?.enabled && (config.webrtc.iceServers?.length > 0 || config.webrtc.turnEnabled)) {
        latency.webrtc = null;
      }
    }
    this.update({ ...initialState(), latency, rtcRetryAt: undefined });
  }

  prefer(preference: Preference) {
    if (preference !== "auto" && !(preference in this.state.latency)) return;
    this.update({ preference, active: selectRoute(this.state.latency, this.state.active, preference) });
    if (preference !== "entry") return this.probe(true);
  }

  private async measure(route: Exclude<Route, "webrtc">, instance: string, generation: number, manual: boolean) {
    const started = performance.now();
    let rtt: number | null = null;
    const timeout = this.history.probeMs(route);
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), manual ? Math.max(2_500, timeout) : timeout);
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
      rtt = elapsed;
      return rtt;
    } catch {
      return null;
    } finally {
      clearTimeout(deadline);
      if (generation === this.generation) {
        this.history.recordProbe(route, rtt, performance.now() - started, abort.signal.aborted);
      }
    }
  }

  private recordPong({ ms, scope }: IcePong) {
    this.history.record("webrtc", ms);
    this.update({
      lastPongAt: Date.now(), lastRtcMs: ms, rtcScope: scope, confirmingTimeout: false,
      ...(this.state.confirmingTimeout ? { rtcIssue: "心跳复核正常，已保留 WebRTC 连接" } : {}),
      latency: { ...this.state.latency, webrtc: ms },
    });
  }

  // Share one check between foreground events, route measurements and the idle timer.
  keepAlive(): Promise<number | null> {
    if (this.heartbeat) return this.heartbeat;
    const rtc = this.webrtcTransport;
    const instance = this.config?.instance;
    const epoch = this.heartbeatEpoch;
    if (!rtc || !instance || this.state.recoveringIce) return Promise.resolve(null);
    const stale = () => epoch !== this.heartbeatEpoch || rtc !== this.webrtcTransport;
    const check = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const timeout = this.history.heartbeatMs();
          const pong = await rtc.ping(instance, attempt ? Math.max(2_500, timeout) : timeout);
          if (stale()) return null;
          this.history.recordHeartbeat(attempt ? "recovered" : "passed");
          this.recordPong(pong);
          return pong.ms;
        } catch (error) {
          if (stale()) return null;
          if (!rtc.isOpen() || !(error instanceof Error && error.message === "WebRTC ping timeout")) {
            this.history.recordHeartbeat("failed");
            this.failed("webrtc", "WebRTC 通道不可用");
            return null;
          }
          if (!attempt) this.update({ confirmingTimeout: true });
        }
      }
      this.history.recordHeartbeat("failed");
      this.failed("webrtc", "连续两次心跳超时");
      return null;
    };
    const pending = check().finally(() => {
      if (this.heartbeat === pending) this.heartbeat = undefined;
    });
    this.heartbeat = pending;
    return pending;
  }

  private async recoverIce(rtc: WebRtcTransportLike) {
    if (rtc !== this.webrtcTransport || this.state.recoveringIce) return;
    if (!rtc.restartIce || !rtc.isOpen()) {
      this.failed("webrtc", "ICE 连接中断");
      return;
    }
    this.generation++;
    // ICE restart reuses the transport. A pre-restart ping may finish after recovery.
    this.invalidateHeartbeat();
    this.update({ recoveringIce: true, rtcScope: undefined, confirmingTimeout: false, probing: false, rtcIssue: "ICE 连接中断" });
    try {
      const pong = await rtc.restartIce();
      if (rtc !== this.webrtcTransport) return;
      this.recordPong(pong);
      this.update({ recoveringIce: false, rtcIssue: "ICE 已恢复" });
    } catch {
      if (rtc === this.webrtcTransport) this.failed("webrtc", "ICE 重启失败");
    }
  }

  resume(reconnected = false) {
    const network = networkKind();
    if (network !== this.network || reconnected) {
      this.network = network;
      this.invalidateHeartbeat();
      this.history = new RouteHistory();
      this.cooldown.clear();
      this.rtcFailures = 0;
      this.generation++;
      this.update({
        probing: false, rtcRetryAt: undefined, confirmingTimeout: false,
        lastPongAt: undefined, lastRtcMs: undefined, rtcScope: undefined, rtcIssue: undefined, rtcRetries: 0,
      });
    }
    if (this.state.preference === "entry") return;
    return this.probe(false, true);
  }

  async probe(manual = false, resumed = false) {
    if (!this.config || this.state.probing || this.state.recoveringIce || (!manual && this.state.preference === "entry")) return;
    const generation = ++this.generation;
    const { instance } = this.config;
    const latency: Latencies = {};
    this.update({ probing: true });

    await Promise.all(
      (["entry", ...directRoutes] as const).map(async (route) => {
        if (!(route in this.state.latency)) return;
        latency[route] =
          !manual && (this.cooldown.get(route) ?? 0) > Date.now()
            ? null
            : await this.measure(route, instance, generation, manual);
      }),
    );
    if (generation !== this.generation) return;

    let rtcRetryAt = this.state.rtcRetryAt;
    if ("webrtc" in this.state.latency) {
      const inCooldown = !manual && !resumed && (rtcRetryAt ?? 0) > Date.now();
      // When LAN is already reachable in auto mode, avoid unnecessary ICE setup.
      const skipNewWebRtcForLan =
        latency.lan != null &&
        !manual &&
        this.state.preference === "auto" &&
        !this.webrtcTransport?.isOpen();

      if (inCooldown || skipNewWebRtcForLan) {
        latency.webrtc = null;
      } else {
        let candidate: WebRtcTransportLike | undefined;
        try {
          if (!this.webrtcTransport || !this.webrtcTransport.isOpen()) {
            const intermediateLatency = { ...this.state.latency, ...latency };
            this.update({
              rtcRetries: this.state.rtcRetries + (rtcRetryAt ? 1 : 0),
              latency: intermediateLatency,
              active: selectRoute(intermediateLatency, this.state.active, this.state.preference),
            });
            const transport = this.createWebRtcTransport();
            candidate = transport;
            const started = performance.now();
            const budget = this.history.handshakeMs(!!this.config.webrtc!.turnEnabled);
            await transport.connect(
              this.config.webrtc!.iceServers,
              instance,
              this.authHeadersProvider,
              (reason) => {
                if (this.webrtcTransport !== transport) return;
                this.failed("webrtc", reason?.startsWith("ICE") ? "ICE 连接失效" : "数据通道关闭");
              },
              () => void this.recoverIce(transport),
              this.config.webrtc!.turnEnabled,
              manual || resumed ? Math.max(12_000, budget) : budget,
            );
            if (generation !== this.generation) {
              transport.close();
              return;
            }
            this.closeRtc();
            this.webrtcTransport = transport;
            const sample = this.history.recordHandshake(Math.round(performance.now() - started));
            // Keep path identification off the critical path. Missing stats
            // count as unknown and never as a direct connection.
            void this.rtcDiagnostics().then(stats => { sample.path = icePath(stats); }).catch(() => undefined);
            this.uploadCooldown.delete("webrtc");
            this.update({ rtcIssue: undefined });
          }
          latency.webrtc = await this.keepAlive();
          if (generation !== this.generation) return;
          this.rtcFailures = 0;
          rtcRetryAt = undefined;
        } catch (error) {
          if (generation !== this.generation) {
            if (candidate !== this.webrtcTransport) candidate?.close();
            return;
          }
          if (candidate !== this.webrtcTransport) candidate?.close();
          if (candidate && candidate !== this.webrtcTransport) {
            this.history.recordHandshake(null, error instanceof Error && error.message === "WebRTC connect timeout");
            this.history.record("webrtc", null);
          }
          this.closeRtc();
          rtcRetryAt = this.retryRtcAt();
          this.update({ rtcIssue: handshakeIssue(error), confirmingTimeout: false });
          latency.webrtc = null;
        }
      }
    }

    if (generation !== this.generation) return;
    // A user-requested retest or foreground recovery should get a fresh
    // decision, not a penalty from the connection that just dropped.
    const scores = !manual && !resumed && this.state.preference === "auto" ? this.history.scores(latency) : latency;
    const nextActive = selectRoute(scores, this.state.active, this.state.preference);
    if (nextActive === "lan" && this.state.preference === "auto") {
      this.closeRtc();
      rtcRetryAt = undefined;
      if ("webrtc" in latency) latency.webrtc = null;
    }
    this.update({
      rtcRetryAt,
      latency,
      probing: false,
      active: nextActive,
      rtcScope: latency.webrtc == null ? undefined : this.state.rtcScope,
    });
  }

  failed(routeKeyOrOrigin: string, reason = "实时连接中断") {
    if (!routeKeyOrOrigin) return;
    if (routeKeyOrOrigin === "webrtc") {
      if (!this.webrtcTransport) return;
      this.history.record("webrtc", null);
      this.generation++;
      this.closeRtc();
      const nextLatency = { ...this.state.latency, webrtc: null };
      const fallback = this.state.active === "webrtc"
        ? selectRoute(nextLatency, "entry", this.state.preference)
        : this.state.active;
      this.update({
        active: fallback, probing: false, latency: nextLatency, rtcRetryAt: this.retryRtcAt(),
        rtcScope: undefined, rtcIssue: reason, confirmingTimeout: false, recoveringIce: false,
      });
      return;
    }

    const failedHttpRoute = directRoutes.find(
      (route) => this.originFor(route) === routeKeyOrOrigin,
    );
    if (!failedHttpRoute) return;
    if (failedHttpRoute !== this.state.active && routeKeyOrOrigin !== this.origin()) return;

    this.generation++;
    this.history.record(failedHttpRoute, null);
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

  // Native Telegram downloads require HTTPS. Verify that the selected HTTPS
  // origin also proxies /dl/ before handing it to the OS download prompt.
  async nativeDownload(path: string, size: number, signal: AbortSignal) {
    if (signal.aborted) throw signal.reason;
    if (!/^\/dl\/[a-f0-9]{48}\/[^/?#]+$/i.test(path)) throw new Error("下载地址无效");
    const origin = this.origin();
    const entry = { url: path, route: "公网入口" };
    if (!origin) return entry;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 3000);
    try {
      const res = await this.request(origin + path, {
        method: "HEAD", credentials: "omit", redirect: "error", cache: "no-store",
        referrerPolicy: "no-referrer", signal: controller.signal,
      });
      if (signal.aborted) throw signal.reason;
      if ([401, 403].includes(res.status)) throw new Error("下载权限不足");
      if (res.ok && res.headers.get("x-download-size") === String(size) && origin === this.origin()) {
        return { url: origin + path, route: this.originLabel(origin) };
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (!(error instanceof TypeError) && !controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
    return entry;
  }

  async readMedia(path: string, signal: AbortSignal, expected?: number) {
    if (!/^\/api\/(?:sessions\/[^/?#]+\/file\/raw\?|downloads\/[a-z0-9]+\?part=)/i.test(path)) {
      throw new Error("无效的媒体路径");
    }
    const { active, preference, latency } = this.state;
    const pool: Route[] = [active, "lan", "webrtc", ...overlays, "entry"];
    const routes = [...new Set(pool)].filter((route) => route === "entry" ||
      (preference !== "entry" && latency[route] != null &&
        (route === "webrtc" ? this.webrtcTransport?.isOpen() : !!this.originFor(route))));
    const media = this.media;
    return media.read(media.rank(routes, preference === "auto"), async (route, requestSignal) => {
      if (media !== this.media) throw new Error("会话连接已切换");
      const init: RequestInit = {
        headers: this.authHeadersProvider(), signal: requestSignal, redirect: "error",
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      };
      if (route === "webrtc") {
        if (!this.webrtcTransport?.isOpen()) throw new Error("WebRTC 已断开");
        return this.webrtcTransport.fetchApi(path, init);
      }
      return this.request(this.originFor(route) + path, init);
    }, signal, expected);
  }

  private uploadTarget() {
    const available = (key: string) => (this.uploadCooldown.get(key) ?? 0) <= Date.now();
    if (this.state.active === "webrtc" && !this.state.recoveringIce &&
        this.webrtcTransport?.isOpen() && this.webrtcTransport.canUpload?.() !== false && available("webrtc")) return "webrtc";
    return this.uploadOrigin();
  }

  uploadOrigin() {
    const origin = this.origin();
    return (this.uploadCooldown.get(origin) ?? 0) <= Date.now() ? origin : "";
  }

  coolUpload(target: string) {
    if (target) this.uploadCooldown.set(target, Date.now() + 30_000);
  }

  uploadRoute(resumable: boolean) {
    const target = resumable ? this.uploadTarget() : this.uploadOrigin();
    if (target === "webrtc") return "WebRTC";
    if (!target) return "公网";
    return this.originLabel(target);
  }

  // A stalled upload must not close a working chat. Only the uploader can
  // decide to reconcile an uncertain receipt; never resend the POST here.
  private async sendUpload(path: string, init: RequestInit) {
    const target = this.uploadTarget();
    const rtc = this.webrtcTransport;
    const cool = () => {
      if (target && (target !== "webrtc" || rtc === this.webrtcTransport)) {
        this.coolUpload(target);
      }
    };
    try {
      const response = target === "webrtc" && rtc
        ? await rtc.fetchApi(path, init)
        : await this.request(target + path, { ...init, redirect: "error", credentials: "omit" });
      if ([408, 502, 503, 504].includes(response.status)) cool();
      return response;
    } catch (error) {
      if (!init.signal?.aborted || init.signal.reason?.name === "TimeoutError") cool();
      throw error;
    }
  }

  async fetchApi(path: string, init: RequestInit = {}) {
    if (init.method === "POST" && /^\/api\/sessions\/[^/?]+\/uploads\//.test(path)) {
      return this.sendUpload(path, init);
    }
    if (path.startsWith("/api/bootstrap") || path.startsWith("/api/rtc/")) {
      return this.request(path, { ...init, redirect: "error" });
    }
    // The WebRTC relay times out after 30s. Compaction waits for a terminal event and must never be replayed.
    if (this.state.active === "webrtc" && init.method === "POST" && /^\/api\/sessions\/[^/?]+\/compact$/.test(path)) {
      return this.request(path, { ...init, redirect: "error" });
    }
    const readOnly = (init.method ?? "GET") === "GET" && !path.includes("connect=1");

    const rtc = this.webrtcTransport;
    if (this.state.active === "webrtc" && rtc?.isOpen()) {
      try {
        const response = await rtc.fetchApi(path, init);
        if (![502, 503, 504].includes(response.status)) return response;
        if (rtc === this.webrtcTransport) this.failed("webrtc", "直连接口请求失败");
        if (!readOnly) return response;
      } catch (err) {
        if (init.signal?.aborted) throw err;
        if (rtc === this.webrtcTransport) this.failed("webrtc", "直连接口请求失败");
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
