import { useCallback, useRef, type KeyboardEvent } from "react";
import { useWorkbenchStore } from "@/stores/workbench-store";

export function useComposerShortcuts(sessionId: string | null) {
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);
  const busySubmitTriggerRef = useRef<((mode: "follow_up" | "steer") => void) | null>(null);
  const slashKeyHandlerRef = useRef<((e: KeyboardEvent<HTMLTextAreaElement>) => boolean) | null>(null);
  const handleBusyEnter = useCallback((mode: "follow_up" | "steer") => {
    busySubmitTriggerRef.current?.(mode);
  }, []);

  const handleComposerTextChange = useCallback(
    (text: string) => {
      if (!sessionId) return;
      setComposerDraft(sessionId, text);
    },
    [sessionId, setComposerDraft],
  );

  const handleComposerKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    return slashKeyHandlerRef.current?.(e) ?? false;
  }, []);

  return {
    busySubmitTriggerRef,
    slashKeyHandlerRef,
    handleBusyEnter,
    handleComposerTextChange,
    handleComposerKeyDown,
  };
}
