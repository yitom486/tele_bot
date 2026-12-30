import { createContext, lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import type { ReferencedWorkspaceFile } from "@shared/markdown-links";
import { useWorkbenchStore } from "@/stores/workbench-store";

const Gallery = lazy(() => import("../ReaderGallery"));

interface Selection {
  sessionId: string;
  file: ReferencedWorkspaceFile;
  existing?: string;
}

export const OpenReaderGallery = createContext<((selection: Selection) => void) | null>(null);

/** The reader owns the overlay, so virtualizing the originating reply cannot close it. */
export function ReaderGalleryScope({ sessionId, active, children }: {
  sessionId: string | null;
  active: boolean;
  children: ReactNode;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const close = useCallback(() => setSelection(null), []);
  const open = useCallback((next: Selection) => {
    if (active && next.sessionId === sessionId && useWorkbenchStore.getState().selectedSessionId === sessionId) {
      setSelection(next);
    }
  }, [sessionId, active]);
  useEffect(() => {
    if (!active || (selection && selection.sessionId !== sessionId)) close();
  }, [active, selection, sessionId, close]);

  return (
    <OpenReaderGallery.Provider value={open}>
      {children}
      {active && selection && selection.sessionId === sessionId && (
        <Suspense fallback={<span role="status">正在打开原图…</span>}>
          <Gallery key={sessionId} {...selection} onClose={close} />
        </Suspense>
      )}
    </OpenReaderGallery.Provider>
  );
}
