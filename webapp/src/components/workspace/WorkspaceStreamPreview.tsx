import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { StreamFormat } from "@shared/preview-formats";
import { AudioPlayer, VideoPlayer } from "@/components/assistant-ui/elements/media-player";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { WorkspacePdfPreview } from "./WorkspacePdfPreview";

const labels = { video: "视频", audio: "音频", pdf: "PDF" };

interface PreviewProps {
  sessionId: string;
  path: string;
  kind: StreamFormat["kind"];
}

export function WorkspaceStreamPreview({ sessionId, path, kind }: PreviewProps) {
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<{ url: string; size: number }>();
  const [error, setError] = useState("");
  const label = labels[kind];
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void api.openPreview(sessionId, path, controller.signal).then(value => {
      if (controller.signal.aborted) return api.closePreview(value.url);
      url = value.url;
      setPreview(value);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "无法加载文件。");
    });
    return () => {
      controller.abort();
      if (url) void api.closePreview(url);
    };
  }, [sessionId, path, attempt]);

  if (!error && preview && kind === "pdf") return <WorkspacePdfPreview src={preview.url} size={preview.size} onError={setError} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-auto bg-muted/20 px-3 py-4 pb-[max(1rem,var(--tg-effective-bottom-inset,0px),env(safe-area-inset-bottom))]">
      {error ? (
        <>
          <p className="mt-auto max-w-sm text-center text-sm text-muted-foreground" role="alert">{error}</p>
          <Button variant="outline" className="mb-auto" size="sm" onClick={() => {
            setPreview(undefined);
            setError("");
            setAttempt(n => n + 1);
          }}>重新加载{label}</Button>
        </>
      ) : preview && kind !== "pdf" ? (
        <Playback kind={kind} src={preview.url} title={path.split("/").pop() ?? path} onError={setError} />
      ) : (
        <p className="my-auto flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" />正在加载{label}…
        </p>
      )}
    </div>
  );
}

function Playback({ kind, src, title, onError }: {
  kind: "audio" | "video"; src: string; title: string; onError: (message: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [speed, setSpeed] = useState(1);
  return (
    <div ref={container} className="my-auto flex w-full shrink-0 flex-col items-center gap-3"
      onRateChangeCapture={event => {
        if (event.target instanceof HTMLMediaElement) setSpeed(event.target.playbackRate);
      }}
      onErrorCapture={event => {
        const media = event.target;
        if (!(media instanceof HTMLMediaElement)) return;
        onError(media.error?.code === MediaError.MEDIA_ERR_DECODE
          ? labels[kind] + "解码失败，请下载后使用本地播放器打开。"
          : "无法播放该" + labels[kind] + "，可能是浏览器不支持此格式或预览已过期。请重新加载或下载后播放。");
      }}
    >
      {kind === "audio" ? <AudioPlayer src={src} title={title} /> : (
        <VideoPlayer ratio="auto" src={src} title={title}
          className="max-w-full [&_video]:max-h-[min(65dvh,36rem)] [&_video]:w-full [&_video]:bg-black [&_video]:object-contain" />
      )}
      <div className="flex flex-wrap justify-center gap-1" role="group" aria-label="播放速度">
        {[0.75, 1, 1.25, 1.5, 2].map(rate => (
          <Button key={rate} size="sm" className="h-9" aria-label={`播放速度 ${rate} 倍`}
            variant={speed === rate ? "secondary" : "ghost"} aria-pressed={speed === rate}
            onClick={() => {
              const media = container.current?.querySelector<HTMLMediaElement>(kind);
              if (media) media.playbackRate = rate;
            }}>{rate}×</Button>
        ))}
      </div>
    </div>
  );
}
