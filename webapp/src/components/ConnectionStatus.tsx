import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { Check, ChevronDown, Copy, RefreshCw, Wifi, WifiOff, X } from "lucide-react";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { resolveIceScope, type IceDiagnostics } from "@/lib/webrtc-transport";
import type { AppVersion } from "@/hooks/use-app-version";
import { connection, type Preference } from "@/lib/connection";

import { copyTextToClipboard } from "@/lib/markdown-to-plain";
import { formatRtcEvent } from "@/lib/rtc-journal";
import { overlays, routeLabels } from "@/lib/routes";

const labels = { auto: "自动优选", ...routeLabels };
const options: Preference[] = ["auto", "lan", "webrtc", ...overlays, "entry"];
const paths = {
  lan: { short: "局域网", label: "局域网直连", hint: "对端地址与主机物理网卡在同一网段。" },
  public: { short: "公网 P2P", label: "公网 P2P", hint: "对端使用公网地址，实际经过的网络仍可能受 VPN 或路由器影响。" },
  relay: { short: "TURN", label: "TURN 中继", hint: "数据经过 TURN 服务器转发。" },
  direct: { short: "P2P", label: "P2P 直连", hint: "已确认直连，暂时无法区分局域网和公网。" },
  unknown: { short: "RTC", label: "路径待确认", hint: "暂无足够的连接信息，等待下一次心跳。" },
};

function traffic(bytes?: number) {
  if (bytes == null) return "—";
  const units = ["B", "KiB", "MiB", "GiB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return bytes.toFixed(index && bytes < 100 ? 1 : 0) + " " + units[index];
}

function RetryTime({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (now >= at) return <span>{navigator.onLine === false ? "等待网络恢复" : "等待重试"}</span>;
  return <span>{Math.ceil((at - now) / 1000)} 秒后重试</span>;
}

function RtcTimeline({ version }: { version: string | null }) {
  const [rows, setRows] = useState(() => connection.rtcLog.entries());
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    const timer = window.setInterval(() => setRows(connection.rtcLog.entries()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 2000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    const { active, latency } = connection.snapshot();
    const history = connection.rtcHistory();
    const lines = [
      "WebRTC 诊断 · " + (version ?? "开发版") + " · " + labels[active],
      options.flatMap(key => key === "auto" || !(key in latency) ? [] :
        [labels[key] + " " + (latency[key] == null ? "无测量值" : latency[key] + " ms")]).join(" · "),
      "建连 " + history.successes + "/" + history.attempts + " · 心跳 " + history.heartbeat.passed + "/" + history.heartbeat.checks,
      ...connection.rtcLog.entries().map(row => new Date(row.at).toISOString() + " " + formatRtcEvent(row)),
    ];
    const ok = await copyTextToClipboard(lines.join("\n"));
    setFeedback(ok ? "已复制" : "复制失败");
  }

  return (
    <div className="space-y-1 border-t pt-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">连接记录 · 近 15 分钟</span>
        <Button size="xs" variant="outline" onClick={copy} disabled={!rows.length}>
          <Copy className="size-3" />{feedback || "复制诊断"}
        </Button>
      </div>
      <ol className="max-h-32 space-y-1 overflow-y-auto tabular-nums">
        {rows.slice().reverse().map((row, i) => (
          <li className="flex gap-2" key={i}>
            <time className="shrink-0 text-muted-foreground">{new Date(row.at).toTimeString().slice(0, 8)}</time>
            <span>{formatRtcEvent(row)}</span>
          </li>
        ))}
      </ol>
      <p className="text-muted-foreground">{rows.length ? "仅保留在当前页面，最多 64 条。" : "暂无连接记录"}</p>
    </div>
  );
}

export function ConnectionStatus({ connected, version }: { connected: boolean; version: AppVersion }) {
  const state = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const { active, preference, probing, latency, rtcRetryAt, rtcVerifyAt } = state;
  const [open, setOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rtc, setRtc] = useState<IceDiagnostics>();
  const hasRtc = latency.webrtc != null;
  const history = open && detailsOpen ? connection.rtcHistory() : undefined;
  const heartbeatStats = history?.heartbeat;
  useEffect(() => {
    if (!open || !hasRtc) {
      setRtc(undefined);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (document.visibilityState === "visible") {
        const summary = await connection.rtcDiagnostics().catch(() => undefined);
        if (!cancelled) setRtc(summary);
      }
      if (!cancelled && detailsOpen) timer = window.setTimeout(refresh, 3000);
    };
    void refresh();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, detailsOpen, hasRtc, state.recoveringIce, state.rtcRetries]);
  const scope = state.recoveringIce ? "unknown" : resolveIceScope(state.rtcScope, rtc?.localType, rtc?.remoteType);
  const path = paths[scope];
  const autoRetry = preference === "auto" || preference === "webrtc";
  const enabled = "entry" in latency;
  // A WebView may keep reporting offline after the chat socket reconnects.
  const canProbe = useEffectEvent(() =>
    document.visibilityState === "visible" && (navigator.onLine !== false || connected));
  useEffect(() => {
    if (!enabled) return;
    const probe = () => {
      if (canProbe()) void connection.probe();
    };
    const resume = (event: Event) => {
      if (canProbe()) void connection.resume(event.type === "online");
    };
    const network = "connection" in navigator && navigator.connection instanceof EventTarget
      ? navigator.connection : null;
    probe();
    const timer = window.setInterval(probe, 60_000);
    const heartbeat = window.setInterval(() => {
      if (canProbe() && connection.snapshot().active === "webrtc") void connection.keepAlive();
    }, 10_000);
    network?.addEventListener("change", resume);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("tele-bot:activated", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(heartbeat);
      network?.removeEventListener("change", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("tele-bot:activated", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [enabled]);

  useEffect(() => {
    const at = rtcVerifyAt ?? rtcRetryAt;
    if (!at || probing || !autoRetry || state.recoveringIce) return;
    // The entry socket may already be live while the WebView still reports offline.
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return connection.rtcLog.record("deferred");
      if (!connected && navigator.onLine === false) return connection.rtcLog.record("offline");
      if (!rtcVerifyAt) connection.rtcLog.record(navigator.onLine === false ? "socketOnline" : "retrying");
      void connection.probe();
    }, Math.max(0, at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [rtcRetryAt, rtcVerifyAt, probing, autoRetry, connected, state.recoveringIce]);

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setDetailsOpen(false);
  }

  const icon = connected ? <Wifi className="size-3" /> : <WifiOff className="size-3" />;
  const style = connected ? "border-border bg-secondary text-secondary-foreground" : "text-muted-foreground";
  if (!enabled && !version.current) {
    return <Badge variant="outline" className={`text-xs ${style}`}>{icon}{connected ? "实时" : "重连中"}</Badge>;
  }
  const ms = latency[active];
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger render={<Button variant="outline" size="xs" className={style} aria-label="网络连接与选路" />}>
        {icon}
        <span>{!connected ? "重连中" : active === "webrtc" ? path.short : labels[active]}</span>
        <span className="tabular-nums">{connected ? (ms != null ? `${ms} ms` : "实时") : "…"}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-(--available-height) w-80 max-w-[calc(100vw-2rem)] gap-3 overflow-y-auto overscroll-contain p-4 motion-reduce:animate-none motion-reduce:duration-0">
        <div className="sticky -top-4 z-10 -mx-4 -mt-4 flex items-center gap-1 bg-popover px-4 pt-3 pb-1">
          <PopoverTitle className="mr-auto text-base font-semibold">网络连接</PopoverTitle>
          {enabled && (
            <Button variant="ghost" size="sm" disabled={probing || state.recoveringIce} onClick={() => void connection.probe(true)}>
              <RefreshCw className={probing ? "motion-safe:animate-spin" : ""} />{probing ? "测速中" : "重新测速"}
            </Button>
          )}
          <Button variant="ghost" size="icon" aria-label="关闭网络面板" title="关闭网络面板" onClick={() => changeOpen(false)}>
            <X className="size-4" />
          </Button>
        </div>
        {enabled && <div className="space-y-1">
          {options.map((key) => {
            if (key !== "auto" && !(key in latency)) return null;
            const time = key === "auto" ? undefined : latency[key];
            return (
              <Button
                key={key} size="sm" variant={preference === key ? "secondary" : "ghost"}
                className="h-8 w-full justify-start gap-2" aria-pressed={key === preference}
                onClick={() => connection.prefer(key)}
              >
                <Check className={preference === key ? "" : "invisible"} />
                {labels[key]}
                {key === active && <span className="text-xs text-foreground">当前</span>}
                <span className="ml-auto tabular-nums text-xs text-muted-foreground">
                  {key === "webrtc" && state.recoveringIce ? "正在重启 ICE"
                    : key === "webrtc" && state.confirmingTimeout ? "心跳复核中"
                    : key === "webrtc" && rtcVerifyAt ? "稳定性复测中"
                    : time != null ? `${time} ms` : key === "auto" ? "" : probing ? "检测中"
                    : key === "webrtc" && rtcRetryAt && autoRetry ? <RetryTime at={rtcRetryAt} /> : "不可达"}
                </span>
              </Button>
            );
          })}
        </div>}
        {"webrtc" in latency && (
          <>
            <Separator />
            <section aria-label="WebRTC 诊断" className="space-y-2">
              <CollapsibleRoot open={detailsOpen} onOpenChange={setDetailsOpen}>
                <CollapsibleTrigger
                  className="flex min-h-9 w-full items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={detailsOpen ? "收起详情" : "展开详情"}
                >
                  <span className="font-medium">WebRTC 诊断</span>
                  {hasRtc && <Badge variant="secondary">{path.label}</Badge>}
                  <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-primary">
                    {detailsOpen ? "收起详情" : "展开详情"}
                    <ChevronDown className={detailsOpen ? "size-3.5 rotate-180" : "size-3.5"} />
                  </span>
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-2 pt-2">
                  {hasRtc && <p className="text-xs text-muted-foreground">{path.hint}</p>}
                  {rtc && hasRtc && (
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs tabular-nums">
                      {[
                        ["握手耗时", rtc.handshakeMs == null ? "—" : rtc.handshakeMs + " ms"],
                        ["ICE 往返延迟", rtc.rttMs == null ? "—" : rtc.rttMs + " ms"],
                        ["已发送", traffic(rtc.bytesSent)],
                        ["已接收", traffic(rtc.bytesReceived)],
                      ].map(([label, value]) => (
                        <div key={label}>
                          <dt className="text-muted-foreground">{label}</dt>
                          <dd className="text-sm font-medium">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <dl className="space-y-1 text-xs tabular-nums">
                    {rtc && hasRtc && <>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">传输协议</dt>
                        <dd>{(rtc.relayProtocol || rtc.protocol)?.toUpperCase() ?? "—"}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">本端 / 对端候选</dt>
                        <dd>{rtc.localType ?? "—"} / {rtc.remoteType ?? "—"}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">候选交换失败</dt><dd>{rtc.signalingFailures} 次</dd>
                      </div>
                    </>}
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">最近心跳</dt>
                      <dd>{state.lastPongAt
                        ? `${new Date(state.lastPongAt).toLocaleTimeString()} · ${state.lastRtcMs} ms` : "暂无"}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">重连尝试</dt><dd>{state.rtcRetries} 次</dd>
                    </div>
                    {history && history.attempts > 0 && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">近期建连成功</dt>
                        <dd>{history.successes} / {history.attempts} 次</dd>
                      </div>
                    )}
                    {heartbeatStats && heartbeatStats.checks > 0 && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">近期心跳通过</dt>
                        <dd className="text-right">
                          {heartbeatStats.passed} / {heartbeatStats.checks} 次
                          {heartbeatStats.recovered > 0 && <span>（含复核 {heartbeatStats.recovered} 次）</span>}
                        </dd>
                      </div>
                    )}
                    {history && history.attempts > 0 && <>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">建连路径</dt>
                        <dd>直连 {history.direct} · 中继 {history.relay}{history.unknown > 0 && " · 未知 " + history.unknown}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">下次自动握手时限</dt>
                        <dd>{(history.handshakeMs / 1000).toFixed(1)} 秒</dd>
                      </div>
                    </>}
                  </dl>
                  {open && detailsOpen && <RtcTimeline version={version.current} />}
                </CollapsibleContent>
              </CollapsibleRoot>
              {rtcVerifyAt != null && <p className="text-xs">WebRTC 已连通，复测期间继续使用{labels[active]}</p>}
              {!hasRtc && rtcRetryAt != null && active !== "webrtc" && (
                <p className="text-xs font-medium">WebRTC 不可用，当前使用{labels[active]}</p>
              )}
              {rtc?.turnUnavailable && <p className="text-xs">暂时无法获取本端 TURN 凭据。</p>}
              {state.rtcIssue && <p className="text-xs">最近事件 · {state.rtcIssue}</p>}
            </section>
          </>
        )}
        {enabled && <p className="text-xs leading-relaxed text-muted-foreground">
          列表显示预热后的网关往返耗时。优先局域网，其余线路按响应速度和稳定性选择。
          {(active === "tailscale" || active === "easytier") && labels[active] + " 可能使用中继。"}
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
