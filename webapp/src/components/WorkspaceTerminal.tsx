import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { CornerDownLeft, RotateCcw, Trash2, WrapText } from "lucide-react";
import type { TerminalClientMessage, TerminalServerMessage } from "@shared/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { getTelegramInitData, haptic, isDevBypassEnabled } from "@/lib/telegram";

const TUI_SOFT_KEYS: Array<{ label: string; seq: string; title?: string }> = [
  { label: "换行", seq: "\n", title: "发送换行 (Ctrl+J / LF)" },
  { label: "↑", seq: "\x1b[A", title: "上方向键" },
  { label: "↓", seq: "\x1b[B", title: "下方向键" },
  { label: "←", seq: "\x1b[D", title: "左方向键" },
  { label: "→", seq: "\x1b[C", title: "右方向键" },
  { label: "Tab", seq: "\t", title: "Tab 补全 / 切换" },
  { label: "Space", seq: " ", title: "空格确认 / 勾选" },
  { label: "Esc", seq: "\x1b", title: "取消 / 返回" },
  { label: "⌫", seq: "\x7f", title: "退格" },
  { label: "Ctrl+C", seq: "\x03", title: "中断 (SIGINT)" },
  { label: "Ctrl+D", seq: "\x04", title: "EOF / 退出" },
  { label: "Ctrl+L", seq: "\x0c", title: "清屏" },
];

export function WorkspaceTerminal({
  sessionId,
  isActive = true,
}: {
  sessionId: string;
  isActive?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const [status, setStatus] = useState<"connecting" | "ready" | "exited" | "error">("connecting");
  const [cwd, setCwd] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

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
    if (host.clientWidth > 0 && host.clientHeight > 0) {
      fitAddon.fit();
    }
    termRef.current = term;
    fitAddonRef.current = fitAddon;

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
          if (host.clientWidth > 0 && host.clientHeight > 0) {
            fitAddon.fit();
          }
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
      if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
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
      fitAddonRef.current = null;
      term.dispose();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!isActive) return;
    const raf = window.requestAnimationFrame(() => {
      const host = hostRef.current;
      const fitAddon = fitAddonRef.current;
      const term = termRef.current;
      const ws = wsRef.current;
      if (host && fitAddon && host.clientWidth > 0 && host.clientHeight > 0) {
        try {
          fitAddon.fit();
        } catch {
          // ignore
        }
      }
      if (term && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows } satisfies TerminalClientMessage));
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isActive]);

  const sendRawKey = (seq: string, focusTerm = true) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      haptic("light");
      ws.send(JSON.stringify({ type: "input", data: seq } satisfies TerminalClientMessage));
      if (focusTerm) {
        termRef.current?.focus();
      }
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

  const handleComposerEnter = () => {
    if (draft.length > 0) {
      sendRawKey(`${draft}\r`, false);
      setDraft("");
    } else {
      sendRawKey("\r", false);
    }
  };

  const handleComposerNewline = () => {
    if (draft.length === 0) {
      sendRawKey("\n", false);
      return;
    }
    const el = textareaRef.current;
    if (el) {
      const start = el.selectionStart ?? draft.length;
      const end = el.selectionEnd ?? draft.length;
      const next = `${draft.slice(0, start)}\n${draft.slice(end)}`;
      setDraft(next);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + 1, start + 1);
      });
    } else {
      setDraft((prev) => `${prev}\n`);
    }
  };

  const shortCwd = cwd ? cwd.split("/").filter(Boolean).slice(-2).join("/") || cwd : "";

  return (
    <Card className="h-full flex flex-col overflow-hidden py-0">
      {/* Compact Header bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-1.5">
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
          {shortCwd && (
            <span className="truncate font-mono text-[11px] text-muted-foreground" title={cwd}>
              {shortCwd}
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

      {/* Embedded TUI quick keys + mobile/IME Enter & Newline bar */}
      <div className="shrink-0 border-t border-border bg-card/80 px-2.5 py-2 space-y-1.5">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <Button
            size="sm"
            variant="default"
            title="发送 Enter (确认 / 执行)"
            className="h-7 px-2.5 text-[11px] font-mono shrink-0 gap-1"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => sendRawKey("\r")}
          >
            <CornerDownLeft className="size-3" /> Enter
          </Button>
          {TUI_SOFT_KEYS.map((k) => (
            <Button
              key={k.label}
              size="sm"
              variant="secondary"
              title={k.title}
              className="h-7 px-2 text-[11px] font-mono shrink-0"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => sendRawKey(k.seq)}
            >
              {k.label}
            </Button>
          ))}
        </div>

        <div className="flex items-end gap-1.5">
          <Textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposingRef.current && !e.nativeEvent.isComposing) {
                if (e.shiftKey) {
                  if (draft.length === 0) {
                    e.preventDefault();
                    sendRawKey("\n", false);
                  }
                  return;
                }
                e.preventDefault();
                handleComposerEnter();
              }
            }}
            placeholder="输入文本或命令（留空点 Enter 直接确认）..."
            className="min-h-8 max-h-24 flex-1 py-1.5 px-2.5 text-xs md:text-xs font-mono resize-none"
          />
          <Button
            size="sm"
            variant="outline"
            title={draft.length > 0 ? "在输入框插入换行" : "向终端发送换行 (Ctrl+J)"}
            className="h-8 px-2.5 text-xs shrink-0 gap-1"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleComposerNewline}
          >
            <WrapText className="size-3.5" /> 换行
          </Button>
          <Button
            size="sm"
            variant="default"
            title={draft.length > 0 ? "发送内容并回车" : "发送 Enter 确认"}
            className="h-8 px-3 text-xs shrink-0 gap-1"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleComposerEnter}
          >
            <CornerDownLeft className="size-3.5" /> Enter
          </Button>
        </div>
      </div>
    </Card>
  );
}

export default WorkspaceTerminal;
