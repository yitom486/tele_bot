import { memo, useCallback, useEffect, useMemo, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { Check, Download, Loader2, RefreshCw, Send } from "lucide-react";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import { createMermaidPlugin } from "@streamdown/mermaid";
import { Streamdown, type MermaidErrorComponentProps } from "streamdown";
import type { MermaidExportFormat } from "@shared/contracts";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { haptic, triggerPlatformDownload } from "@/lib/telegram";
import { useWorkbenchStore } from "@/stores/workbench-store";

const mathPlugin = createMathPlugin({ singleDollarTextMath: true });
const mermaidPlugin = createMermaidPlugin({
  config: {
    securityLevel: "loose",
    suppressErrorRendering: true,
    flowchart: { htmlLabels: true, useMaxWidth: true },
  },
});

const streamdownPlugins = {
  cjk,
  code,
  math: mathPlugin,
  mermaid: mermaidPlugin,
};

const streamdownControls = {
  code: true,
  table: true,
  mermaid: {
    copy: true,
    download: false,
    fullscreen: true,
    panZoom: true,
  },
};

function cleanupOrphanedMermaidDom(): void {
  if (typeof document === "undefined") return;
  const orphans = document.querySelectorAll('body > div[id^="dmermaid"], body > svg[id^="mermaid"]');
  for (const el of orphans) {
    el.remove();
  }
}

/** Extract Mermaid fenced block sources in exact document order. */
function extractMermaidSources(md: string): string[] {
  const sources: string[] = [];
  const regex = /^[ \t]*(`{3,}|~{3,})mermaid\b[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
  for (const match of md.matchAll(regex)) {
    const src = (match[2] ?? "").trim();
    if (src) sources.push(src);
  }
  return sources;
}

/**
 * Normalizes `\[...\]` and `\(...\)` LaTeX delimiters outside fenced code blocks so KaTeX renders cleanly.
 */
function normalizeLatexOutsideFences(md: string): string {
  const parts = md.split(/(```[\s\S]*?```)/g);
  return parts
    .map((segment, i) => {
      if (i % 2 === 1) return segment;
      return segment
        .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
        .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`);
    })
    .join("");
}

function makeMermaidErrorComponent(isStreaming: boolean): FC<MermaidErrorComponentProps> {
  return function StreamdownMermaidFallback({ error, chart, retry }: MermaidErrorComponentProps) {
    useEffect(() => {
      cleanupOrphanedMermaidDom();
    }, [chart, error]);

    if (isStreaming) {
      return (
        <div className="my-2 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin text-primary" />
          <span>Mermaid 图表流式生成中，完成后自动渲染交互视图…</span>
        </div>
      );
    }

    return (
      <div className="my-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-amber-300">
            Mermaid 语法未能解析（保留源码供复制）：{error}
          </span>
          <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={retry}>
            <RefreshCw className="size-3" /> 重试
          </Button>
        </div>
        <pre className="overflow-x-auto rounded bg-background/70 p-2 font-mono text-[11px] text-foreground">
          {chart}
        </pre>
      </div>
    );
  };
}

interface MermaidMountTarget {
  el: HTMLElement;
  blockEl: HTMLElement;
  index: number;
}

function serializeRenderedSvg(blockEl: HTMLElement): string | undefined {
  const svg = blockEl.querySelector("svg");
  if (!svg) return undefined;
  try {
    return new XMLSerializer().serializeToString(svg);
  } catch {
    return svg.outerHTML;
  }
}

const MermaidExportControl: FC<{
  blockEl: HTMLElement;
  source: string;
  index: number;
  disabled: boolean;
}> = ({ blockEl, source, index, disabled }) => {
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, []);

  const showTempFeedback = useCallback((text: string, isError = false) => {
    setFeedback({ text, isError });
    window.setTimeout(() => setFeedback(null), isError ? 4000 : 2500);
  }, []);

  const handleExport = useCallback(
    async (format: MermaidExportFormat, deliverToChat = false) => {
      if (busy || !source.trim()) return;
      setBusy(true);
      setOpen(false);
      haptic("light");

      try {
        const svg = format === "svg" ? serializeRenderedSvg(blockEl) : undefined;
        const baseName = `diagram-${index + 1}`;
        const res = await api.exportMermaid({
          format,
          source,
          svg,
          fileName: baseName,
          sessionId: selectedSessionId ?? undefined,
          deliverToChat,
        });

        if (deliverToChat) {
          haptic("success");
          showTempFeedback("已发至对话");
          return;
        }

        const dl = await triggerPlatformDownload(res.downloadUrl, res.fileName);
        if (!dl.ok && dl.method === "unsupported" && selectedSessionId) {
          // Older Telegram WebApp without downloadFile -> deliver directly as chat document
          await api.exportMermaid({
            format,
            source,
            svg,
            fileName: baseName,
            sessionId: selectedSessionId,
            deliverToChat: true,
          });
          haptic("success");
          showTempFeedback("已发至对话");
          return;
        }

        haptic("success");
        showTempFeedback(dl.method === "telegram" ? "下载中" : "已保存");
      } catch (err) {
        haptic("error");
        showTempFeedback(err instanceof Error ? err.message : "导出失败", true);
      } finally {
        setBusy(false);
      }
    },
    [busy, source, blockEl, index, selectedSessionId, showTempFeedback],
  );

  return (
    <div ref={rootRef} className="relative flex items-center gap-1">
      {feedback && (
        <span
          className={`text-[10px] px-1.5 py-0.5 rounded ${
            feedback.isError
              ? "bg-destructive/20 text-destructive"
              : "bg-emerald-500/20 text-emerald-400"
          }`}
          title={feedback.text}
        >
          {feedback.isError ? "导出失败" : feedback.text}
        </span>
      )}
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => setOpen((v) => !v)}
        title="下载图表 (PNG / SVG / MMD)"
        aria-label="下载图表"
        className="cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="size-3.5 animate-spin text-primary" />
        ) : feedback && !feedback.isError ? (
          <Check className="size-3.5 text-emerald-400" />
        ) : (
          <Download className="size-3.5" />
        )}
      </button>

      {open && (
        <div className="absolute end-0 top-full z-30 mt-1 min-w-[148px] overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg text-xs">
          <button
            type="button"
            className="w-full px-3 py-2 text-start hover:bg-accent cursor-pointer transition-colors"
            onClick={() => void handleExport("png", false)}
          >
            PNG 高清图
          </button>
          <button
            type="button"
            className="w-full px-3 py-2 text-start hover:bg-accent cursor-pointer transition-colors"
            onClick={() => void handleExport("svg", false)}
          >
            SVG 矢量图
          </button>
          <button
            type="button"
            className="w-full px-3 py-2 text-start hover:bg-accent cursor-pointer transition-colors"
            onClick={() => void handleExport("mmd", false)}
          >
            MMD 源码
          </button>
          {selectedSessionId && (
            <button
              type="button"
              className="w-full px-3 py-2 text-start border-t border-border hover:bg-accent cursor-pointer transition-colors flex items-center gap-1.5 text-primary"
              onClick={() => void handleExport("png", true)}
            >
              <Send className="size-3" /> 发到当前对话
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export interface StreamdownRendererProps {
  markdown: string;
  isStreaming?: boolean;
  className?: string;
}

export const StreamdownRenderer: FC<StreamdownRendererProps> = memo(function StreamdownRenderer({
  markdown,
  isStreaming = false,
  className,
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [mounts, setMounts] = useState<MermaidMountTarget[]>([]);
  const [isDark, setIsDark] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );

  useEffect(() => {
    const updateTheme = () => {
      setIsDark(document.documentElement.classList.contains("dark"));
    };
    const obs = new MutationObserver(updateTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      obs.disconnect();
      cleanupOrphanedMermaidDom();
    };
  }, []);

  const normalized = useMemo(() => normalizeLatexOutsideFences(markdown), [markdown]);
  const mermaidSources = useMemo(() => extractMermaidSources(normalized), [normalized]);
  const ErrorFallback = useMemo(() => makeMermaidErrorComponent(isStreaming), [isStreaming]);

  useEffect(() => {
    const root = wrapperRef.current;
    if (!root) return;

    const syncMounts = () => {
      const blocks = Array.from(
        root.querySelectorAll<HTMLElement>('[data-streamdown="mermaid-block"]'),
      );
      const next: MermaidMountTarget[] = [];
      blocks.forEach((blockEl, index) => {
        const actionsEl = blockEl.querySelector<HTMLElement>(
          '[data-streamdown="mermaid-block-actions"]',
        );
        if (!actionsEl) return;
        let mountEl = actionsEl.querySelector<HTMLElement>('[data-telebot-mermaid-dl="1"]');
        if (!mountEl) {
          mountEl = document.createElement("span");
          mountEl.dataset.telebotMermaidDl = "1";
          mountEl.className = "inline-flex items-center";
          actionsEl.prepend(mountEl);
        }
        next.push({ el: mountEl, blockEl, index });
      });
      setMounts((prev) => {
        if (
          prev.length === next.length &&
          prev.every((p, idx) => p.el === next[idx].el && p.blockEl === next[idx].blockEl)
        ) {
          return prev;
        }
        return next;
      });
    };

    syncMounts();
    const obs = new MutationObserver(syncMounts);
    obs.observe(root, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [normalized]);

  const mermaidOptions = useMemo(
    () => ({
      config: {
        theme: isDark ? "dark" : "default",
        securityLevel: "loose",
        suppressErrorRendering: true,
        flowchart: { htmlLabels: true, useMaxWidth: true },
      },
      errorComponent: ErrorFallback,
    }),
    [isDark, ErrorFallback],
  );

  return (
    <div ref={wrapperRef}>
      <Streamdown
        mode={isStreaming ? "streaming" : "static"}
        isAnimating={isStreaming}
        caret={isStreaming ? "block" : undefined}
        parseIncompleteMarkdown={isStreaming}
        plugins={streamdownPlugins}
        controls={streamdownControls}
        mermaid={mermaidOptions}
        shikiTheme={["github-light", "github-dark"]}
        className={className ?? "text-sm leading-relaxed"}
      >
        {normalized}
      </Streamdown>

      {mounts.map((m) => {
        const src = mermaidSources[m.index];
        if (!src) return null;
        return createPortal(
          <MermaidExportControl
            key={`mermaid-dl-${m.index}`}
            blockEl={m.blockEl}
            source={src}
            index={m.index}
            disabled={isStreaming}
          />,
          m.el,
        );
      })}
    </div>
  );
});
