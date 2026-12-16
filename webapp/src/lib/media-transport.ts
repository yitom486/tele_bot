import type { Route } from "./connection";

const labels = { lan: "局域网", webrtc: "WebRTC", tailscale: "Tailscale", entry: "公网入口" };
export interface MediaRead {
  blob: Blob;
  route: Route;
  elapsedMs: number;
  attempts: Route[];
}

export function transferLabel(read: Pick<MediaRead, "attempts" | "elapsedMs">) {
  return read.attempts.map((route) => labels[route]).join(" → ") + " · " + read.elapsedMs + " ms";
}

export class MediaReadError extends Error {
  constructor(
    readonly status: number,
    readonly route: Route,
    readonly attempts: Route[],
    readonly elapsedMs: number,
    reason: string,
  ) {
    super(transferLabel({ attempts, elapsedMs }) + " · " + reason);
  }
}

type FetchRoute = (route: Route, signal: AbortSignal) => Promise<Response>;
type Sample = { at: number; speed?: number; failed: boolean };

/** Per-instance, short-lived transfer history. A slow image must not tear down the chat socket. */
export class MediaTransport {
  private samples = new Map<Route, Sample>();

  rank(routes: Route[], automatic: boolean) {
    if (!automatic) return routes;
    const sample = (route: Route) => {
      const s = this.samples.get(route);
      return s && performance.now() - s.at < 60_000 ? s : undefined;
    };
    return routes.slice().sort((a, b) => {
      const x = sample(a), y = sample(b);
      if (!!x?.failed !== !!y?.failed) return x?.failed ? 1 : -1;
      if (a === "lan" || b === "lan") return Number(b === "lan") - Number(a === "lan");
      if (x?.speed && y?.speed && Math.max(x.speed, y.speed) > Math.min(x.speed, y.speed) * 1.35) {
        return y.speed - x.speed;
      }
      return 0;
    });
  }

  async read(routes: Route[], fetchRoute: FetchRoute, signal: AbortSignal, expected?: number): Promise<MediaRead> {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const attempts: Route[] = [];
    for (const route of routes) {
      if (signal.aborted) throw signal.reason;
      attempts.push(route);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      const last = attempts.length === routes.length;
      const timer = setTimeout(abort, last ? 30_000 : 12_000);
      const before = performance.now();
      let status = 0;
      try {
        const res = await fetchRoute(route, controller.signal);
        if (!res.ok) {
          status = res.status;
          const reason = status === 403 ? "没有访问权限" : status === 401 ? "请重新登录"
            : status === 404 ? "文件不可用" : status === 422 ? "无法生成缩略图" : "请求失败";
          await res.body?.cancel().catch(() => {});
          throw new MediaReadError(status, route, attempts, elapsed(), reason + "（HTTP " + status + "）");
        }
        const blob = await res.blob();
        if (signal.aborted) throw signal.reason;
        if (controller.signal.aborted) throw controller.signal.reason;
        if (expected !== undefined && (blob.size !== expected || blob.type.split(";")[0] !== "application/octet-stream")) {
          throw new MediaReadError(0, route, attempts, elapsed(), "分块长度或类型不符");
        }
        const speed = blob.size >= 16 * 1024 ? blob.size / Math.max(1, performance.now() - before)
          : this.samples.get(route)?.speed;
        this.samples.set(route, { at: performance.now(), failed: false, speed });
        return { blob, route, elapsedMs: elapsed(), attempts };
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (status && ![502, 503, 504].includes(status)) throw error;
        this.samples.set(route, { at: performance.now(), failed: true });
        if (last) {
          if (error instanceof MediaReadError) throw error;
          throw new MediaReadError(0, route, attempts, elapsed(), controller.signal.aborted ? "请求超时" : "网络读取失败");
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    }
    throw new Error("没有可用的媒体线路");
  }
}
