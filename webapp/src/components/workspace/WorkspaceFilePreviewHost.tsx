import { useCallback, useEffect, useRef, useState } from "react";
import { getPreviewReturnFocus, setPreviewReturnFocus } from "@/lib/workspace-preview";
import { useWorkbenchStore } from "@/stores/workbench-store";
import { WorkspaceFilePreview } from "./WorkspaceFilePreview";

export function WorkspaceFilePreviewHost({
  sessionId,
  path,
}: {
  sessionId: string;
  path: string | null;
}) {
  const setOpenFilePath = useWorkbenchStore((s) => s.setOpenFilePath);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const setPendingComposerDraft = useWorkbenchStore((s) => s.setPendingComposerDraft);

  const [fragment, setFragment] = useState("");
  const [fileHistory, setFileHistory] = useState<Array<{ path: string; fragment: string }>>([]);
  const internalNavRef = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    returnFocus.current = getPreviewReturnFocus();
    if (internalNavRef.current) {
      internalNavRef.current = false;
      return;
    }
    setFragment("");
    setFileHistory([]);
  }, [path, sessionId]);

  const closePreview = useCallback(() => {
    returnFocus.current = getPreviewReturnFocus();
    setOpenFilePath(null);
    setFragment("");
    setFileHistory([]);
    setPreviewReturnFocus(null);
  }, [setOpenFilePath]);

  const openLinkedFile = useCallback(
    (nextPath: string, hash: string) => {
      if (path && path !== nextPath) {
        internalNavRef.current = true;
        setFileHistory((previous) => [...previous, { path, fragment }]);
        setOpenFilePath(nextPath);
      }
      setFragment(hash);
    },
    [fragment, path, setOpenFilePath],
  );

  const backPreview = useCallback(() => {
    const previous = fileHistory.at(-1);
    if (!previous) {
      closePreview();
      return;
    }
    internalNavRef.current = true;
    setFileHistory((items) => items.slice(0, -1));
    setOpenFilePath(previous.path);
    setFragment(previous.fragment);
  }, [closePreview, fileHistory, setOpenFilePath]);

  const quoteFile = useCallback(
    (filePath: string) => {
      setPendingComposerDraft(`请查看工作区文件 \`${filePath}\`：`);
      closePreview();
      setActiveTab("reader");
    },
    [closePreview, setActiveTab, setPendingComposerDraft],
  );

  return (
    <WorkspaceFilePreview
      sessionId={sessionId}
      path={path}
      fragment={fragment}
      canGoBack={fileHistory.length > 0}
      returnFocus={returnFocus}
      onClose={closePreview}
      onBack={backPreview}
      onOpenFile={openLinkedFile}
      onQuote={quoteFile}
    />
  );
}

export default WorkspaceFilePreviewHost;
