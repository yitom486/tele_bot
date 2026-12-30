import { createContext, useContext, useRef, type ComponentProps } from "react";
import { useInView } from "motion/react";
import { defaultComponents } from "streamdown";
import { isReaderImage, resolveWorkspaceReference, type ReferencedWorkspaceFile } from "@shared/markdown-links";
import { useReaderImage } from "@/hooks/use-reader-image";
import { Button } from "@/components/ui/button";
import { OpenReaderGallery } from "./turn-reader/ReaderGalleryScope";

export const ReaderImageContext = createContext<{
  sessionId: string | null;
  root?: string;
  files: ReferencedWorkspaceFile[];
  isStreaming: boolean;
}>({ sessionId: null, files: [], isStreaming: false });

function WorkspaceImage({ sessionId, file, alt }: {
  sessionId: string;
  file: ReferencedWorkspaceFile;
  alt: string;
}) {
  const openGallery = useContext(OpenReaderGallery);
  const anchor = useRef<HTMLSpanElement>(null);
  const visible = useInView(anchor, { once: true, margin: "480px 0px" });
  const { src, failure, onError, retry, viaDownload, download, transfer } =
    useReaderImage(sessionId, file.relPath, true, visible);
  if (failure) {
    return (
      <span className="my-2 flex flex-col items-start gap-1 text-sm text-muted-foreground">
        <span role="status">{alt} · 图片读取失败，{failure.reason}</span>
        <span className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" onClick={retry} aria-label={`重试预览 ${file.fileName}`}>
            重试
          </Button>
          {failure.canExport && (
            <Button size="sm" variant="secondary" onClick={viaDownload}
              aria-label={`用下载通道预览 ${file.fileName}`}>
              用下载通道预览
            </Button>
          )}
        </span>
      </span>
    );
  }
  if (!src) {
    return <span ref={anchor} className="my-2 block min-h-16 text-sm text-muted-foreground">
      {alt}{visible ? " · 正在加载图片" : ""}
    </span>;
  }
  return (
    <Button variant="ghost" className="my-2 block h-auto max-w-full cursor-zoom-in p-0"
      aria-label={`查看大图 ${alt}`} title={transfer}
      onClick={() => openGallery?.({ sessionId, file: { ...file, imageAlt: alt }, existing: download ? src : undefined })}>
      <img className="block h-auto max-w-full rounded-lg" src={src} alt={alt} onError={onError} />
    </Button>
  );
}

export function ReaderImage(props: ComponentProps<typeof defaultComponents.img>) {
  const { root, files, sessionId, isStreaming } = useContext(ReaderImageContext);
  const url = typeof props.src === "string" ? props.src : "";
  const file = resolveWorkspaceReference(url, root, true);
  if (file === undefined) return <defaultComponents.img {...props} />;
  const alt = props.alt || file?.fileName || "图片";
  if (isStreaming || !root || !sessionId) {
    return <span className="text-sm text-muted-foreground">{alt} · 等待工作区图片</span>;
  }
  if (!file) {
    return <span className="text-sm text-muted-foreground">
      {alt} · 图片路径无效或格式不受支持，请让 Agent 作为附件重新发送
    </span>;
  }
  if (!isReaderImage(file.fileName) || !files.some((f) => f.relPath === file.relPath)) {
    return <span className="text-sm text-muted-foreground">{alt} · 未提供内联预览</span>;
  }
  return <WorkspaceImage key={`${sessionId}:${file.relPath}`} sessionId={sessionId} file={file} alt={alt} />;
}
