import { memo, useCallback, useEffect, useMemo, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { Check, Download, FileText, Loader2, RefreshCw, Send } from "lucide-react";
import { cjk } from "@streamdown/cjk";
import {
  defaultComponents,
  defaultRehypePlugins,
  Streamdown,
  useIsCodeFenceIncomplete,
  type MermaidErrorComponentProps,
  type PluginConfig,
} from "streamdown";
import type { MermaidExportFormat } from "@shared/contracts";
import { extractWorkspaceFileLinks, type ReferencedWorkspaceFile } from "@shared/markdown-links";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { createStreamdownMarkdownNormalizer } from "@/lib/markdown-preprocess";
import {
  createPeleMermaidPlugin,
  createStreamdownMermaidConfig,
  formatPeleCssVars,
} from "@/lib/mermaid-config";
import { haptic, triggerPlatformDownload } from "@/lib/platform";
import { useSessionState } from "@/hooks/use-queries";
import { useSmoothStreamText } from "@/hooks/use-smooth-stream-text";
import { useWorkbenchStore } from "@/stores/workbench-store";

const ReferencedWorkspaceFilesBar = memo(function ReferencedWorkspaceFilesBar({
  files,
}: {
  files: ReferencedWorkspaceFile[];
}) {
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const setOpenFilePath = useWorkbenchStore((s) => s.setOpenFilePath);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedbackByPath, setFeedbackByPath] = useState<
    Record<string, { text: string; isError?: boolean }>
  >({});

  const showFeedback = useCallback((relPath: string, text: string, isError = false) => {
    setFeedbackByPath((prev) => ({ ...prev, [relPath]: { text, isError } }));
    window.setTimeout(() => {
      setFeedbackByPath((prev) => {
        if (!(relPath in prev)) return prev;
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
    }, 2400);
  }, []);

  const handleFileExport = useCallback(
    async (file: ReferencedWorkspaceFile, deliverToChat: boolean) => {
      if (!selectedSessionId || busyKey) return;
      const key = `${deliverToChat ? "chat" : "dl"}:${file.relPath}`;
      setBusyKey(key);
      haptic("light");
      try {
        const res = await api.exportWorkspaceFile({
          sessionId: selectedSessionId,
          path: file.relPath,
          deliverToChat,
        });
        if (deliverToChat) {
          haptic("success");
          showFeedback(file.relPath, "已发至对话");
          return;
        }
        const dl = await triggerPlatformDownload(res.downloadUrl, res.fileName);
        if (!dl.ok && dl.method === "unsupported") {
          await api.exportWorkspaceFile({
            sessionId: selectedSessionId,
            path: file.relPath,
            deliverToChat: true,
          });
          haptic("success");
          showFeedback(file.relPath, "已发至对话");
          return;
        }
        haptic("success");
        showFeedback(file.relPath, dl.method === "telegram" ? "下载中" : "已保存");
      } catch (err) {
        haptic("error");
        showFeedback(file.relPath, err instanceof Error ? err.message : "导出失败", true);
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, selectedSessionId, showFeedback],
  );

  if (!selectedSessionId || files.length === 0) return null;

  return (
    <div
      data-slot="tele-referenced-files"
      className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2"
    >
      {files.map((file) => {
        const fb = feedbackByPath[file.relPath];
        const dlBusy = busyKey === `dl:${file.relPath}`;
        const chatBusy = busyKey === `chat:${file.relPath}`;
        return (
          <div
            key={file.relPath}
            className="inline-flex max-w-full items-center gap-0.5 rounded-md border border-border/80 bg-muted/40 px-1.5 py-0.5 text-[11px]"
          >
            <button
              type="button"
              onClick={() => {
                haptic("light");
                setOpenFilePath(file.relPath);
                setActiveTab("files");
              }}
              title={file.relPath}
              className="inline-flex min-w-0 max-w-[14rem] items-center gap-1 truncate px-0.5 text-left text-foreground hover:text-primary cursor-pointer"
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono">{file.fileName}</span>
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleFileExport(file, false)}
              title={`下载 ${file.fileName}`}
              aria-label={`下载 ${file.fileName}`}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 cursor-pointer"
            >
              {dlBusy ? <Loader2 className="size-3 animate-spin" /> : <Download className="size-3" />}
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleFileExport(file, true)}
              title={`将 ${file.fileName} 发送到 Telegram 对话`}
              aria-label={`将 ${file.fileName} 发送到 Telegram 对话`}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 cursor-pointer"
            >
              {chatBusy ? <Loader2 className="size-3 animate-spin" /> : <Send className="size-3" />}
            </button>
            {fb && (
              <span
                className={`px-1 text-[10px] ${
                  fb.isError ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"
                }`}
              >
                {fb.text}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
});

const EMPTY_MERMAID_SOURCES: string[] = [];

type PluginKey = "code" | "math" | "mermaid";

// Keep `@streamdown/cjk` eager (1.8 KB) so streaming Chinese text never triggers mid-stream remounts.
const cachedPlugins: PluginConfig = { cjk };
const inflightLoads: Partial<Record<PluginKey, Promise<void>>> = {};

async function loadStreamdownPlugin(key: PluginKey): Promise<void> {
  if (cachedPlugins[key]) return;
  if (!inflightLoads[key]) {
    inflightLoads[key] = (async () => {
      if (key === "code") {
        const mod = await import("@streamdown/code");
        cachedPlugins.code = mod.code;
      } else if (key === "math") {
        const [mod] = await Promise.all([
          import("@streamdown/math"),
          import("katex/dist/katex.min.css"),
        ]);
        cachedPlugins.math = mod.createMathPlugin({ singleDollarTextMath: true });
      } else if (key === "mermaid") {
        const mod = await import("pele/lazy");
        cachedPlugins.mermaid = createPeleMermaidPlugin(mod.renderAsync);
      }
    })();
  }
  await inflightLoads[key];
}

const [defaultHardenFn, defaultHardenOpts] = Array.isArray(defaultRehypePlugins.harden)
  ? (defaultRehypePlugins.harden as [unknown, Record<string, unknown>])
  : [defaultRehypePlugins.harden, {}];

const streamdownRehypePlugins = [
  defaultRehypePlugins.raw,
  defaultRehypePlugins.sanitize,
  ...(defaultRehypePlugins.undoubleClobberPrefix
    ? [defaultRehypePlugins.undoubleClobberPrefix]
    : []),
  [defaultHardenFn, { ...defaultHardenOpts, linkBlockPolicy: "text-only" }],
] as NonNullable<React.ComponentProps<typeof Streamdown>["rehypePlugins"]>;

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

const shikiTheme: NonNullable<React.ComponentProps<typeof Streamdown>["shikiTheme"]> = [
  "github-light", "github-dark",
];

const streamingAnimation = {
  animation: "fadeIn",
  duration: 140,
  easing: "ease-out",
  sep: "word",
  stagger: 12,
  maxBacklogMs: 260,
} as const;

const MERMAID_ACTIONS = '[data-streamdown="mermaid-block-actions"]';

const streamdownComponents = {
  code: function StreamingCode(props: React.ComponentProps<typeof defaultComponents.code>) {
    const incomplete = useIsCodeFenceIncomplete();
    if (incomplete && props.className?.split(/\s+/).includes("language-mermaid")) {
      return <MermaidStreamingPlaceholder />;
    }
    return <defaultComponents.code {...props} />;
  },
};

function MermaidStreamingPlaceholder() {
  return (
    <div className="my-2 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none text-primary" />
      <span>Mermaid 图表流式生成中，完成后自动渲染交互视图…</span>
    </div>
  );
}

function extractMermaidSources(md: string): string[] {
  if (!md.includes("mermaid")) return EMPTY_MERMAID_SOURCES;
  const sources: string[] = [];
  const regex = /^[ \t]*(`{3,}|~{3,})mermaid\b[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
  for (const match of md.matchAll(regex)) {
    const src = (match[2] ?? "").trim();
    if (src) sources.push(src);
  }
  return sources.length > 0 ? sources : EMPTY_MERMAID_SOURCES;
}

function makeMermaidErrorComponent(isStreaming: boolean): FC<MermaidErrorComponentProps> {
  return function StreamdownMermaidFallback({ error, chart, retry }: MermaidErrorComponentProps) {
    if (isStreaming) {
      return <MermaidStreamingPlaceholder />;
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

function serializeRenderedSvg(blockEl: HTMLElement, isDark: boolean): string | undefined {
  const svg = blockEl.querySelector("svg");
  if (!svg) return undefined;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  const rect = svg.getBoundingClientRect();
  const vb = svg.viewBox?.baseVal;
  const rawWidth = clone.getAttribute("width");
  if (!rawWidth || rawWidth.endsWith("%")) {
    const pxW = rect.width > 10 ? Math.ceil(rect.width) : Math.ceil(vb?.width || 0);
    const pxH = rect.height > 10 ? Math.ceil(rect.height) : Math.ceil(vb?.height || 0);
    if (pxW > 0) clone.setAttribute("width", String(pxW));
    if (pxH > 0) clone.setAttribute("height", String(pxH));
  }
  clone.style.maxWidth = "";
  const existingStyle = clone.getAttribute("style")?.trim() ?? "";
  const themeVars = formatPeleCssVars(isDark ? "dark" : "light");
  clone.setAttribute(
    "style",
    existingStyle ? `${themeVars};${existingStyle}` : themeVars,
  );
  try {
    return new XMLSerializer().serializeToString(clone);
  } catch {
    return clone.outerHTML;
  }
}

function resolveMermaidExportBg(blockEl: HTMLElement, isDark: boolean): string {
  if (typeof window !== "undefined") {
    const candidates: Array<Element | null> = [blockEl, blockEl.parentElement, document.body];
    for (const el of candidates) {
      if (!el) continue;
      const bg = window.getComputedStyle(el).backgroundColor?.trim();
      if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
        return bg;
      }
    }
  }
  return isDark ? "#17212b" : "#ffffff";
}

const MermaidExportControl: FC<{
  blockEl: HTMLElement;
  source: string;
  index: number;
  isDark: boolean;
  disabled: boolean;
}> = ({ blockEl, source, index, isDark, disabled }) => {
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
        const svg =
          format === "svg" || format === "png" ? serializeRenderedSvg(blockEl, isDark) : undefined;
        const theme = format === "png" ? (isDark ? "dark" : "light") : undefined;
        const backgroundColor =
          format === "png" ? resolveMermaidExportBg(blockEl, isDark) : undefined;
        const baseName = `diagram-${index + 1}`;
        const res = await api.exportMermaid({
          format,
          source,
          svg,
          theme,
          backgroundColor,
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
          await api.exportMermaid({
            format,
            source,
            svg,
            theme,
            backgroundColor,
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
    [busy, source, blockEl, index, isDark, selectedSessionId, showTempFeedback],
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
  workspaceRoot?: string;
}

export const StreamdownRenderer: FC<StreamdownRendererProps> = memo(function StreamdownRenderer({
  markdown,
  isStreaming = false,
  className,
  workspaceRoot: workspaceRootProp,
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const selectedSessionId = useWorkbenchStore((s) => s.selectedSessionId);
  const mayHaveFileLinks = !isStreaming && markdown.includes("](");
  const { data: sessionView } = useSessionState(
    !workspaceRootProp && mayHaveFileLinks ? selectedSessionId : null,
  );
  const resolvedWorkspaceRoot = workspaceRootProp ?? sessionView?.record.workspaceRoot;
  const [mounts, setMounts] = useState<MermaidMountTarget[]>([]);
  const [, setPluginEpoch] = useState(0);
  const [normalize] = useState(() => createStreamdownMarkdownNormalizer());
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
    };
  }, []);

  const smoothMarkdown = useSmoothStreamText(markdown, isStreaming);
  const normalized = useMemo(() => normalize(smoothMarkdown), [normalize, smoothMarkdown]);
  const referencedFiles = useMemo(
    () => (mayHaveFileLinks ? extractWorkspaceFileLinks(markdown, resolvedWorkspaceRoot) : []),
    [mayHaveFileLinks, markdown, resolvedWorkspaceRoot],
  );
  const mermaidSources = useMemo(
    () => extractMermaidSources(markdown.includes("\r\n") ? markdown.replaceAll("\r\n", "\n") : markdown),
    [markdown],
  );
  const ErrorFallback = useMemo(() => makeMermaidErrorComponent(isStreaming), [isStreaming]);

  const neededPlugins = useMemo<PluginKey[]>(() => {
    const needed: PluginKey[] = [];
    if (/```|~~~/.test(markdown)) needed.push("code");
    if (mermaidSources.length > 0 || /```mermaid\b|~~~mermaid\b/i.test(markdown)) {
      needed.push("mermaid");
    }
    if (/\$\$|\$[^$\n]+\$|\\\[|\\\(/.test(markdown)) needed.push("math");
    return needed;
  }, [markdown, mermaidSources.length]);

  useEffect(() => {
    const missing = neededPlugins.filter((k) => !cachedPlugins[k]);
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(missing.map((k) => loadStreamdownPlugin(k))).then(() => {
      if (!cancelled) setPluginEpoch((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [neededPlugins]);

  const activePlugins = useMemo<PluginConfig>(() => {
    const out: PluginConfig = {};
    if (cachedPlugins.cjk) out.cjk = cachedPlugins.cjk;
    if (cachedPlugins.code) out.code = cachedPlugins.code;
    if (cachedPlugins.math) out.math = cachedPlugins.math;
    if (cachedPlugins.mermaid) out.mermaid = cachedPlugins.mermaid;
    return out;
  }, [
    Boolean(cachedPlugins.cjk),
    Boolean(cachedPlugins.code),
    Boolean(cachedPlugins.math),
    Boolean(cachedPlugins.mermaid),
  ]);

  const pluginSignature = [
    activePlugins.cjk ? "j" : "",
    activePlugins.code ? "c" : "",
    activePlugins.math ? "m" : "",
    activePlugins.mermaid ? "d" : "",
  ].join("");

  const mermaidCount = mermaidSources.length;

  useEffect(() => {
    if (mermaidCount === 0) {
      setMounts((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const root = wrapperRef.current;
    if (!root) return;

    let rafId: number | null = null;
    const syncMounts = () => {
      rafId = null;
      const blocks = Array.from(
        root.querySelectorAll<HTMLElement>('[data-streamdown="mermaid-block"]'),
      );
      const next: MermaidMountTarget[] = [];
      blocks.forEach((blockEl, index) => {
        const actionsEl = blockEl.querySelector<HTMLElement>(MERMAID_ACTIONS);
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

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncMounts);
    };

    syncMounts();
    const obs = new MutationObserver((records) => {
      // Text fades and streaming code mutate the subtree on most frames.
      // Only rediscover portals if diagram controls actually entered or left it.
      for (const record of records) {
        for (const nodes of [record.addedNodes, record.removedNodes]) {
          for (const node of nodes) {
            if (node instanceof Element && (node.matches(MERMAID_ACTIONS) || node.querySelector(MERMAID_ACTIONS))) {
              scheduleSync();
              return;
            }
          }
        }
      }
    });
    obs.observe(root, { childList: true, subtree: true });
    return () => {
      obs.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [mermaidCount, pluginSignature]);

  const mermaidOptions = useMemo(
    () => ({
      config: createStreamdownMermaidConfig(isDark ? "dark" : "default"),
      errorComponent: ErrorFallback,
    }),
    [isDark, ErrorFallback],
  );

  const everStreamedRef = useRef(isStreaming);
  if (isStreaming) {
    everStreamedRef.current = true;
  }

  return (
    <div ref={wrapperRef} className="tele-streamdown min-w-0 max-w-full">
      <Streamdown
        mode={isStreaming || everStreamedRef.current ? "streaming" : "static"}
        isAnimating={isStreaming}
        animated={isStreaming ? streamingAnimation : false}
        components={streamdownComponents}
        caret={undefined}
        parseIncompleteMarkdown={isStreaming}
        plugins={activePlugins}
        rehypePlugins={streamdownRehypePlugins}
        controls={streamdownControls}
        mermaid={mermaidOptions}
        shikiTheme={shikiTheme}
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
            isDark={isDark}
            disabled={isStreaming}
          />,
          m.el,
        );
      })}

      {referencedFiles.length > 0 && <ReferencedWorkspaceFilesBar files={referencedFiles} />}
    </div>
  );
});
