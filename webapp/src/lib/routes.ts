import type { WebRoutingDto } from "@shared/contracts";

export const ROUTE_PROBE_PATH = "/api/route-probe";
export const overlays = ["tailscale", "easytier"] as const;
export const directRoutes = ["lan", ...overlays] as const;
export type Route = "entry" | "webrtc" | keyof WebRoutingDto["origins"];
export const routeLabels: Record<Route, string> = {
  lan: "局域网", webrtc: "WebRTC", tailscale: "Tailscale", easytier: "EasyTier", entry: "公网入口",
};
