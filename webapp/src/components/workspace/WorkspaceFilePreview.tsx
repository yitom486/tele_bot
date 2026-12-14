import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import {
  ArrowLeft,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  Image as ImageIcon,
  Loader2,
  MessageSquarePlus,
  Send,
  WrapText,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  useWorkspaceFile,
  useWorkspaceFileRawBlob,
  useWorkspaceFileRawText,
} from "@/hooks/use-queries";
import { api } from "@/lib/api";
import { haptic, mountPlatformBackButton, triggerPlatformDownload } from "@/lib/platform";
import { WorkspaceCodePreview } from "./WorkspaceCodePreview";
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
        {path && <WorkspaceFileContents key={path} {...props} path={path} />}
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceFileContents({
  sessionId, path, fragment, onOpenFile, onQuote,
}: Pick<WorkspaceFilePreviewProps, "sessionId" | "fragment" | "onOpenFile" | "onQuote"> & { path: string }) {
  const isHtmlFile = /\.(?:html|htm)$/i.test(path);
  const isSvgFile = /\.svg$/i.test(path);
  const isImageFile = /\.(?:png|jpe?g|webp|gif|svg)$/i.test(path);
  const isMarkdownPath = /\.(?:md|markdown|mdown|mkd)$/i.test(path);

  const [showSource, setShowSource] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [exportBusy, setExportBusy] = useState<"download" | "chat" | null>(null);

  const previewingHtml = isHtmlFile && !showSource;
  const previewingImage = isImageFile && !showSource;
  const needTextQuery = !previewingHtml && !previewingImage;

  const query = useWorkspaceFile(sessionId, path, needTextQuery);
  const htmlQuery = useWorkspaceFileRawText(sessionId, path, previewingHtml);
  const imageQuery = useWorkspaceFileRawBlob(sessionId, path, previewingImage);

  const [imageObjectUrl, setImageObjectUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!previewingImage || !imageQuery.data) {
      setImageObjectUrl(null);
      return;
    }
    const url = URL.createObjectURL(imageQuery.data);
    setImageObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [previewingImage, imageQuery.data]);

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
        haptic("success");
        setStatusMsg("已发至聊天");
        return;
      }
      const dl = await triggerPlatformDownload(res.downloadUrl, res.fileName);
      if (!dl.ok && dl.method === "unsupported") {
        await api.exportWorkspaceFile({
          sessionId,
          path,
          deliverToChat: true,
        });
        haptic("success");
        setStatusMsg("已发至聊天");
        return;
      }
      haptic("success");
      setStatusMsg(dl.method === "telegram" ? "下载中" : "已开始下载");
    } catch (err) {
      haptic("error");
      setStatusMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setExportBusy(null);
    }
  };

  if (previewingHtml) {
    return (
      <>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1 sm:px-4">
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setShowSource(true)}>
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
              <Button size="sm" variant="outline" onClick={() => setShowSource(true)}>查看源码</Button>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-hidden bg-white pb-[max(0px,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))]">
            <iframe
              title={path}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={htmlQuery.data}
              className="h-full w-full border-0 bg-white"
            />
          </div>
        )}
      </>
    );
  }

  if (previewingImage) {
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
        {imageQuery.isLoading || !imageObjectUrl ? (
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

  const file = query.data;
  if (query.isLoading) return <p className="p-5 text-muted-foreground" role="status">正在读取文件…</p>;
  if (query.isError || !file) {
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
          <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => setShowSource(false)}>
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
      <div tabIndex={0} aria-label={readingMarkdown ? "文档内容" : "源码内容"}
        className="min-h-0 flex-1 overflow-auto overscroll-contain pb-[max(0.5rem,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {readingMarkdown
          ? <WorkspaceMarkdownPreview content={file.content} path={file.relPath} fragment={fragment} onOpenFile={onOpenFile} />
          : <WorkspaceCodePreview content={file.content} language={markdown ? "markdown" : file.language} wrap={wrap} />}
      </div>
    </>
  );
}
