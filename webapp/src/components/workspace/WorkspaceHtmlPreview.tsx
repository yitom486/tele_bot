import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check, Code2, Download, Ellipsis, Maximize2, MessageSquarePlus, Minimize2, Minus,
  Monitor, Plus, RefreshCw, Send, Smartphone, Tablet, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api";
import { frameDocument } from "@/lib/html-preview-frame";
import type { HtmlPreviewInspection } from "@/lib/workspace-preview";

const views = [
  { name: "自适应", icon: Smartphone, width: 0, height: 0 },
  { name: "横屏", icon: Tablet, width: 844, height: 390 },
  { name: "桌面", icon: Monitor, width: 1280, height: 800 },
] as const;
type Assets =
  | { kind: "off" | "loading" | "failed" }
  | { kind: "ready"; original: string; content: string; missed: number };

interface Props {
  sessionId: string;
  path: string;
  html: string;
  inspection: HtmlPreviewInspection;
  expanded: boolean;
  onExpand: (value: boolean) => void;
  onSource: () => void;
  onExport: (toChat: boolean) => void;
  onQuote: () => void;
  exporting: boolean;
  status: string;
  onRefresh: () => void;
}

function clampZoom(value: number) {
  return Math.min(300, Math.max(50, Math.round(value)));
}

export function WorkspaceHtmlPreview(props: Props) {
  const { path, sessionId, html, inspection, expanded, onExpand } = props;
  const [assets, setAssets] = useState<Assets>({ kind: "off" });
  const [view, setView] = useState<typeof views[number]>(views[0]);
  const [zoom, setZoom] = useState(100);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<"empty" | "resource" | { line: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const area = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  const pinchBase = useRef(100);
  const startPinch = useEffectEvent(() => { pinchBase.current = zoom; });
  const loading = assets.kind === "loading";
  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    void import("@/lib/html-preview-assets").then(({ embedHtmlAssets }) =>
      embedHtmlAssets(html, path, async (file, signal) =>
        (await api.readFileRawBlob(sessionId, file, signal)).blob, controller.signal),
    ).then(result => {
      if (!controller.signal.aborted) setAssets({ kind: "ready", original: html, ...result });
    }).catch(() => {
      if (!controller.signal.aborted) setAssets({ kind: "failed" });
    });
    return () => controller.abort();
  }, [loading, html, sessionId, path]);

  const staticMode = assets.kind === "ready" && assets.original === html;
  const source = staticMode ? assets.content : html;
  const doc = useMemo(() => frameDocument(source, staticMode), [source, staticMode]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ width: Math.floor(width), height: Math.floor(height) });
    });
    observer.observe(area.current!);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    setNotice(null);
    const report = (event: MessageEvent<unknown>) => {
      if (!iframe.current || event.source !== iframe.current.contentWindow || event.origin !== "null") return;
      const data = event.data;
      if (!data || typeof data !== "object" || !("htmlPreview" in data) || !("value" in data) ||
          typeof data.value !== "number" || !Number.isFinite(data.value)) return;
      switch (data.htmlPreview) {
        case "start": startPinch(); break;
        case "pinch": setZoom(clampZoom(pinchBase.current * data.value)); break;
        case "script": {
          const line = Number.isSafeInteger(data.value) && data.value > 0 && data.value < 10000000 ? data.value : 0;
          setNotice(previous => typeof previous === "object" && previous ? previous : { line });
          break;
        }
        case "resource": setNotice(previous => previous ?? "resource"); break;
        case "empty": setNotice(previous => previous ?? "empty"); break;
        case "content": setNotice(previous => previous === "empty" ? null : previous); break;
      }
    };
    window.addEventListener("message", report);
    return () => window.removeEventListener("message", report);
  }, [doc, reload]);

  const warning = notice === "empty" ? "未检测到可见内容，可重新加载或查看源码。"
    : notice === "resource" ? "部分图片、样式或脚本未能加载。"
    : notice ? `页面脚本运行出错${notice.line ? "（第 " + notice.line + " 行）" : ""}，部分内容可能无法显示。` : "";
  const fit = view.width ? Math.min(1, size.width / view.width, size.height / view.height) : 1;
  const scale = fit * zoom / 100;
  const width = view.width || size.width / Math.min(1, scale);
  const height = view.height || size.height / scale;
  const local = inspection.kind === "local_assets" && !/^(?:\/|[a-z][\w+.-]*:)/i.test(path) &&
    inspection.refs.some(ref => !ref.startsWith("/") && /\.(?:css|png|jpe?g|gif|webp|svg)(?:[?#]|$)/i.test(ref));
  const refresh = () => {
    setAssets({ kind: "off" });
    setReload(n => n + 1);
    props.onRefresh();
  };
  return (
    <>
      {!expanded && (
        <div className="flex shrink-0 items-center justify-between gap-0.5 border-b px-1.5 py-1">
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" className="h-9 px-1.5" aria-label="切换视口" />}>
              <view.icon /><span className="text-xs">{view.name}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-48">
              {views.map(option => (
                <DropdownMenuItem key={option.name} className="h-10" onClick={() => {
                  setView(option);
                  setZoom(100);
                  area.current?.scrollTo(0, 0);
                }}>
                  <option.icon />{option.name}
                  {option.width > 0 && <span className="text-xs text-muted-foreground">{option.width} × {option.height}</span>}
                  {view === option && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex items-center">
            <Button variant="ghost" size="icon" aria-label="缩小页面" disabled={zoom <= 50} onClick={() => setZoom(clampZoom(zoom - 25))}><Minus /></Button>
            <Button variant="ghost" size="sm" className="h-9 w-12 tabular-nums" aria-label="重置缩放" onClick={() => setZoom(100)}>{zoom}%</Button>
            <Button variant="ghost" size="icon" aria-label="放大页面" disabled={zoom >= 300} onClick={() => setZoom(clampZoom(zoom + 25))}><Plus /></Button>
          </div>
          <div className="flex items-center">
            <Button variant="ghost" size="icon" aria-label="查看源码" title="查看源码" onClick={props.onSource}><Code2 /></Button>
            <Button variant="ghost" size="icon" aria-label="全屏阅读" title="全屏阅读" onClick={() => onExpand(true)}><Maximize2 /></Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="文件操作" />}><Ellipsis /></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem className="h-10" onClick={refresh}><RefreshCw />重新加载</DropdownMenuItem>
                <DropdownMenuItem className="h-10" disabled={props.exporting} onClick={() => props.onExport(false)}><Download />下载</DropdownMenuItem>
                <DropdownMenuItem className="h-10" disabled={props.exporting} onClick={() => props.onExport(true)}><Send />发到聊天</DropdownMenuItem>
                <DropdownMenuItem className="h-10" onClick={props.onQuote}><MessageSquarePlus />引用到对话</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}
      {!expanded && inspection.kind !== "standalone" && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/60 px-3 py-1 text-xs text-muted-foreground">
          <span>{staticMode
            ? "静态预览 · 已停用脚本和外部请求" + (assets.missed ? `，${assets.missed} 项未加载` : "")
            : assets.kind === "failed" ? "读取本地资源失败"
            : local ? "可在静态预览中加载本地资源" : "沙箱仅渲染单文件 HTML，本地依赖未加载"}</span>
          {local && <Button size="sm" variant="outline" onClick={() => setAssets({ kind: staticMode || loading ? "off" : "loading" })}>
            {staticMode ? "返回原页" : loading ? "取消加载" : "加载图片和样式"}
          </Button>}
        </div>
      )}
      {!expanded && (notice || props.status || props.exporting) && (
        <div role="status" className="flex shrink-0 items-center justify-between gap-1 border-b px-3 py-1 text-xs text-muted-foreground">
          {props.exporting ? "正在处理文件…" : props.status || warning}
          {notice && !props.status && <>
            <Button variant="outline" size="sm" onClick={refresh}>重新加载</Button>
            <Button variant="ghost" size="icon-sm" aria-label="关闭提示" onClick={() => setNotice(null)}><X /></Button>
          </>}
        </div>
      )}
      <div ref={area} className="relative min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/60">
        {scale > 0 && width > 0 && height > 0 && (
          <div className="mx-auto overflow-hidden" style={{ width: width * scale, height: height * scale }}>
            <iframe key={String(staticMode) + reload} ref={iframe} title={path} sandbox="allow-scripts" referrerPolicy="no-referrer"
              srcDoc={doc} className="block origin-top-left border-0 bg-[Canvas] [color-scheme:light_dark]"
              style={{ width, height, transform: `scale(${scale})` }} />
          </div>
        )}
      </div>
      <div className="shrink-0 h-[max(var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))]" />
      {expanded && <Button size="icon-lg" variant="outline" aria-label="退出全屏阅读"
        className="absolute right-3 top-[calc(0.75rem+var(--tg-effective-top-inset,0px))] rounded-full bg-background/90 shadow-sm"
        onClick={() => onExpand(false)}><Minimize2 /></Button>}
    </>
  );
}
