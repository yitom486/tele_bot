import { useEffect, useMemo } from "react";
import Lightbox from "yet-another-react-lightbox";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import Counter from "yet-another-react-lightbox/plugins/counter";
import "yet-another-react-lightbox/styles.css";
import "yet-another-react-lightbox/plugins/counter.css";
import type { ReferencedWorkspaceFile } from "@shared/markdown-links";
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

interface GalleryProps {
  sessionId: string;
  files: ReferencedWorkspaceFile[];
  path: string;
  existing?: string;
  onClose: () => void;
}

export default function ReaderGallery({ sessionId, files, path, existing, onClose }: GalleryProps) {
  useEffect(() => mountPlatformBackButton(onClose), [onClose]);
  const slides = useMemo(() => files
    .filter((file) => (file.imageAlt || file.relPath === path) && /\.(png|jpe?g|gif|webp)$/i.test(file.fileName))
    .map((file): ReaderSlide => ({
      type: "workspace", file, sessionId, existing: file.relPath === path ? existing : undefined,
    })), [files, path, sessionId, existing]);
  return (
    <Lightbox open close={onClose} plugins={plugins} labels={labels}
      slides={slides} index={slides.findIndex((slide) => slide.file.relPath === path)}
      carousel={{ finite: true, preload: 1 }}
      zoom={{ supports: ["workspace"] }}
      controller={{ closeOnBackdropClick: true }}
      styles={{
        root: {
          "--yarl__button_filter": "none", "--yarl__counter_filter": "none",
          "--yarl__counter_top": "var(--tg-effective-top-inset, 0px)",
          "--yarl__icon_size": "1.5rem",
          "--yarl__color_button_disabled": "var(--muted-foreground)",
          "--yarl__color_backdrop": "var(--background)", "--yarl__color_button": "var(--foreground)",
          "--yarl__color_button_active": "var(--primary)", color: "var(--foreground)" },
        toolbar: { paddingTop: "calc(var(--tg-effective-top-inset, 0px) + 0.5rem)" },
        navigationPrev: { top: "auto", bottom: "var(--tg-effective-bottom-inset, 0px)" },
        navigationNext: { top: "auto", bottom: "var(--tg-effective-bottom-inset, 0px)" },
      }}
      render={{
        slide: ({ slide }) => slide.type === "workspace"
          ? <Original key={slide.file.relPath} slide={slide} /> : undefined,
        slideFooter: ({ slide }) => slide.type === "workspace" ? <Caption slide={slide} /> : undefined,
      }}
    />
  );
}
