import { useEffect, useId, useMemo, useState } from "react";
import mermaid from "mermaid";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { Check, Copy, Maximize2, ZoomIn, ZoomOut, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useWorkbenchStore } from "@/stores/workbench-store";

let mermaidInitialized = false;
function ensureMermaidInit() {
  if (mermaidInitialized) return;
  mermaidInitialized = true;
  const isDark = document.documentElement.classList.contains("dark");
  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? "dark" : "default",
    securityLevel: "loose",
    flowchart: { htmlLabels: true, useMaxWidth: true },
  });
}

function normalizeLatexDelimiters(md: string): string {
  return md
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
    .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`);
}

function MermaidDiagram({ code }: { code: string }) {
  const id = useId().replace(/[:]/g, "_");
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const setZoomMermaidSvg = useWorkbenchStore((s) => s.setZoomMermaidSvg);

  useEffect(() => {
    let active = true;
    ensureMermaidInit();
    mermaid
      .render(`mmd_${id}`, code)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) {
          setErr(e instanceof Error ? e.message : String(e));
        }
      });
    return () => {
      active = false;
    };
  }, [code, id]);

  if (err) {
    return (
      <div className="my-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
        <div className="mb-1.5 font-medium text-amber-300">Mermaid 渲染失败（显示源码）：{err}</div>
        <pre className="overflow-x-auto text-foreground">{code}</pre>
      </div>
    );
  }

  if (!svg) {
    return <div className="my-3 h-32 animate-pulse rounded-lg bg-muted" />;
  }

  return (
    <div className="group relative my-3 rounded-lg border border-border bg-secondary/40 p-3">
      <Button
        size="sm"
        variant="secondary"
        className="absolute right-2 top-2 z-10 opacity-85 hover:opacity-100"
        onClick={() => setZoomMermaidSvg(svg)}
      >
        <Maximize2 className="h-3.5 w-3.5" />
        全屏缩放
      </Button>
      <div
        className="overflow-x-auto [&>svg]:mx-auto [&>svg]:max-w-full cursor-zoom-in"
        onClick={() => setZoomMermaidSvg(svg)}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
}

export function MermaidZoomModal() {
  const svg = useWorkbenchStore((s) => s.zoomMermaidSvg);
  const setSvg = useWorkbenchStore((s) => s.setZoomMermaidSvg);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    if (svg) setScale(1);
  }, [svg]);

  return (
    <Dialog open={Boolean(svg)} onOpenChange={(open) => !open && setSvg(null)}>
      <DialogContent className="max-w-[95vw] h-[88vh] flex flex-col">
        <DialogHeader>
          <div className="flex items-center justify-between pr-8">
            <DialogTitle>Mermaid 架构图预览</DialogTitle>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="outline" onClick={() => setScale((s) => Math.max(0.4, +(s - 0.2).toFixed(1)))}>
                <ZoomOut className="h-3.5 w-3.5" />
              </Button>
              <span className="text-xs text-muted-foreground w-12 text-center">
                {Math.round(scale * 100)}%
              </span>
              <Button size="sm" variant="outline" onClick={() => setScale((s) => Math.min(3, +(s + 0.2).toFixed(1)))}>
                <ZoomIn className="h-3.5 w-3.5" />
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setScale(1)}>
                <RotateCcw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </DialogHeader>
        <div className="flex-1 overflow-auto rounded-lg border border-border bg-background p-4">
          {svg && (
            <div
              className="origin-top-left transition-transform"
              style={{ transform: `scale(${scale})`, width: `${100 / scale}%` }}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function MarkdownView({ markdown }: { markdown: string }) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const normalized = useMemo(() => normalizeLatexDelimiters(markdown), [markdown]);

  return (
    <div className="markdown-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, rehypeHighlight]}
        components={{
          code(props) {
            const { className, children, ...rest } = props;
            const raw = String(children ?? "").replace(/\n$/, "");
            const match = /language-([^\s]+)/.exec(className || "");
            const lang = match?.[1]?.toLowerCase();

            if (lang === "mermaid") {
              return <MermaidDiagram code={raw} />;
            }

            if (className || raw.includes("\n")) {
              const key = raw.slice(0, 32);
              return (
                <div className="relative group my-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="absolute right-2 top-2 h-6 px-2 text-[11px] opacity-0 group-hover:opacity-100 transition-opacity"
                    onClick={() => {
                      void navigator.clipboard.writeText(raw);
                      setCopiedKey(key);
                      setTimeout(() => setCopiedKey(null), 1500);
                    }}
                  >
                    {copiedKey === key ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  </Button>
                  <code className={className} {...rest}>
                    {children}
                  </code>
                </div>
              );
            }

            return (
              <code className={className} {...rest}>
                {children}
              </code>
            );
          },
          pre({ children }) {
            // Avoid double <pre> wrapper around MermaidDiagram
            const child = children as { type?: unknown } | undefined;
            if (child && typeof child === "object" && child.type === MermaidDiagram) {
              return <>{children}</>;
            }
            return <pre>{children}</pre>;
          },
        }}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}
