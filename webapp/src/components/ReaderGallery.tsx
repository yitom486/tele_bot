import { useEffect, useMemo } from "react";
import Lightbox, { useController, useLightboxState } from "yet-another-react-lightbox";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import Counter from "yet-another-react-lightbox/plugins/counter";
import "yet-another-react-lightbox/styles.css";
import "yet-another-react-lightbox/plugins/counter.css";
import type { ReferencedWorkspaceFile } from "@shared/markdown-links";
import { Download, MessageSquarePlus, Send } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { useReaderFileActions } from "@/hooks/use-reader-file-actions";
import { useWorkspaceFileRawBlob } from "@/hooks/use-queries";
import { transferLabel } from "@/lib/media-transport";
import { useReaderImage } from "@/hooks/use-reader-image";
import { mountPlatformBackButton } from "@/lib/platform";
import { Button } from "@/components/ui/button";

type ReaderSlide = {
  type: "workspace";
  file: ReferencedWorkspaceFile;
  sessionId: string;
  existing?: string;
};

declare module "yet-another-react-lightbox" {
  interface SlideTypes { workspace: ReaderSlide }
}

const plugins = [Zoom, Counter];
const labels = {
  Lightbox: "图片浏览", Previous: "上一张", Next: "下一张", Close: "关闭",
  "Zoom in": "放大", "Zoom out": "缩小",
};

function Original({ slide }: { slide: ReaderSlide }) {
  const { file, sessionId, existing } = slide;
  const { src, failure, retry, viaDownload, onError, transfer } =
    useReaderImage(sessionId, file.relPath, false, !existing);
  if (!existing && failure) {
    return (
      <div className="rounded-lg bg-popover p-3 text-sm text-popover-foreground">
        <p role="status" className="mb-2">{failure.reason}</p>
        <Button variant="secondary" onClick={retry}>重试</Button>
        {failure.canExport && <Button variant="ghost" onClick={viaDownload}>用下载通道预览</Button>}
      </div>
    );
  }
  if (!existing && !src) return <span role="status">正在读取原图…</span>;
  return <img className="max-h-full max-w-full object-contain" draggable={false}
    src={existing || src} onError={onError} alt={file.imageAlt || file.fileName} title={transfer} />;
}

function Caption({ slide }: { slide: ReaderSlide }) {
  // Observe the image request already owned by the slide. Never start an extra read.
  const { data } = useWorkspaceFileRawBlob(slide.sessionId, slide.file.relPath, false);
  return (
    <div className="pointer-events-none absolute inset-x-14 bottom-[calc(var(--tg-effective-bottom-inset,0px)+1.5rem)] rounded-lg bg-background/90 px-2 py-1 text-center text-foreground">
      <div className="truncate text-sm font-medium">{slide.file.imageAlt || slide.file.fileName}</div>
      <div className="text-xs text-muted-foreground">
        {slide.existing ? "下载通道" : data ? transferLabel(data) : ""}
      </div>
    </div>
  );
}

function FileActions({ slide, close }: { slide: ReaderSlide; close: () => void }) {
  const { sessionId, file } = slide;
  const { disabled, run, feedback, failed } = useReaderFileActions(sessionId, file.relPath);
  const { focus } = useController();
  const exportFile = (action: "chat" | "download") => {
    // The pressed button becomes disabled during export. Keep arrow keys in the lightbox.
    focus();
    run(action);
  };
  const quote = () => {
    const store = useWorkbenchStore.getState();
    if (store.selectedSessionId !== sessionId) return;
    store.setPendingComposerDraft("请查看图片 `" + file.relPath + "`：");
    close();
  };
  return (
    <div className="flex items-center rounded-lg bg-background/90">
      <Button variant="ghost" size="sm" disabled={disabled} className="size-9 sm:w-auto" title="下载" aria-label="下载"
        onClick={() => exportFile("download")}>
        <Download /><span className="hidden sm:inline">下载</span>
      </Button>
      <Button variant="ghost" size="sm" disabled={disabled} className="size-9 sm:w-auto" title="发到聊天" aria-label="发到聊天"
        onClick={() => exportFile("chat")}>
        <Send /><span className="hidden sm:inline">发到聊天</span>
      </Button>
      <Button variant="ghost" size="sm" className="size-9 sm:w-auto" title="引用到对话" aria-label="引用到对话" onClick={quote}>
        <MessageSquarePlus /><span className="hidden sm:inline">引用到对话</span>
      </Button>
      {feedback && <span role={failed ? "alert" : "status"}
        className="absolute right-2 top-full rounded-md bg-background px-3 py-1 text-xs text-foreground">{feedback}</span>}
    </div>
  );
}

function GalleryActions({ close }: { close: () => void }) {
  const { currentSlide } = useLightboxState();
  return currentSlide?.type === "workspace"
    ? <FileActions key={currentSlide.file.relPath} slide={currentSlide} close={close} />
    : null;
}

interface GalleryProps {
  sessionId: string;
  file: ReferencedWorkspaceFile;
  existing?: string;
  onClose: () => void;
}

export default function ReaderGallery({ sessionId, file, existing, onClose }: GalleryProps) {
  useEffect(() => mountPlatformBackButton(onClose), [onClose]);
  const gallery = useQuery({
    queryKey: ["reader-gallery", sessionId],
    queryFn: async ({ signal }) => {
      const result = await api.listSessionImages(sessionId, signal);
      if (result.sessionId !== sessionId) throw new Error("图片清单与会话不匹配");
      return result.files;
    },
    retry: false, gcTime: 0, staleTime: Infinity,
  });
  const slides = useMemo(() => {
    const files = gallery.data ?? [];
    const listed = files.some(item => item.relPath === file.relPath);
    return (listed ? files : [...files, file]).map((item): ReaderSlide => ({
      type: "workspace", file: item, sessionId, existing: item.relPath === file.relPath ? existing : undefined,
    }));
  }, [gallery.data, file, sessionId, existing]);
  return (
    <Lightbox open close={onClose} plugins={plugins} labels={labels}
      slides={slides} index={slides.findIndex(slide => slide.file.relPath === file.relPath)}
      toolbar={{ buttons: [<GalleryActions key="actions" close={onClose} />, "zoom", "close"] }}
      carousel={{ finite: true, preload: 1 }}
      zoom={{ supports: ["workspace"] }}
      controller={{ closeOnBackdropClick: true }}
      styles={{
        root: {
          "--yarl__button_filter": "none", "--yarl__counter_filter": "none",
          "--yarl__counter_top": "var(--tg-effective-top-inset, 0px)",
          "--yarl__icon_size": "1.5rem",
          "--yarl__counter_padding": "0.5rem 0",
          "--yarl__color_button_disabled": "var(--muted-foreground)",
          "--yarl__color_backdrop": "var(--background)", "--yarl__color_button": "var(--foreground)",
          "--yarl__color_button_active": "var(--primary)", color: "var(--foreground)" },
        slide: {
          paddingTop: "calc(var(--tg-effective-top-inset, 0px) + 3.5rem)",
          paddingBottom: "calc(var(--tg-effective-bottom-inset, 0px) + 4.5rem)",
        },
        toolbar: { paddingTop: "calc(var(--tg-effective-top-inset, 0px) + 0.5rem)" },
        navigationPrev: { top: "auto", bottom: "var(--tg-effective-bottom-inset, 0px)" },
        navigationNext: { top: "auto", bottom: "var(--tg-effective-bottom-inset, 0px)" },
      }}
      render={{
        controls: () => gallery.isError ? (
          <div role="alert" className="absolute inset-x-4 top-[calc(var(--tg-effective-top-inset,0px)+4rem)] mx-auto w-fit rounded-lg bg-popover px-2 text-sm text-popover-foreground">
            会话图片清单加载失败 <Button variant="ghost" onClick={() => void gallery.refetch()}>重试</Button>
          </div>
        ) : undefined,
        slide: ({ slide }) => slide.type === "workspace"
          ? <Original key={slide.file.relPath} slide={slide} /> : undefined,
        slideFooter: ({ slide }) => slide.type === "workspace" ? <Caption slide={slide} /> : undefined,
      }}
    />
  );
}
