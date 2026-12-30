import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Minus, Plus, Search } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface PdfProps {
  src: string;
  size: number;
  onError: (message: string) => void;
}

export function WorkspacePdfPreview({ src, size, onError }: PdfProps) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  useEffect(() => {
    let closed = false;
    let task: PDFDocumentLoadingTask | undefined;
    void import("@/lib/pdf-document").then(async ({ loadPdf }) => {
      if (closed) return;
      task = loadPdf(src, size, message => { if (!closed) onError(message); });
      const doc = await task.promise;
      if (!closed) setPdf(doc);
    }).catch(error => {
      if (!closed) onError(error?.name === "PasswordException"
        ? "此 PDF 需要密码，请下载后打开。"
        : "无法打开 PDF，请重新加载或下载后查看。");
    });
    return () => {
      closed = true;
      void task?.destroy();
    };
  }, [src, size, onError]);

  if (!pdf) return <p className="m-auto text-sm text-muted-foreground" role="status">正在打开 PDF…</p>;
  return <PdfPages pdf={pdf} onError={onError} />;
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

function PdfPages({ pdf, onError }: { pdf: PDFDocumentProxy; onError: PdfProps["onError"] }) {
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(100);
  const [width, setWidth] = useState(0);
  const [rendering, setRendering] = useState(true);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"searching" | "found" | "missing" | "error" | null>(null);
  const search = useRef<AbortController | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(viewport.current!);
    return () => {
      observer.disconnect();
      search.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!width) return;
    const target = canvas.current!;
    let cancelled = false;
    let task: RenderTask | undefined;
    let release: (() => void) | undefined;
    setRendering(true);
    void pdf.getPage(page).then(async sheet => {
      if (cancelled) return;
      release = () => sheet.cleanup();
      const base = sheet.getViewport({ scale: 1 });
      const displayWidth = width * zoom / 100;
      // Bound the backing store independently of CSS zoom on high-DPI phones.
      const scale = Math.min(displayWidth * devicePixelRatio / base.width,
        Math.sqrt(5_000_000 / (base.width * base.height)), 8192 / Math.max(base.width, base.height));
      const view = sheet.getViewport({ scale });
      target.width = Math.ceil(view.width);
      target.height = Math.ceil(view.height);
      target.style.width = displayWidth + "px";
      task = sheet.render({ canvas: target, viewport: view });
      await task.promise;
      if (!cancelled) setRendering(false);
    }).catch(() => {
      if (!cancelled) onError("无法显示此页，请重新加载或下载后查看。");
    });
    return () => {
      cancelled = true;
      task?.cancel();
      release?.();
    };
  }, [pdf, page, width, zoom, onError]);

  function goTo(next: number) {
    search.current?.abort();
    setStatus(null);
    setPage(next);
    viewport.current?.scrollTo(0, 0);
  }

  async function findPage() {
    const keyword = normalize(query);
    if (!keyword) return;
    const start = status === "found" ? page : page - 1;
    search.current?.abort();
    const controller = new AbortController();
    search.current = controller;
    setStatus("searching");
    try {
      for (let offset = 0; offset < pdf.numPages; offset++) {
        const index = (start + offset) % pdf.numPages + 1;
        const sheet = await pdf.getPage(index);
        if (controller.signal.aborted) return;
        const text = await sheet.getTextContent();
        if (controller.signal.aborted) return;
        if (normalize(text.items.map(item => "str" in item ? item.str : "").join("")).includes(keyword)) {
          goTo(index);
          setStatus("found");
          return;
        }
      }
      setStatus("missing");
    } catch {
      if (!controller.signal.aborted) setStatus("error");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b px-2 py-1 text-sm tabular-nums">
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="上一页" disabled={page === 1} onClick={() => goTo(page - 1)}><ChevronLeft /></Button>
          <span>{page} / {pdf.numPages}</span>
          <Button variant="ghost" size="icon" aria-label="下一页" disabled={page === pdf.numPages} onClick={() => goTo(page + 1)}><ChevronRight /></Button>
        </div>
        <div className="flex items-center">
          <Button variant="ghost" size="icon" aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}><Minus /></Button>
          <Button variant="ghost" size="sm" aria-label="适应宽度" onClick={() => setZoom(100)}>{zoom}%</Button>
          <Button variant="ghost" size="icon" aria-label="放大" disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}><Plus /></Button>
        </div>
        <form className="flex w-full gap-1 sm:w-64" onSubmit={event => { event.preventDefault(); void findPage(); }}>
          <Input type="search" value={query} aria-label="搜索 PDF" placeholder="搜索 PDF 文字" onChange={event => {
            search.current?.abort();
            setQuery(event.target.value);
            setStatus(null);
          }} />
          <Button type="submit" variant="outline" size="icon" aria-label="查找下一页" disabled={!query.trim()}><Search /></Button>
        </form>
        {status && <p className="w-full text-xs text-muted-foreground" role="status">
          {status === "searching" && "正在搜索…"}
          {status === "found" && `已找到第 ${page} 页`}
          {status === "missing" && "未找到匹配文字，扫描件可能没有文本层。"}
          {status === "error" && "搜索失败，请稍后重试。"}
        </p>}
      </div>
      <div ref={viewport} className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] bg-muted/40 p-2" aria-busy={rendering}>
        {rendering && <p className="text-center text-sm text-muted-foreground" role="status">正在绘制第 {page} 页…</p>}
        <canvas ref={canvas} aria-label={`PDF 第 ${page} 页`} className="mx-auto max-w-none bg-white shadow-sm" hidden={rendering} />
      </div>
    </div>
  );
}
