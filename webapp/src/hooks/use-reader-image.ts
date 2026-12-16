import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { transferLabel } from "@/lib/media-transport";
import { useFileSrc } from "./use-attachment-src";
import { useWorkspaceFileRawBlob } from "./use-queries";
import { downloadImagePreview, inlineImage, previewFailure, rasterType, withPreviewTimeout } from "@/lib/image-preview";

export function useReaderImage(sessionId: string, path: string, thumbnail = false, enabled = true) {
  const [mode, setMode] = useState<"raw" | "inline" | "download">("raw");
  const [decodeFailed, setDecodeFailed] = useState(false);
  const download = mode === "download";
  const raw = useWorkspaceFileRawBlob(sessionId, path, enabled && !download, thumbnail);
  const blob = useMemo(() => {
    const file = raw.data?.blob;
    if (!file || download || !file.size) return undefined;
    const mime = rasterType(file.type);
    if (!mime) return undefined;
    return file.type === mime ? file : file.slice(0, file.size, mime);
  }, [raw.data, download]);
  const url = useFileSrc(mode === "raw" ? blob : undefined);
  const alternate = useQuery({
    queryKey: ["reader-image", sessionId, path, mode, mode === "inline" ? raw.dataUpdatedAt : null],
    queryFn: ({ signal }) => withPreviewTimeout(signal, (request) =>
      download ? downloadImagePreview(sessionId, path, request) : inlineImage(blob!, request)),
    enabled: download || (mode === "inline" && !!blob),
    retry: false,
    refetchOnReconnect: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const src = mode === "raw" ? url : alternate.data;
  const error = download ? alternate.error : raw.error ?? alternate.error;
  const loading = (!download && raw.isFetching) || alternate.isFetching;
  const info = raw.data && !download ? transferLabel(raw.data) + " · " : "";
  const failure = loading ? undefined
    : error ? previewFailure(error)
    : !download && raw.data && !blob ? { reason: info + "图片为空或格式不支持", canExport: true }
    : decodeFailed ? { reason: info + "图片解码失败", canExport: true }
    : undefined;
  return {
    src, failure, download,
    transfer: raw.data && !download ? transferLabel(raw.data) : undefined,
    onError: () => {
      if (mode === "raw") setMode("inline");
      else setDecodeFailed(true);
    },
    retry: () => {
      setDecodeFailed(false);
      setMode("raw");
      void raw.refetch();
    },
    viaDownload: () => {
      setDecodeFailed(false);
      if (download) void alternate.refetch();
      else setMode("download");
    },
  };
}
