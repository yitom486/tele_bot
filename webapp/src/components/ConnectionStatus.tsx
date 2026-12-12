import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, RefreshCw, Wifi, WifiOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import type { AppVersion } from "@/hooks/use-app-version";
import { connection, type Preference } from "@/lib/connection";

const labels = {
  auto: "自动优选",
  lan: "局域网",
  webrtc: "WebRTC",
  tailscale: "Tailscale",
  entry: "公网入口",
};
const options: Preference[] = ["auto", "lan", "webrtc", "tailscale", "entry"];

function RetryTime({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span>{Math.max(0, Math.ceil((at - now) / 1000))} 秒后重试</span>;
}

export function ConnectionStatus({ connected, version }: { connected: boolean; version: AppVersion }) {
  const state = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const { active, preference, probing, latency, rtcRetryAt } = state;
  const autoRetry = preference === "auto" || preference === "webrtc";
  const enabled = "entry" in latency;
  useEffect(() => {
    if (!enabled) return;
    const probe = () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) void connection.probe();
    };
    const resume = () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) void connection.resume();
    };
    const network = "connection" in navigator && navigator.connection instanceof EventTarget
      ? navigator.connection : null;
    probe();
    const timer = window.setInterval(probe, 60_000);
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine !== false &&
          connection.snapshot().active === "webrtc") void connection.keepAlive();
    }, 10_000);
    network?.addEventListener("change", resume);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(heartbeat);
      network?.removeEventListener("change", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [enabled]);

  useEffect(() => {
    if (!rtcRetryAt || probing || !autoRetry) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) void connection.probe();
    }, Math.max(0, rtcRetryAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [rtcRetryAt, probing, autoRetry]);

  const icon = connected ? <Wifi className="size-3" /> : <WifiOff className="size-3" />;
  const style = connected ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400" : "text-muted-foreground";
  if (!enabled && !version.current) {
    return <Badge variant="outline" className={`text-[10px] ${style}`}>{icon}{connected ? "实时" : "重连中"}</Badge>;
  }
  const ms = latency[active];
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="outline" size="xs" className={style} aria-label="网络连接与选路" />}>
        {icon}
        <span className="hidden sm:inline">{connected ? labels[active] : "重连中"}</span>
        <span className="tabular-nums">{connected ? (ms != null ? `${ms} ms` : "实时") : "…"}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-w-[calc(100vw-2rem)]">
        <div className="flex items-center justify-between">
          <PopoverTitle>网络连接</PopoverTitle>
          {enabled && <Button variant="ghost" size="xs" disabled={probing || state.recoveringIce} onClick={() => void connection.probe(true)}>
            <RefreshCw className={probing ? "animate-spin" : ""} />{probing ? "测速中" : "重新测速"}
          </Button>}
        </div>
        {enabled && <div className="space-y-1">
          {options.map((key) => {
            if (key !== "auto" && !(key in latency)) return null;
            const time = key === "auto" ? undefined : latency[key];
            return (
              <Button
                key={key} size="sm" variant={preference === key ? "secondary" : "ghost"}
                className="w-full justify-start" aria-pressed={key === preference}
                onClick={() => connection.prefer(key)}
              >
                <Check className={preference === key ? "" : "invisible"} />
                {labels[key]}
                {key === active && <span className="text-xs text-primary">当前</span>}
                <span className="ml-auto tabular-nums text-xs text-muted-foreground">
                  {key === "webrtc" && state.recoveringIce ? "正在重启 ICE"
                    : key === "webrtc" && state.confirmingTimeout ? "心跳复核中"
                    : time != null ? `${time} ms` : key === "auto" ? "" : probing ? "检测中"
                    : key === "webrtc" && rtcRetryAt && autoRetry ? <RetryTime at={rtcRetryAt} /> : "不可达"}
                </span>
              </Button>
            );
          })}
        </div>}
        {"webrtc" in latency && (
          <div className="space-y-1 border-t pt-2 text-xs text-muted-foreground">
            <div className="flex justify-between">
              <span>WebRTC 最近心跳</span>
              <span className="tabular-nums">{state.lastPongAt
                ? `${new Date(state.lastPongAt).toLocaleTimeString()} · ${state.lastRtcMs} ms` : "暂无"}</span>
            </div>
            <div className="flex justify-between">
              <span>重连尝试次数</span><span>{state.rtcRetries}</span>
            </div>
            {state.rtcIssue && <div>最近事件 · {state.rtcIssue}</div>}
          </div>
        )}
        {enabled && <p className="text-xs leading-relaxed text-muted-foreground">
          优先局域网，其余线路按延迟优选。断线后自动回退。
          {active === "tailscale" && "Tailscale 可能使用中继。"}
        </p>}
        {version.current && (
          <div className="flex items-center justify-between gap-2 border-t pt-2 text-xs">
            <div className="text-muted-foreground">
              <div>当前版本 <code>{version.current.slice(0, 8)}</code></div>
              {version.update ? <div className="text-primary">新版 <code>{version.update.slice(0, 8)}</code></div>
                : version.failed ? "暂时无法检查更新" : version.checking ? "正在检查" : "已是最新版本"}
            </div>
            {version.update
              ? <Button size="xs" onClick={() => window.location.reload()}>立即刷新</Button>
              : <Button size="xs" variant="outline" disabled={version.checking} onClick={version.check}>检查更新</Button>}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
