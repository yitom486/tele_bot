import { memo, useEffect, useMemo, useState, type FC } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import { createMermaidPlugin } from "@streamdown/mermaid";
import { Streamdown, type MermaidErrorComponentProps } from "streamdown";
import { Button } from "@/components/ui/button";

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
    download: true,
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
  const ErrorFallback = useMemo(() => makeMermaidErrorComponent(isStreaming), [isStreaming]);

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
  );
});
