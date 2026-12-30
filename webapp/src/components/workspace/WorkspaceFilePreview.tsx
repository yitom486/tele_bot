import { useEffect, useEffectEvent, useMemo, useState, type RefObject } from "react";
import {
  ArrowLeft,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  Image as ImageIcon,
  Info,
  Loader2,
  MessageSquarePlus,
  Send,
  WrapText,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  useWorkspaceFile,
  useWorkspaceFileRawBlob,
  useWorkspaceFileRawText,
} from "@/hooks/use-queries";
import { api } from "@/lib/api";
import { useMediaDownload } from "@/hooks/use-media-download";
import { haptic, mountPlatformBackButton } from "@/lib/platform";
import { WorkspaceStreamPreview } from "./WorkspaceStreamPreview";
import { WorkspaceCodePreview } from "./WorkspaceCodePreview";
import { inspectHtmlPreview, workspacePreviewFormat } from "@/lib/workspace-preview";
import { WorkspaceMarkdownPreview } from "./WorkspaceMarkdownPreview";

interface WorkspaceFilePreviewProps {
  sessionId: string;
  path: string | null;
  fragment: string;
  canGoBack: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
  onBack: () => void;
  onOpenFile: (path: string, fragment: string) => void;
  onQuote: (path: string) => void;
}

export function WorkspaceFilePreview(props: WorkspaceFilePreviewProps) {
  const { path, canGoBack, returnFocus, onClose, onBack } = props;
  const open = path !== null;
  const handleNativeBack = useEffectEvent(onBack);
  useEffect(() => {
    if (open) return mountPlatformBackButton(() => handleNativeBack());
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={(visible) => { if (!visible) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        finalFocus={() => returnFocus.current}
        showCloseButton={false}
        className="top-0 left-0 flex h-[min(var(--app-viewport-height,100dvh),100dvh)] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 sm:top-1/2 sm:left-1/2 sm:h-[min(86dvh,52rem)] sm:max-w-5xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 pb-1.5 pt-[calc(0.375rem+var(--tg-effective-top-inset,0px))] sm:px-4 sm:pt-2">
          {canGoBack && (
            <Button size="icon" variant="ghost" className="size-11 shrink-0 sm:size-8" onClick={onBack} aria-label="上一个文件">
              <ArrowLeft />
            </Button>
          )}
          <DialogTitle className="min-w-0 flex-1 truncate font-mono text-sm" title={path ?? undefined}>
            {path ?? "文件预览"}
          </DialogTitle>
          <DialogClose render={<Button variant="ghost" className="h-11 shrink-0 gap-1 px-2 sm:h-8" />} aria-label="关闭预览">
            <X />
            关闭
          </DialogClose>
        </div>
        {path && <WorkspaceFileContents key={JSON.stringify([props.sessionId, path])} {...props} path={path} />}
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceFileContents({
  sessionId, path, fragment, onOpenFile, onQuote,
}: Pick<WorkspaceFilePreviewProps, "sessionId" | "fragment" | "onOpenFile" | "onQuote"> & { path: string }) {
  const format = workspacePreviewFormat(path);
  const isHtmlFile = format === "html";
  const isSvgFile = /\.svg$/i.test(path);
  const streamed = format === "video" || format === "audio" || format === "pdf";
  const isImageFile = format === "image";
  const isMarkdownPath = format === "markdown";

  const [showSource, setShowSource] = useState(false);
  const [htmlViewMode, setHtmlViewMode] = useState<"auto" | "preview" | "source">("auto");
  const [wrap, setWrap] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [exportBusy, setExportBusy] = useState<"download" | "chat" | null>(null);

  const previewingImage = isImageFile && !showSource;
  const needHtmlRawQuery = isHtmlFile;
  const htmlQuery = useWorkspaceFileRawText(sessionId, path, needHtmlRawQuery);
  const htmlInspection = useMemo(
    () => (isHtmlFile && htmlQuery.data !== undefined ? inspectHtmlPreview(htmlQuery.data) : null),
    [isHtmlFile, htmlQuery.data],
  );
  const htmlAutoSource = isHtmlFile && htmlViewMode === "auto" && htmlInspection?.kind === "bundler_entry";
  const htmlShowingSource =
    isHtmlFile && (htmlViewMode === "source" || htmlAutoSource);
  const previewingHtml = isHtmlFile && !htmlShowingSource;
  const needTextQuery = !isHtmlFile && !previewingImage && !streamed;

  const query = useWorkspaceFile(sessionId, path, needTextQuery || (isHtmlFile && htmlShowingSource && htmlQuery.data === undefined));
  const imageQuery = useWorkspaceFileRawBlob(sessionId, path, previewingImage);

  const [imageObjectUrl, setImageObjectUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!previewingImage || !imageQuery.data) {
      setImageObjectUrl(null);
      return;
    }
    const url = URL.createObjectURL(imageQuery.data.blob);
    setImageObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [previewingImage, imageQuery.data]);

  const download = useMediaDownload(sessionId);
  const handleExport = async (deliverToChat: boolean) => {
    if (exportBusy) return;
    setExportBusy(deliverToChat ? "chat" : "download");
    setStatusMsg("");
    haptic("light");
    try {
      const res = await api.exportWorkspaceFile({
        sessionId,
        path,
        deliverToChat,
      });
      if (deliverToChat) {
        if (!res.sentToChat) throw new Error("未收到对话投递确认");
        haptic("success");
        setStatusMsg("已发至聊天");
        return;
      }
      setStatusMsg(await download(res));
    } catch (err) {
      haptic("error");
      setStatusMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setExportBusy(null);
    }
  };

  const formatHtmlRefs = (refs: string[]) =>
    refs.length <= 2 ? refs.join("、") : `${refs.slice(0, 2).join("、")} 等 ${refs.length} 项`;

  if (previewingHtml) {
    return (
      <>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1 sm:px-4">
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setHtmlViewMode("source")}>
            <Code2 /> 查看源码
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(false)}
          >
            {exportBusy === "download" ? <Loader2 className="size-3.5 animate-spin" /> : <Download />}
            下载
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(true)}
          >
            {exportBusy === "chat" ? <Loader2 className="size-3.5 animate-spin" /> : <Send />}
            发到聊天
          </Button>
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => onQuote(path)}>
            <MessageSquarePlus /> 引用到对话
          </Button>
          <span className="text-xs text-muted-foreground" role="status">{statusMsg}</span>
        </div>
        {htmlQuery.isLoading ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-5 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" />
            正在加载页面预览…
          </div>
        ) : htmlQuery.isError || htmlQuery.data === undefined ? (
          <div className="space-y-3 p-5">
            <p className="text-sm text-muted-foreground" role="alert">
              无法渲染此 HTML 文件（{htmlQuery.error instanceof Error ? htmlQuery.error.message : "加载失败"}）。你可以切换查看源码或直接下载。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => void htmlQuery.refetch()}>重试</Button>
              <Button size="sm" variant="outline" onClick={() => setHtmlViewMode("source")}>查看源码</Button>
            </div>
          </div>
        ) : (
          <>
            {htmlInspection && htmlInspection.kind !== "standalone" && (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Info className="size-3.5 shrink-0" />
                  <span className="truncate">
                    沙箱仅渲染单文件 HTML，未加载本地资源（{formatHtmlRefs(htmlInspection.refs)}）
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 px-2 text-xs"
                  onClick={() => setHtmlViewMode("source")}
                >
                  查看源码
                </Button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-hidden bg-white pb-[max(0px,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))]">
              <iframe
                title={path}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={htmlQuery.data}
                className="h-full w-full border-0 bg-white"
              />
            </div>
          </>
        )}
      </>
    );
  }

  if (previewingImage || streamed) {
    return (
      <>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1 sm:px-4">
          {isSvgFile && (
            <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setShowSource(true)}>
              <Code2 /> 查看源码
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(false)}
          >
            {exportBusy === "download" ? <Loader2 className="size-3.5 animate-spin" /> : <Download />}
            下载
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 gap-1"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(true)}
          >
            {exportBusy === "chat" ? <Loader2 className="size-3.5 animate-spin" /> : <Send />}
            发到聊天
          </Button>
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => onQuote(path)}>
            <MessageSquarePlus /> 引用到对话
          </Button>
          <span className="text-xs text-muted-foreground" role="status">{statusMsg}</span>
        </div>
        {streamed ? (
          <WorkspaceStreamPreview kind={format} sessionId={sessionId} path={path} />
        ) : imageQuery.isLoading || !imageObjectUrl ? (
          imageQuery.isError ? (
            <div className="space-y-3 p-5">
              <p className="text-sm text-muted-foreground" role="alert">无法加载图片预览。</p>
              <Button size="sm" variant="outline" onClick={() => void imageQuery.refetch()}>重试</Button>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center gap-2 p-5 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" />
              正在加载图片…
            </div>
          )
        ) : (
          <div className="min-h-0 flex-1 overflow-auto p-4 pb-[max(1rem,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))] flex items-center justify-center bg-muted/20">
            <img
              src={imageObjectUrl}
              alt={path}
              className="max-h-full max-w-full rounded-md border border-border/60 object-contain"
            />
          </div>
        )}
      </>
    );
  }

  const file =
    isHtmlFile && htmlQuery.data !== undefined
      ? {
          relPath: path,
          language: "html",
          content: htmlQuery.data,
          truncated: false,
          isBinary: false,
        }
      : query.data;
  if (!file && query.isLoading) return <p className="p-5 text-muted-foreground" role="status">正在读取文件…</p>;
  if (!file || (!isHtmlFile && query.isError)) {
    return (
      <div className="space-y-3 p-5">
        <p className="text-muted-foreground" role="alert">无法读取此文件。它可能已移动或不在工作区内。</p>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>重试</Button>
      </div>
    );
  }
  if (file.isBinary) {
    return (
      <div className="space-y-3 p-5">
        <p className="text-sm text-muted-foreground">此文件为二进制格式，无法直接预览文本。</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-9 gap-1.5"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(false)}
          >
            {exportBusy === "download" ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
            下载文件
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-9 gap-1.5"
            disabled={exportBusy !== null}
            onClick={() => void handleExport(true)}
          >
            {exportBusy === "chat" ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
            发到聊天
          </Button>
          <Button variant="ghost" size="sm" className="h-9 gap-1.5" onClick={() => onQuote(file.relPath)}>
            <MessageSquarePlus className="size-3.5" /> 引用到对话
          </Button>
        </div>
        {statusMsg && <p className="text-xs text-muted-foreground" role="status">{statusMsg}</p>}
      </div>
    );
  }

  const markdown = file.language === "markdown" || isMarkdownPath;
  const readingMarkdown = markdown && !showSource;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1 sm:px-4">
        {isHtmlFile && (
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setHtmlViewMode("preview")}>
            <Eye /> 页面预览
          </Button>
        )}
        {isSvgFile && (
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setShowSource(false)}>
            <ImageIcon /> 图片预览
          </Button>
        )}
        {markdown && (
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setShowSource(!showSource)}>
            {readingMarkdown ? <Code2 /> : <FileText />}
            {readingMarkdown ? "查看源码" : "文档预览"}
          </Button>
        )}
        {!readingMarkdown && (
          <Button variant="ghost" size="sm" className="h-9 gap-1 aria-pressed:bg-accent aria-pressed:text-accent-foreground" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
            <WrapText /> 自动换行
          </Button>
        )}
        <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => {
          void (async () => {
            try {
              await navigator.clipboard.writeText(file.content);
              setStatusMsg("已复制");
            } catch {
              setStatusMsg("复制失败");
            }
          })();
        }}>
          <Copy /> {file.truncated ? "复制已加载内容" : "复制"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-9 gap-1"
          disabled={exportBusy !== null}
          onClick={() => void handleExport(false)}
        >
          {exportBusy === "download" ? <Loader2 className="size-3.5 animate-spin" /> : <Download />}
          下载
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-9 gap-1"
          disabled={exportBusy !== null}
          onClick={() => void handleExport(true)}
        >
          {exportBusy === "chat" ? <Loader2 className="size-3.5 animate-spin" /> : <Send />}
          发到聊天
        </Button>
        <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => onQuote(file.relPath)}>
          <MessageSquarePlus /> 引用到对话
        </Button>
        {file.truncated && <Badge variant="outline">已截断预览</Badge>}
        <span className="text-xs text-muted-foreground" role="status">{statusMsg}</span>
      </div>
      {htmlAutoSource && htmlInspection?.kind === "bundler_entry" && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-800 dark:text-sky-200"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Info className="size-3.5 shrink-0" />
            <span className="truncate">
              检测到源码入口（{formatHtmlRefs(htmlInspection.refs)}），沙箱无法编译执行，已默认展示源码
            </span>
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2 text-xs"
            onClick={() => setHtmlViewMode("preview")}
          >
            页面预览
          </Button>
        </div>
      )}
      <ScrollArea
        orientation={readingMarkdown || wrap ? "vertical" : "both"}
        className="min-h-0 flex-1"
        viewportClassName="focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        viewportProps={{ "aria-label": readingMarkdown ? "文档内容" : "源码内容" }}
      >
        <div className="pb-[max(0.5rem,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))]">
          {readingMarkdown
            ? <WorkspaceMarkdownPreview sessionId={sessionId} content={file.content} path={file.relPath} fragment={fragment} onOpenFile={onOpenFile} />
            : <WorkspaceCodePreview content={file.content} language={markdown ? "markdown" : file.language} wrap={wrap} />}
        </div>
      </ScrollArea>
    </>
  );
}
