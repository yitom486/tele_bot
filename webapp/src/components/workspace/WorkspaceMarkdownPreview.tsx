import { isValidElement, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInView } from "motion/react";
import { parseMarkdown } from "@tanstack/markdown/parser";
import { Markdown, type MarkdownComponents } from "@tanstack/markdown/react";
import { WorkspaceCodePreview } from "./WorkspaceCodePreview";
import { resolveWorkspaceMarkdownLink, workspacePreviewFormat } from "@/lib/workspace-preview";
import { normalizeWorkspaceMath } from "@/lib/markdown-preprocess";
import { workspaceMath } from "@/lib/workspace-math";
import { useWorkspaceFileRawBlob } from "@/hooks/use-queries";
import { useFileSrc } from "@/hooks/use-attachment-src";

const Diagram = lazy(() => import("./WorkspaceDiagram").catch(() => ({
  default: ({ source }: { source: string }) => <pre className="overflow-auto">{source}</pre>,
})));
const Formula = lazy(() => import("./WorkspaceFormula").catch(() => ({
  default: ({ formula }: { formula: string }) => <span>{formula}</span>,
})));

function DocumentImage({ sessionId, path, alt }: { sessionId: string; path: string; alt: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const visible = useInView(ref, { once: true, margin: "480px 0px" });
  const raw = useWorkspaceFileRawBlob(sessionId, path, visible, !/\.svg$/i.test(path));
  const blob = raw.data?.blob;
  const src = useFileSrc(blob?.type.startsWith("image/") ? blob : undefined);
  const [failed, setFailed] = useState(false);
  return (
    <span ref={ref} className="inline-block max-w-full align-middle">
      {failed || raw.isError || (blob && !blob.type.startsWith("image/"))
        ? <span className="text-muted-foreground">{alt} · 图片读取失败</span>
        : src ? <img src={src} alt={alt} onError={() => setFailed(true)} className="h-auto max-w-full rounded-md" />
          : <span className="block min-h-8 text-muted-foreground">{alt}</span>}
    </span>
  );
}

const markdownClasses = [
  "mx-auto w-full max-w-3xl [overflow-wrap:anywhere] px-4 py-5 text-sm leading-7 sm:px-7",
  "[&_h1]:mb-4 [&_h1]:text-2xl [&_h1]:font-semibold",
  "[&_h2]:mt-7 [&_h2]:mb-2 [&_h2]:text-xl [&_h2]:font-semibold",
  "[&_h3]:mt-5 [&_h3]:text-base [&_h3]:font-semibold",
  "[&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold",
  "[&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ol]:my-3 [&_ol]:list-decimal",
  "[&_ul]:ps-6 [&_ol]:ps-6 [&_li_p]:my-1 [&_li_li]:my-0",
  "[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2",
  "[&_blockquote]:my-4 [&_blockquote]:border-s-2 [&_blockquote]:border-border [&_blockquote]:ps-4",
  "[&_hr]:my-5 [&_hr]:border-border [&_th]:bg-muted",
  "[&_th]:border [&_td]:border [&_th]:border-border [&_td]:border-border",
  "[&_th]:px-3 [&_td]:px-3 [&_th]:py-1 [&_td]:py-1 [&_th]:text-start",
  "[&_code:not(pre_code)]:rounded [&_code:not(pre_code)]:bg-muted [&_code:not(pre_code)]:px-1",
].join(" ");

export function WorkspaceMarkdownPreview({
  sessionId,
  content,
  path,
  fragment,
  onOpenFile,
}: {
  sessionId: string;
  content: string;
  path: string;
  fragment: string;
  onOpenFile: (path: string, fragment: string) => void;
}) {
  const articleRef = useRef<HTMLElement>(null);
  const document = useMemo(() => {
    const used = new Set<string>();
    return parseMarkdown(normalizeWorkspaceMath(content), {
      allowHtml: false,
      extensions: [workspaceMath],
      headingIds(text) {
        const base = text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-") || "section";
        let slug = base;
        for (let suffix = 1; used.has(slug); suffix++) slug = `${base}-${suffix}`;
        used.add(slug);
        return slug;
      },
    });
  }, [content]);

  const scrollToHeading = useCallback((id: string) => {
    articleRef.current?.querySelector(`#${CSS.escape(id)}`)?.scrollIntoView({ block: "start" });
  }, []);

  useEffect(() => {
    if (fragment) scrollToHeading(fragment);
  }, [document, fragment, scrollToHeading]);

  const components = useMemo<MarkdownComponents>(() => ({
    "workspace-formula"({ formula, display }: { formula: string; display: string }) {
      return <Suspense fallback={<span>{formula}</span>}><Formula formula={formula} display={display} /></Suspense>;
    },
    a({ href, children, title }) {
      const link = href ? resolveWorkspaceMarkdownLink(path, href) : null;
      if (!link) return <span>{children}</span>;
      if (link.kind === "external") {
        return <a href={link.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
      }
      return (
        <a href={href} title={title} onClick={(event) => {
          event.preventDefault();
          if (link.kind === "anchor") scrollToHeading(link.fragment);
          else onOpenFile(link.path, link.fragment);
        }}>
          {children}
        </a>
      );
    },
    img({ src, alt }) {
      const link = typeof src === "string" && resolveWorkspaceMarkdownLink(path, src);
      if (link && link.kind === "file" && workspacePreviewFormat(link.path) === "image") {
        return <DocumentImage key={sessionId + ":" + link.path} sessionId={sessionId} path={link.path} alt={alt || link.path} />;
      }
      if (link && link.kind === "external" && link.href.startsWith("https://")) {
        return <img src={link.href} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" className="h-auto max-w-full rounded-md" />;
      }
      return alt ? <span>{alt}</span> : null;
    },
    table({ children }) {
      return <div className="my-4 max-w-full overflow-x-auto"><table className="w-max min-w-full border-collapse">{children}</table></div>;
    },
    pre({ children }) {
      if (!isValidElement<{ children?: unknown; className?: string }>(children) || typeof children.props.children !== "string") {
        return <pre className="my-4 overflow-auto rounded-md bg-muted p-3">{children}</pre>;
      }
      const language = children.props.className?.replace(/^language-/, "") || "plaintext";
      if (language.toLowerCase() === "math" && children.props.children.length <= 8192) {
        return (
          <Suspense fallback={<pre className="overflow-auto">{children.props.children}</pre>}>
            <Formula formula={children.props.children} display="block" />
          </Suspense>
        );
      }
      if (language.toLowerCase() === "mermaid") {
        return (
          <Suspense fallback={<p className="text-muted-foreground">正在渲染 Mermaid 图表…</p>}>
            <Diagram source={children.props.children} />
          </Suspense>
        );
      }
      return (
        <div className="my-4 max-h-[24rem] max-w-full overflow-auto rounded-md border bg-muted/40">
          <WorkspaceCodePreview
            content={children.props.children}
            language={language}
          />
        </div>
      );
    },
  }), [sessionId, onOpenFile, path, scrollToHeading]);

  return (
    <article ref={articleRef} className={markdownClasses}>
      <Markdown allowHtml={false} components={components}>{document}</Markdown>
    </article>
  );
}
