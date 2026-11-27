import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCcw, Trash2 } from "lucide-react";
import type { TerminalClientMessage, TerminalServerMessage } from "@shared/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { getTelegramInitData, haptic, isDevBypassEnabled } from "@/lib/telegram";

const QUICK_KEYS: Array<{ label: string; seq: string }> = [
  { label: "Ctrl+C", seq: "\x03" },
  { label: "Tab", seq: "\t" },
  { label: "Esc", seq: "\x1b" },
  { label: "↑", seq: "\x1b[A" },
  { label: "↓", seq: "\x1b[B" },
  { label: "Ctrl+D", seq: "\x04" },
  { label: "Ctrl+L", seq: "\x0c" },
];

export function WorkspaceTerminal({ sessionId }: { sessionId: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const [status, setStatus] = useState<"connecting" | "ready" | "exited" | "error">("connecting");
  const [cwd, setCwd] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    setStatus("connecting");
    setErrorMsg(null);

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.3,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: {
        background: "#0d1117",
        foreground: "#e6edf3",
        cursor: "#58a6ff",
      },
      scrollback: 3000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    fitAddon.fit();
    termRef.current = term;

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      sessionId,
      cols: String(term.cols || 80),
      rows: String(term.rows || 24),
    });
    const initData = getTelegramInitData();
    if (initData) params.set("initData", initData);
    if (isDevBypassEnabled()) params.set("devBypass", "1");

    const ws = new WebSocket(`${proto}//${window.location.host}/ws/terminal?${params.toString()}`);
    wsRef.current = ws;

    const sendMsg = (msg: TerminalClientMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    const dataDisp = term.onData((data) => {
      sendMsg({ type: "input", data });
    });

    const resizeDisp = term.onResize(({ cols, rows }) => {
      sendMsg({ type: "resize", cols, rows });
    });

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as TerminalServerMessage;
        if (msg.type === "ready") {
          setStatus("ready");
          setCwd(msg.cwd);
          fitAddon.fit();
          sendMsg({ type: "resize", cols: term.cols, rows: term.rows });
        } else if (msg.type === "output") {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          setStatus("exited");
          term.writeln(`\r\n\x1b[33m[进程已退出 code=${msg.code ?? "null"}，可点击「重启」重建终端]\x1b[0m`);
        } else if (msg.type === "error") {
          setStatus("error");
          setErrorMsg(msg.message);
        }
      } catch {
        // ignore malformed frame
      }
    };

    ws.onerror = () => {
      setStatus("error");
      setErrorMsg("终端 WebSocket 连接失败");
    };

    ws.onclose = (ev) => {
      if (ev.code !== 1000 && ev.reason) {
        setErrorMsg(ev.reason);
      }
      setStatus((prev) => (prev === "error" ? prev : "exited"));
    };

    const ro = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // ignore layout transition
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      dataDisp.dispose();
      resizeDisp.dispose();
      ws.close(1000);
      wsRef.current = null;
      termRef.current = null;
      term.dispose();
    };
  }, [sessionId]);

  const sendRawKey = (seq: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      haptic("light");
      ws.send(JSON.stringify({ type: "input", data: seq } satisfies TerminalClientMessage));
      termRef.current?.focus();
    }
  };

  const handleRestart = () => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      haptic("medium");
      termRef.current?.clear();
      ws.send(JSON.stringify({ type: "restart" } satisfies TerminalClientMessage));
      termRef.current?.focus();
    }
  };

  return (
    <Card className="h-full flex flex-col overflow-hidden py-0">
      {/* Header bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <Badge
            variant="outline"
            className={`text-[10px] shrink-0 ${
              status === "ready"
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400"
                : status === "error"
                  ? "border-destructive/40 bg-destructive/15 text-destructive"
                  : "text-muted-foreground"
            }`}
          >
            {status === "ready"
              ? "已连接"
              : status === "connecting"
                ? "连接中"
                : status === "error"
                  ? "错误"
                  : "已断开"}
          </Badge>
          {cwd && (
            <span className="truncate font-mono text-[11px] text-muted-foreground" title={cwd}>
              {cwd}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => termRef.current?.clear()}
          >
            <Trash2 className="size-3.5" /> 清屏
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={handleRestart}
          >
            <RotateCcw className="size-3.5" /> 重启
          </Button>
        </div>
      </div>

      {errorMsg && (
        <div className="shrink-0 bg-destructive/15 border-b border-destructive/30 px-3 py-1.5 text-xs text-destructive">
          {errorMsg}
        </div>
      )}

      {/* Terminal viewport */}
      <div
        ref={hostRef}
        className="flex-1 min-h-0 bg-[#0d1117] p-1.5 overflow-hidden"
        onClick={() => termRef.current?.focus()}
      />

      {/* Mobile quick keys bar */}
      <div className="shrink-0 flex items-center gap-1.5 overflow-x-auto border-t border-border bg-card/70 px-2.5 py-1.5">
        {QUICK_KEYS.map((k) => (
          <Button
            key={k.label}
            size="sm"
            variant="secondary"
            className="h-6 px-2 text-[11px] font-mono shrink-0"
            onClick={() => sendRawKey(k.seq)}
          >
            {k.label}
          </Button>
        ))}
      </div>
    </Card>
  );
}

export default WorkspaceTerminal;
