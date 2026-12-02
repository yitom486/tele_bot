import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import { ArrowLeft, Code2, Copy, FileText, MessageSquarePlus, WrapText, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceFile } from "@/hooks/use-queries";
import { mountPlatformBackButton } from "@/lib/platform";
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
        className="top-0 left-0 flex h-[min(var(--tg-viewport-stable-height,100dvh),100dvh)] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 sm:top-1/2 sm:left-1/2 sm:h-[min(86dvh,52rem)] sm:max-w-5xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl"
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
  const query = useWorkspaceFile(sessionId, path);
  const [showSource, setShowSource] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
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
  if (file.isBinary) return <p className="p-5 text-muted-foreground">此文件为二进制格式，无法预览文本。</p>;

  const markdown = file.language === "markdown" || /\.(?:md|markdown|mdown|mkd)$/i.test(file.relPath);
  const readingMarkdown = markdown && !showSource;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1 sm:px-4">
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
              setCopyStatus("已复制");
            } catch {
              setCopyStatus("复制失败");
            }
          })();
        }}>
          <Copy /> {file.truncated ? "复制已加载内容" : "复制"}
        </Button>
        <Button variant="ghost" size="sm" className="h-9 gap-1" onClick={() => onQuote(file.relPath)}>
          <MessageSquarePlus /> 引用到对话
        </Button>
        {file.truncated && <Badge variant="outline">已截断预览</Badge>}
        <span className="text-xs text-muted-foreground" role="status">{copyStatus}</span>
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
