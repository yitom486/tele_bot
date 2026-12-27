import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { latestTerminalLink, shouldCopyTerminalSelection, terminalScreenText } from "@/lib/terminal-copy";
import { copyTextToClipboard } from "@/lib/markdown-to-plain";
import { connection } from "@/lib/connection";
import type { SocketLike } from "@/lib/webrtc-transport";
import { Copy, CornerDownLeft, Maximize2, RotateCcw, Trash2, WrapText } from "lucide-react";
import type { TerminalClientMessage, TerminalServerMessage } from "@shared/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { appendAuthQueryParams, haptic, openExternalUrl } from "@/lib/platform";
import { useWorkbenchStore } from "@/stores/workbench-store";

const TUI_SOFT_KEYS: Array<{ label: string; seq: string; title?: string }> = [
  { label: "Esc", seq: "\x1b", title: "取消 / 关闭弹窗" },
  { label: "↑", seq: "\x1b[A", title: "上方向键 / 向上滚动" },
  { label: "↓", seq: "\x1b[B", title: "下方向键 / 向下滚动" },
  { label: "PgUp", seq: "\x1b[5~", title: "上一页" },
  { label: "PgDn", seq: "\x1b[6~", title: "下一页" },
  { label: "换行", seq: "\n", title: "发送换行 (Ctrl+J / LF)" },
  { label: "←", seq: "\x1b[D", title: "左方向键" },
  { label: "→", seq: "\x1b[C", title: "右方向键" },
  { label: "Tab", seq: "\t", title: "Tab 补全 / 切换" },
  { label: "Space", seq: " ", title: "空格确认 / 勾选" },
  { label: "⌫", seq: "\x7f", title: "退格" },
  { label: "Ctrl+C", seq: "\x03", title: "中断 (SIGINT)" },
  { label: "Ctrl+D", seq: "\x04", title: "EOF / 退出" },
  { label: "Ctrl+L", seq: "\x0c", title: "清屏 / 重绘" },
];

export function WorkspaceTerminal({
  sessionId,
  isActive = true,
}: {
  sessionId: string;
  isActive?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<SocketLike | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const isComposerFocusedRef = useRef(false);
  const peakHeightRef = useRef(0);
  const ptyExitedRef = useRef(false);
  const touchStateRef = useRef<{ lastY: number; accumY: number; moved: boolean } | null>(null);

  const [status, setStatus] = useState<"connecting" | "ready" | "exited" | "error">("connecting");
  const [hasSelection, setHasSelection] = useState(false);
  const [copyPreview, setCopyPreview] = useState("");
  const [link, setLink] = useState<string>();
  const [copied, setCopied] = useState("");
  const copyTerminalText = useCallback(async (term: XTerm, text: string, label: string) => {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (termRef.current !== term) return;
    setCopyPreview(ok ? "" : text);
    setCopied(ok ? label : "");
    if (ok) window.setTimeout(() => setCopied(""), 1800);
  }, []);
  const copySelection = useCallback(async (term: XTerm) => {
    await copyTerminalText(term, term.getSelection(), "选区");
  }, [copyTerminalText]);
  const [cwd, setCwd] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const draft = useWorkbenchStore((s) => s.terminalDrafts[sessionId] ?? "");
  const setTerminalDraft = useWorkbenchStore((s) => s.setTerminalDraft);
  const clearTerminalDraft = useWorkbenchStore((s) => s.clearTerminalDraft);
  const setDraft = useCallback(
    (next: string | ((prev: string) => string)) => {
      const value =
        typeof next === "function"
          ? next(useWorkbenchStore.getState().terminalDrafts[sessionId] ?? "")
          : next;
      setTerminalDraft(sessionId, value);
    },
    [sessionId, setTerminalDraft],
  );
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 80, rows: 24 });

  const fitAndSync = useCallback((options?: { forceSigwinch?: boolean; allowShrink?: boolean }) => {
    const host = hostRef.current;
    const fitAddon = fitAddonRef.current;
    const term = termRef.current;
    const ws = wsRef.current;
    if (!host || !fitAddon || !term) return;

    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width <= 0 || height <= 0) return;

    // On mobile, opening the soft keyboard while typing in the bottom command input temporarily
    // collapses viewport height by ~45-65%. Avoid squashing the PTY rows (which breaks full-screen
    // TUIs like `agy /usage` into 5-line slices) while the composer textarea is actively focused.
    if (
      !options?.allowShrink &&
      isComposerFocusedRef.current &&
      peakHeightRef.current > 0 &&
      height < peakHeightRef.current * 0.72
    ) {
      return;
    }

    if (height > peakHeightRef.current) {
      peakHeightRef.current = height;
    }

    try {
      fitAddon.fit();
    } catch {
      return;
    }

    const cols = term.cols || 80;
    const rows = term.rows || 24;
    setDims({ cols, rows });

    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    if (options?.forceSigwinch && rows > 6) {
      // Nudge rows-1 -> rows so Linux PTY reliably delivers SIGWINCH and TUIs repaint full height
      ws.send(JSON.stringify({ type: "resize", cols, rows: rows - 1 } satisfies TerminalClientMessage));
      window.setTimeout(() => {
        if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols, rows } satisfies TerminalClientMessage));
        }
      }, 45);
    } else {
      ws.send(JSON.stringify({ type: "resize", cols, rows } satisfies TerminalClientMessage));
    }
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let reconnectTimer: number | null = null;
    ptyExitedRef.current = false;
    setStatus("connecting");
    setErrorMsg(null);
    peakHeightRef.current = host.clientHeight;

    const isNarrow = typeof window !== "undefined" && window.innerWidth < 640;
    const term = new XTerm({
      cursorBlink: true,
      fontSize: isNarrow ? 12 : 13,
      lineHeight: 1.25,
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
    setHasSelection(false);
    setCopyPreview("");
    setCopied("");
    setLink(undefined);
    let linkTimer: number | undefined;
    term.onWriteParsed(() => {
      if (linkTimer !== undefined) return;
      linkTimer = window.setTimeout(() => {
        linkTimer = undefined;
        const buffer = term.buffer.active;
        const start = Math.max(0, buffer.length - Math.max(100, term.rows));
        const text = terminalScreenText({
          viewportY: start,
          getLine: (index) => buffer.getLine(index),
        }, buffer.length - start);
        setLink(latestTerminalLink(text));
      }, 180);
    });
    term.onSelectionChange(() => setHasSelection(term.hasSelection()));
    term.attachCustomKeyEventHandler((event) => {
      if (!shouldCopyTerminalSelection(event, term.hasSelection())) return true;
      event.preventDefault();
      void copySelection(term);
      return false;
    });
    if (host.clientWidth > 0 && host.clientHeight > 0) {
      try {
        fitAddon.fit();
      } catch {
        // ignore initial layout transition
      }
    }
    termRef.current = term;
    fitAddonRef.current = fitAddon;
    setDims({ cols: term.cols || 80, rows: term.rows || 24 });

    const params = new URLSearchParams({
      sessionId,
      cols: String(term.cols || 80),
      rows: String(term.rows || 24),
    });
    appendAuthQueryParams(params);

    const { socket: ws, routeKey } = connection.openSocket("/ws/terminal", params);
    wsRef.current = ws;
    const handshakeTimer = window.setTimeout(() => {
      if (disposed || ptyExitedRef.current) return;
      if (routeKey) connection.failed(routeKey, "终端握手超时");
      else setReconnectSeq((n) => n + 1);
    }, routeKey ? 6_000 : 12_000);
    const unsubscribeRoute = connection.subscribe(() => {
      if (!disposed && !ptyExitedRef.current && connection.routeKey() !== routeKey) {
        setReconnectSeq((n) => n + 1);
      }
    });

    const sendMsg = (msg: TerminalClientMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    const dataDisp = term.onData((data) => {
      sendMsg({ type: "input", data });
    });

    const resizeDisp = term.onResize(({ cols, rows }) => {
      setDims({ cols, rows });
      sendMsg({ type: "resize", cols, rows });
    });

    ws.onmessage = (ev) => {
      if (disposed) return;
      window.clearTimeout(handshakeTimer);
      try {
        const msg = JSON.parse(String(ev.data)) as TerminalServerMessage;
        if (msg.type === "ready") {
          ptyExitedRef.current = false;
          setErrorMsg(null);
          setStatus("ready");
          setCwd(msg.cwd);
          window.requestAnimationFrame(() => fitAndSync({ allowShrink: true }));
        } else if (msg.type === "output") {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          ptyExitedRef.current = true;
          setStatus("exited");
          term.writeln(
            `\r\n\x1b[33m[进程已退出 code=${msg.code ?? "null"}，可点击「重启」重建终端]\x1b[0m`,
          );
        } else if (msg.type === "error") {
          setStatus("error");
          setErrorMsg(msg.message);
        }
      } catch {
        // ignore malformed frame
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setStatus("error");
      setErrorMsg("终端 WebSocket 连接异常，正在尝试重连...");
    };

    ws.onclose = (ev) => {
      if (disposed) return;
      window.clearTimeout(handshakeTimer);
      if (ev.code !== 1000 && ev.reason) {
        setErrorMsg(ev.reason);
      }
      if (!ptyExitedRef.current && ev.code !== 1000) {
        if (ev.code !== 4001) connection.failed(routeKey, "终端连接中断");
        setStatus("connecting");
        if (reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            if (!disposed) {
              setReconnectSeq((n) => n + 1);
            }
          }, 1500);
        }
        return;
      }
      setStatus((prev) => (prev === "error" ? prev : "exited"));
    };

    const handleResumeReconnect = () => {
      if (disposed || ptyExitedRef.current) return;
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setReconnectSeq((n) => n + 1);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        handleResumeReconnect();
      }
    };

    let resizeTimer: number | null = null;
    const scheduleFit = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        fitAndSync();
      }, 100);
    };

    const ro = new ResizeObserver(scheduleFit);
    ro.observe(host);
    window.visualViewport?.addEventListener("resize", scheduleFit);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", handleResumeReconnect);
    window.addEventListener("pageshow", handleResumeReconnect);
    window.addEventListener("tele-bot:activated", handleResumeReconnect);

    return () => {
      disposed = true;
      unsubscribeRoute();
      window.clearTimeout(handshakeTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      ro.disconnect();
      window.visualViewport?.removeEventListener("resize", scheduleFit);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", handleResumeReconnect);
      window.removeEventListener("pageshow", handleResumeReconnect);
      window.removeEventListener("tele-bot:activated", handleResumeReconnect);
      window.clearTimeout(linkTimer);
      dataDisp.dispose();
      resizeDisp.dispose();
      ws.close(1000);
      wsRef.current = null;
      termRef.current = null;
      fitAddonRef.current = null;
      term.dispose();
    };
  }, [sessionId, reconnectSeq, fitAndSync, copySelection]);

  useEffect(() => {
    if (!isActive) return;
    const raf = window.requestAnimationFrame(() => {
      fitAndSync({ allowShrink: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isActive, fitAndSync]);

  const sendRawKey = (seq: string, focusTerm = false) => {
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
    haptic("medium");
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      termRef.current?.clear();
      ws.send(JSON.stringify({ type: "restart" } satisfies TerminalClientMessage));
    } else {
      ptyExitedRef.current = false;
      setReconnectSeq((n) => n + 1);
    }
  };

  const handleComposerEnter = () => {
    if (draft.length > 0) {
      sendRawKey(`${draft}\r`, false);
      clearTerminalDraft(sessionId);
    } else {
      sendRawKey("\r", false);
    }
    // Dismiss keyboard on mobile after submitting a command so full-height TUI is immediately visible
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      textareaRef.current?.blur();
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

  // Native-feeling mobile vertical touch scrolling:
  // - In normal shell buffer: scrolls xterm scrollback lines
  // - In alternate-screen TUIs (e.g. agy /usage, vim, less): sends Up/Down arrow keys smoothly
  const handleTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    touchStateRef.current = {
      lastY: e.touches[0].clientY,
      accumY: 0,
      moved: false,
    };
  };

  const handleTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const st = touchStateRef.current;
    const term = termRef.current;
    if (!st || !term || e.touches.length !== 1) return;

    const currentY = e.touches[0].clientY;
    const dy = st.lastY - currentY; // finger moves up => dy > 0 => scroll down
    st.lastY = currentY;
    st.accumY += dy;

    const stepPx = 22;
    if (Math.abs(st.accumY) >= stepPx) {
      st.moved = true;
      const steps = Math.trunc(st.accumY / stepPx);
      st.accumY -= steps * stepPx;

      if (term.buffer.active.type === "alternate") {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          const seq = steps > 0 ? "\x1b[B" : "\x1b[A";
          const count = Math.min(8, Math.abs(steps));
          ws.send(
            JSON.stringify({
              type: "input",
              data: seq.repeat(count),
            } satisfies TerminalClientMessage),
          );
        }
      } else {
        term.scrollLines(steps);
      }
    }
  };

  const handleTouchEnd = () => {
    touchStateRef.current = null;
  };

  const shortCwd = cwd ? cwd.split("/").filter(Boolean).slice(-2).join("/") || cwd : "";

  return (
    <Card className="h-full flex flex-col gap-0 overflow-hidden py-0">
      {/* Compact Header bar */}
      <div className="shrink-0 flex items-center justify-between gap-2 border-b border-border bg-card/70 px-2.5 sm:px-3 py-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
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

        <div className="flex items-center gap-1 shrink-0">
          <Button size="sm" className="h-7 px-2 text-xs"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const term = termRef.current;
              if (!term) return;
              if (term.hasSelection()) void copySelection(term);
              else void copyTerminalText(term, terminalScreenText(term.buffer.active, term.rows), "本屏");
            }}>
            <Copy className="size-3" />
            {copied && copied !== "链接" ? "已复制" : hasSelection ? "复制选区" : "复制本屏"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="hidden sm:inline-flex h-7 px-1.5 text-[11px] font-mono text-muted-foreground"
            title="强制按当前窗口重新适配并重绘 TUI"
            onClick={() => {
              haptic("light");
              peakHeightRef.current = hostRef.current?.clientHeight ?? 0;
              fitAndSync({ forceSigwinch: true, allowShrink: true });
            }}
          >
            <Maximize2 className="size-3" /> {dims.cols}×{dims.rows}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => { termRef.current?.clear(); setLink(undefined); setCopyPreview(""); }}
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

      {link && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-primary/10 px-3 py-2">
          <Input ref={linkInput} readOnly aria-label="终端链接" value={link} className="min-w-0 flex-1 select-text font-mono text-xs"
            onClick={(event) => event.currentTarget.select()} />
          {new URL(link).origin === "https://accounts.google.com" && (
            <Button size="sm" variant="outline" onClick={() => openExternalUrl(link)}>打开 Google</Button>
          )}
          <Button size="sm" className="shrink-0" onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const term = termRef.current;
              // Leave a native selection outside xterm for WebViews that block clipboard writes.
              linkInput.current?.focus({ preventScroll: true });
              linkInput.current?.select();
              if (term) void copyTerminalText(term, link, "链接");
            }}>
            <Copy className="size-3.5" />
            {copied === "链接" ? "链接已复制" : "复制链接到本机"}
          </Button>
          <span className="w-full text-[11px] text-muted-foreground">
            若无法粘贴，点链接框全选后按 Ctrl+C，或长按选择复制。
          </span>
        </div>
      )}
      {copyPreview && (
        <div className="shrink-0 space-y-1 p-2">
          <div className="flex items-center justify-between text-xs">
            未自动复制时，点文本框后按 Ctrl+C
            <Button size="sm" variant="ghost" onClick={() => setCopyPreview("")}>关闭</Button>
          </div>
          <Textarea autoFocus readOnly value={copyPreview} className="h-28 max-h-28 select-text font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()} />
        </div>
      )}

      {errorMsg && (
        <div className="shrink-0 bg-destructive/15 border-b border-destructive/30 px-3 py-1.5 text-xs text-destructive">
          {errorMsg}
        </div>
      )}

      {/* Terminal viewport (outer padding + padding-free inner mount so FitAddon rows are pixel-exact) */}
      <div
        className="flex-1 min-h-0 bg-[#0d1117] p-1.5 overflow-hidden touch-none"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        <div ref={hostRef} className="h-full w-full" />
      </div>

      {/* Embedded TUI quick keys + mobile/IME Enter & Newline bar */}
      <div className="shrink-0 border-t border-border bg-card/80 px-2.5 py-2 space-y-1.5">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
          <Button size="sm" variant="secondary" className="h-7 shrink-0 px-2 text-xs"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const term = termRef.current;
              if (!term) return;
              setCopyPreview(term.getSelection() || terminalScreenText(term.buffer.active, term.rows));
            }}>
            {hasSelection ? "手动复制选区" : "提取本屏文字"}
          </Button>
          {TUI_SOFT_KEYS.map((k) => (
            <Button
              key={k.label}
              size="sm"
              variant="secondary"
              title={k.title}
              className="h-7 px-2 text-[11px] font-mono shrink-0"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const term = termRef.current;
                if (k.seq === "\x03" && term?.hasSelection()) void copySelection(term);
                else sendRawKey(k.seq);
              }}
            >
              {"Ctrl+C" === k.label && hasSelection ? "复制" : k.label}
            </Button>
          ))}
        </div>

        <div className="flex items-end gap-1.5">
          <Textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={() => {
              isComposerFocusedRef.current = true;
            }}
            onBlur={() => {
              isComposerFocusedRef.current = false;
              window.setTimeout(() => fitAndSync({ allowShrink: true }), 180);
            }}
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
