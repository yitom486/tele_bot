import { useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type BootstrapResponse } from "@/lib/api";
import { useWorkbenchStore } from "@/stores/workbench-store";

export function useReaderSync(sessionId: string | null, isActive: boolean) {
  const qc = useQueryClient();
  const wsConnected = useWorkbenchStore((s) => s.wsConnected);
  const pendingPermissionsMap = useWorkbenchStore((s) => s.pendingPermissions);
  const upsertPendingPermission = useWorkbenchStore((s) => s.upsertPendingPermission);
  const reconcileSessionQueuedPrompts = useWorkbenchStore((s) => s.reconcileSessionQueuedPrompts);
  // Fallback sync for pending permissions & queued prompts ONLY when WebSocket is disconnected.
  // While WS is connected, `hello` + live `permission_*` / `queue_updated` frames already keep
  // Zustand authoritative across all sessions with zero redundant HTTP calls on session switch.
  useEffect(() => {
    if (!sessionId || !isActive || wsConnected) return;
    const boot = qc.getQueryData<BootstrapResponse>(["bootstrap"]);
    const bootState = qc.getQueryState(["bootstrap"]);
    if (
      sessionId === boot?.initialSessionId &&
      (!bootState?.dataUpdatedAt ||
        boot.initialPendingPermissions !== undefined ||
        boot.initialQueuedPrompts !== undefined)
    ) {
      return;
    }
    let cancelled = false;
    const { queueRevisions, snapshotRevision, pendingPermissions } = useWorkbenchStore.getState();
    void api
      .listPermissions(sessionId)
      .then((res) => {
        if (cancelled || useWorkbenchStore.getState().pendingPermissions !== pendingPermissions) return;
        for (const p of res.permissions) {
          upsertPendingPermission(p);
        }
      })
      .catch(() => undefined);
    void api
      .listQueue(sessionId)
      .then((res) => {
        if (cancelled) return;
        reconcileSessionQueuedPrompts(sessionId, res.items, queueRevisions[sessionId] ?? 0, snapshotRevision);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId, isActive, wsConnected, qc, upsertPendingPermission, reconcileSessionQueuedPrompts]);

  const sessionPermissions = useMemo(
    () =>
      sessionId
        ? Object.values(pendingPermissionsMap)
            .filter((p) => p.sessionId === sessionId)
            .sort((a, b) => a.createdAt - b.createdAt)
        : [],
    [pendingPermissionsMap, sessionId],
  );

  return { sessionPermissions };
}
