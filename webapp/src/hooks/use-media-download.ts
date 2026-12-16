import { useCallback, useEffect, useRef } from "react";
import { saveExport } from "@/lib/media-download";
import type { WorkspaceFileExportResponseDto } from "@shared/contracts";

export function useMediaDownload(sessionId: string | null | undefined) {
  const current = useRef<AbortController | null>(null);
  const owner = useRef<AbortSignal | null>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    owner.current = lifetime.signal;
    return () => {
      lifetime.abort();
      current.current?.abort();
    };
  }, [sessionId]);
  return useCallback(async (file: WorkspaceFileExportResponseDto) => {
    if (owner.current?.aborted) throw new Error("下载已取消");
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      return await saveExport(file, controller.signal);
    } finally {
      if (current.current === controller) current.current = null;
    }
  }, []);
}
