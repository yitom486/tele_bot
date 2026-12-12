import { useEffect, useSyncExternalStore } from "react";
import { Check, RefreshCw, Wifi, WifiOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { connection, type Preference } from "@/lib/connection";

const labels = {
  auto: "自动优选",
  lan: "局域网",
  webrtc: "WebRTC",
  tailscale: "Tailscale",
  entry: "公网入口",
};
const options: Preference[] = ["auto", "lan", "webrtc", "tailscale", "entry"];

export function ConnectionStatus({ connected }: { connected: boolean }) {
  const { active, preference, probing, latency } = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const enabled = "entry" in latency;
  useEffect(() => {
    if (!enabled) return;
    const probe = () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) void connection.probe();
    };
    const network = "connection" in navigator && navigator.connection instanceof EventTarget
      ? navigator.connection : null;
    probe();
    const timer = window.setInterval(probe, 60_000);
    network?.addEventListener("change", probe);
    window.addEventListener("online", probe);
    document.addEventListener("visibilitychange", probe);
    return () => {
      window.clearInterval(timer);
      network?.removeEventListener("change", probe);
      window.removeEventListener("online", probe);
      document.removeEventListener("visibilitychange", probe);
    };
  }, [enabled]);

  const icon = connected ? <Wifi className="size-3" /> : <WifiOff className="size-3" />;
  const style = connected ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400" : "text-muted-foreground";
  if (!enabled) {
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
          <Button variant="ghost" size="xs" disabled={probing} onClick={() => void connection.probe(true)}>
            <RefreshCw className={probing ? "animate-spin" : ""} />{probing ? "测速中" : "重新测速"}
          </Button>
        </div>
        <div className="space-y-1">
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
                  {time != null ? `${time} ms` : key === "auto" ? "" : probing ? "检测中" : "不可达"}
                </span>
              </Button>
            );
          })}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          自动优先级：局域网 &gt; WebRTC &gt; Tailscale &gt; 公网入口。首选线路不可用时自动回退。
          {active === "tailscale" && "Tailscale 可能使用中继。"}
        </p>
      </PopoverContent>
    </Popover>
  );
}
