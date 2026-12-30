import { createContext, memo, useContext, type ComponentProps } from "react";
import {
  Download,
  Eye,
  FileArchive,
  FileAudio,
  FileCode2,
  FileText,
  FileVideo,
  Globe,
  Image as ImageIcon,
  Loader2,
  Send,
} from "lucide-react";
import { defaultComponents } from "streamdown";
import { isReaderImage, type ReferencedWorkspaceFile } from "@shared/markdown-links";
import { FileIconDisplay, FileName, fileVariants } from "@/components/assistant-ui/elements/file";
import { Button } from "@/components/ui/button";
import { useReaderFileActions } from "@/hooks/use-reader-file-actions";
import { haptic } from "@/lib/platform";
import { setPreviewReturnFocus, workspacePreviewFormat } from "@/lib/workspace-preview";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { OpenReaderGallery } from "./turn-reader/ReaderGalleryScope";
import { ReaderWorkspaceContext } from "./turn-reader/ReaderWorkspaceContext";

export const CitationContext = createContext<ReadonlyMap<string, ReferencedWorkspaceFile>>(new Map());

function openFilePreview(sessionId: string, path: string, trigger: HTMLElement | null) {
  const store = useWorkbenchStore.getState();
  if (store.selectedSessionId !== sessionId) return;
  haptic("light");
  setPreviewReturnFocus(trigger);
  store.setOpenFilePath(path);
}

function fileIconFor(fileName: string, previewFormat: ReturnType<typeof workspacePreviewFormat>) {
  if (/\.(?:zip|7z|rar|tar|tgz|gz)$/i.test(fileName)) return FileArchive;
  switch (previewFormat) {
    case "html":
      return Globe;
    case "audio":
      return FileAudio;
    case "video":
      return FileVideo;
    case "image":
      return ImageIcon;
    case "code":
      return FileCode2;
    default:
      return FileText;
  }
}

function ReaderFile({ sessionId, file, compact = false }: {
  sessionId: string;
  file: ReferencedWorkspaceFile;
  compact?: boolean;
}) {
  const { fileName, relPath } = file;
  const { disabled, busy, feedback, failed, run } = useReaderFileActions(sessionId, relPath);
  const openGallery = useContext(OpenReaderGallery);
  const preview = (trigger: HTMLElement) => {
    if (openGallery && isReaderImage(fileName)) {
      haptic("light");
      openGallery({ sessionId, file });
    } else {
      openFilePreview(sessionId, relPath, trigger);
    }
  };
  const previewFormat = workspacePreviewFormat(fileName);
  const previewable = previewFormat !== null;
  const Icon = fileIconFor(fileName, previewFormat);
  const buttonClass = compact ? "size-8 text-muted-foreground" : "h-10 min-w-0 flex-1 gap-1.5 text-xs";
  return (
    <span
      aria-busy={busy !== null}
      data-slot={compact ? "tele-file-reference" : "tele-file-citation"}
      className={cn(
        fileVariants({ size: "sm" }), "min-w-0 max-w-full flex-wrap",
        compact
          ? "gap-0.5 bg-muted/40 px-1 py-0.5"
          : "w-full flex-col items-stretch gap-2.5 rounded-xl bg-card p-2.5 text-card-foreground",
      )}
    >
      {compact ? (
        <Button
          variant="ghost"
          size="sm"
          title={previewable ? `预览 ${relPath}` : relPath}
          aria-label={previewable ? `预览 ${fileName}` : fileName}
          onClick={(event) => preview(event.currentTarget)}
          className="min-w-0 max-w-[min(15rem,calc(100%-4.5rem))] shrink gap-1 px-1.5 text-xs hover:text-primary"
        >
          <Icon className={cn("size-3.5 shrink-0", previewFormat === "html" ? "text-primary" : "text-muted-foreground")} />
          <FileName className="font-mono">{fileName}</FileName>
          {previewable && <Eye className="size-3 shrink-0 text-primary/75" aria-hidden />}
        </Button>
      ) : (
        <span className="flex min-w-0 items-center gap-2.5">
          <FileIconDisplay className="grid size-9 place-items-center rounded-lg bg-primary/10 text-primary">
            <Icon className="size-5" />
          </FileIconDisplay>
          <FileName dir="auto" className="overflow-visible text-left text-[13px] leading-snug whitespace-normal [overflow-wrap:anywhere]">
            {fileName}
          </FileName>
          {previewable && (
            <Button
              variant="ghost"
              size="sm"
              className="h-9 px-1.5 text-xs text-primary"
              aria-label={`预览 ${fileName}`}
              onClick={(event) => preview(event.currentTarget)}
            >
              <Eye /> 预览
            </Button>
          )}
        </span>
      )}
      <span className={cn("flex items-center", !compact && "gap-2")}>
        <Button variant={compact ? "ghost" : "secondary"} size={compact ? "icon" : "sm"}
          className={buttonClass} disabled={disabled} onClick={() => run("download")}
          title={`下载 ${fileName}`} aria-label={`下载 ${fileName}`}>
          {busy === "download" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Download />}
          {!compact && (busy === "download" ? "请求下载中" : "下载")}
        </Button>
        <Button variant={compact ? "ghost" : "outline"} size={compact ? "icon" : "sm"}
          className={buttonClass} disabled={disabled} onClick={() => run("chat")}
          title={`将 ${fileName} 发送到 Telegram 对话`} aria-label={`将 ${fileName} 发送到 Telegram 对话`}>
          {busy === "chat" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Send />}
          {!compact && (busy === "chat" ? "正在发送" : "发到对话")}
        </Button>
      </span>
      {feedback && (
        <span role={failed ? "alert" : "status"} className={cn("basis-full px-1 text-xs [overflow-wrap:anywhere]",
          failed ? "text-destructive" : "text-muted-foreground")}>
          {feedback}
        </span>
      )}
    </span>
  );
}

export function ReaderFileLink(props: ComponentProps<typeof defaultComponents.a>) {
  const { sessionId } = useContext(ReaderWorkspaceContext);
  const file = useContext(CitationContext).get(props.href ?? "");
  if (!file || !sessionId) return <defaultComponents.a {...props} />;
  return <ReaderFile key={sessionId + ":" + file.relPath} sessionId={sessionId} file={file} />;
}

export const ReferencedWorkspaceFilesBar = memo(function ReferencedWorkspaceFilesBar({
  files,
}: { files: ReferencedWorkspaceFile[] }) {
  const { sessionId } = useContext(ReaderWorkspaceContext);
  if (!sessionId || !files.length) return null;
  return (
    <div data-slot="tele-referenced-files"
      className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2">
      {files.map((file) => (
        <ReaderFile key={sessionId + ":" + file.relPath} sessionId={sessionId} file={file} compact />
      ))}
    </div>
  );
});
