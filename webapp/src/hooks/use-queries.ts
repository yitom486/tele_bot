import { useEffect, useState } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type { BootstrapResponse, SessionSummary } from "@/lib/api";
import { api, ApiResponseError } from "@/lib/api";
import { connection } from "@/lib/connection";
import { confirmPromptReceipt } from "@/lib/prompt-receipt";
import { getDeepLinkParams } from "@/lib/platform";
import { upsertQueuedPromptList } from "@/lib/queue-state";
import { mergeBootstrapTurns } from "@/lib/realtime-sync";
import {
  readCachedSessionTurns,
  readSessionList,
  saveSessionList,
  removeCachedSession,
  writeCachedSessionTurns,
} from "@/lib/session-cache";
import { migrateLegacyDrafts, useWorkbenchStore } from "@/stores/workbench-store";
import type { PermissionResponsePayloadDto, QueuedPromptDto, TurnRecordDto } from "@shared/contracts";

const SESSION_QUERY_STALE_MS = 5 * 60_000;
const SESSION_LIST_STALE_MS = 3 * 60_000;
const SESSION_QUERY_GC_MS = 30 * 60_000;

export function useBootstrap() {
  const qc = useQueryClient();

  return useQuery({
    queryKey: ["bootstrap"],
    queryFn: async () => {
      const { queueRevisions, snapshotRevision, pendingPermissions } = useWorkbenchStore.getState();
      // Consume the exact request started in index.html. A local bookmark
      // selects a reader, never a second concurrent bootstrap request.
      const started = Date.now();
      const res = await api.bootstrap(getDeepLinkParams().sessionId);
      connection.configure(res.routing);
      migrateLegacyDrafts(res.sessions);
      qc.setQueryData<SessionSummary[]>(["sessions"], res.sessions);
      saveSessionList(res.sessions);
      if (res.initialSessionId && res.initialTurns) {
        const incomingTurns = res.initialTurns;
        const merged = qc.setQueryData<NonNullable<BootstrapResponse["initialTurns"]>>(
          ["session-turns", res.initialSessionId],
          (prev) => mergeBootstrapTurns(prev, incomingTurns),
        );
        if (merged) writeCachedSessionTurns(res.initialSessionId, merged);
      }
      if (res.initialSessionId && res.initialSessionState &&
          (qc.getQueryState(["session-state", res.initialSessionId])?.dataUpdatedAt ?? 0) < started) {
        qc.setQueryData(["session-state", res.initialSessionId], res.initialSessionState);
      }
      const store = useWorkbenchStore.getState();
      if (!store.wsConnected && res.initialSessionId && res.initialQueuedPrompts) {
        store.reconcileSessionQueuedPrompts(
          res.initialSessionId,
          res.initialQueuedPrompts,
          queueRevisions[res.initialSessionId] ?? 0,
          snapshotRevision,
        );
      }
      if (
        !store.wsConnected &&
        store.pendingPermissions === pendingPermissions &&
        res.initialPendingPermissions
      ) {
        for (const p of res.initialPendingPermissions) {
          store.upsertPendingPermission(p);
        }
      }
      return res;
    },
    retry: (count, error) => count < 1 && !(error instanceof ApiResponseError && [401, 403].includes(error.status)),
    staleTime: SESSION_LIST_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

export function useSessions(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["sessions"],
    queryFn: async () => {
      const { sessions } = await api.listSessions();
      migrateLegacyDrafts(sessions);
      saveSessionList(sessions);
      return sessions;
    },
    initialData: readSessionList,
    initialDataUpdatedAt: 0,
    enabled: options?.enabled ?? true,
    staleTime: SESSION_LIST_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

export function useSessionState(sessionId: string | null, connect = false) {
  return useQuery({
    queryKey: ["session-state", sessionId],
    queryFn: async () => {
      const r = await api.getSessionState(sessionId!, connect);
      return r.view;
    },
    enabled: Boolean(sessionId),
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

async function fetchTurns(qc: QueryClient, sessionId: string) {
  const { turns } = await api.listTurns(sessionId);
  const existing = qc.getQueryData<TurnRecordDto[]>(["session-turns", sessionId]);
  const merged = mergeBootstrapTurns(existing, turns);
  void writeCachedSessionTurns(sessionId, merged);
  return merged;
}

export function useSessionTurns(sessionId: string | null) {
  const qc = useQueryClient();
  const [preview, setPreview] = useState<TurnRecordDto[]>();
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ["session-turns", sessionId],
    queryFn: () => fetchTurns(qc, sessionId!),
    enabled: Boolean(sessionId),
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });

  // Never promote truncated records to authoritative query data. Keep the
  // preview during temporary outages, but drop it on a missing or denied session.
  const canPreview = !!sessionId && !data && !(error instanceof ApiResponseError && error.status < 500);
  useEffect(() => {
    if (!canPreview || !sessionId) {
      setPreview(undefined);
      return;
    }
    let cancelled = false;
    void readCachedSessionTurns(sessionId).then(turns => {
      if (!cancelled && turns && !qc.getQueryData(["session-turns", sessionId])) setPreview(turns);
    });
    return () => { cancelled = true; };
  }, [qc, sessionId, canPreview]);
  const isPreview = canPreview && preview?.[0]?.sessionId === sessionId;
  return { data: isPreview ? preview : data, isPreview, isFetching, refetch, error };
}

/**
 * Warms both turns and runtime state for a session in TanStack Query cache without
 * triggering duplicate requests when the session is already warm within `SESSION_QUERY_STALE_MS`.
 */
export function prefetchSession(qc: QueryClient, sessionId: string): void {
  if (!sessionId) return;
  void qc.prefetchQuery({
    queryKey: ["session-turns", sessionId],
    queryFn: () => fetchTurns(qc, sessionId),
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
  void qc.prefetchQuery({
    queryKey: ["session-state", sessionId],
    queryFn: async () => {
      const r = await api.getSessionState(sessionId, false);
      return r.view;
    },
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

export function useTurnDetail(turnId: string | null) {
  return useQuery({
    queryKey: ["turn-detail", turnId],
    queryFn: () => api.getTurn(turnId!),
    enabled: Boolean(turnId),
    staleTime: 30_000,
  });
}

export function useWorkspaceFiles(sessionId: string | null, relPath: string) {
  return useQuery({
    queryKey: ["workspace-files", sessionId, relPath],
    queryFn: () => api.listFiles(sessionId!, relPath),
    enabled: Boolean(sessionId),
    staleTime: 10_000,
  });
}

export function useWorkspaceFile(
  sessionId: string | null,
  relPath: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: ["workspace-file", sessionId, relPath],
    queryFn: () => api.readFile(sessionId!, relPath!),
    enabled: Boolean(enabled && sessionId && relPath),
    staleTime: 10_000,
  });
}

export function useWorkspaceFileRawText(
  sessionId: string | null,
  relPath: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["workspace-file-raw-text", sessionId, relPath],
    queryFn: ({ signal }) => api.readFileRawText(sessionId!, relPath!, signal),
    enabled: Boolean(enabled && sessionId && relPath),
    staleTime: 10_000,
    retry: false,
  });
}

export function useWorkspaceFileRawBlob(
  sessionId: string | null,
  relPath: string | null,
  enabled: boolean,
  thumbnail = false,
) {
  return useQuery({
    queryKey: ["workspace-file-raw-blob", sessionId, relPath, thumbnail],
    queryFn: ({ signal }) => api.readFileRawBlob(sessionId!, relPath!, signal, thumbnail),
    gcTime: thumbnail ? 15_000 : 0,
    enabled: Boolean(enabled && sessionId && relPath),
    staleTime: 10_000,
    retry: false,
  });
}

export function useWorkspaceGitDiff(sessionId: string | null) {
  return useQuery({
    queryKey: ["workspace-git-diff", sessionId],
    queryFn: () => api.gitDiff(sessionId!),
    enabled: Boolean(sessionId),
    staleTime: 5_000,
  });
}

export function useBrowseWorkspaces(
  path: string | undefined,
  options: { enabled: boolean; showHidden?: boolean },
) {
  return useQuery({
    queryKey: ["workspaces-browse", path ?? "", Boolean(options.showHidden)],
    queryFn: () => api.browseWorkspaces(path, Boolean(options.showHidden)),
    enabled: options.enabled,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
  });
}

export function useTogglePinnedWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: { path: string; pinned: boolean }) =>
      api.togglePinnedWorkspace(payload),
    onSuccess: (res) => {
      qc.setQueriesData<BootstrapResponse>({ queryKey: ["bootstrap"] }, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          workspaces: {
            ...prev.workspaces,
            pinnedWorkspaces: res.pinnedWorkspaces,
            recentWorkspaces: res.recentWorkspaces,
          },
        };
      });
    },
  });
}

export function useSessionMutations(sessionId: string | null) {
  const qc = useQueryClient();

  const invalidateSession = (
    id?: string,
    opts?: { includeTurns?: boolean; includeBootstrap?: boolean },
  ) => {
    const target = id ?? sessionId;
    void qc.invalidateQueries({ queryKey: ["sessions"] });
    if (opts?.includeBootstrap) {
      void qc.invalidateQueries({ queryKey: ["bootstrap"] });
    }
    if (target) {
      void qc.invalidateQueries({ queryKey: ["session-state", target] });
      if (opts?.includeTurns) {
        void qc.invalidateQueries({ queryKey: ["session-turns", target] });
      }
    }
  };

  const updateConfig = useMutation({
    mutationFn: (payload: Parameters<typeof api.updateConfig>[1]) =>
      api.updateConfig(sessionId!, payload),
    onSuccess: (res) => {
      if (sessionId) {
        qc.setQueryData(["session-state", sessionId], res.view);
      }
      invalidateSession();
    },
  });

  const refreshQuota = useMutation({
    mutationFn: () => api.refreshQuota(sessionId!),
    onSuccess: (res) => {
      if (sessionId) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const reconnect = useMutation({
    mutationFn: () => api.reconnect(sessionId!),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["project-config", sessionId] });
      if (sessionId) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const compactSession = useMutation({
    mutationFn: (payload?: { instructions?: string }) =>
      api.compactSession(sessionId!, payload),
    onSuccess: (res) => {
      if (sessionId && res.view) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const rewindSession = useMutation({
    mutationFn: (payload?: { numTurns?: number; dryRun?: boolean }) =>
      api.rewindSession(sessionId!, payload),
    onSuccess: (res) => {
      if (sessionId && res.view) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const forkSession = useMutation({
    mutationFn: (payload?: {
      title?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
    }) => api.forkSession(sessionId!, payload),
    onSuccess: (res) => {
      if (res.session?.id && res.view) {
        qc.setQueryData(["session-state", res.session.id], res.view);
      }
      invalidateSession(res.session?.id);
    },
  });

  const setThreadGoal = useMutation({
    mutationFn: (payload: Parameters<typeof api.setThreadGoal>[1]) =>
      api.setThreadGoal(sessionId!, payload),
    onSuccess: (res) => {
      if (sessionId && res.view) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const startCodeReview = useMutation({
    mutationFn: (target?: Parameters<typeof api.startCodeReview>[1]) =>
      api.startCodeReview(sessionId!, target),
    onSuccess: (res) => {
      if (sessionId && res.view) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const stopTurn = useMutation({
    mutationFn: () => api.stopTurn(sessionId!),
    onSuccess: () => invalidateSession(undefined, { includeTurns: true }),
  });

  // A queue_updated frame or reconnect can overtake the HTTP acknowledgement,
  // including removal of an item which has already started running.
  const captureQueue = () => {
    const id = sessionId!;
    const { queueRevisions, snapshotRevision } = useWorkbenchStore.getState();
    return { id, revision: queueRevisions[id] ?? 0, snapshotRevision };
  };
  const queueMutation = {
    onMutate: captureQueue,
    onSuccess: (
      res: { items: QueuedPromptDto[] } | Awaited<ReturnType<typeof api.sendPrompt>>,
      _variables: unknown,
      before: ReturnType<typeof captureQueue>,
    ) => {
      const state = useWorkbenchStore.getState();
      const { id, revision, snapshotRevision } = before;
      if ("items" in res) {
        state.reconcileSessionQueuedPrompts(id, res.items, revision, snapshotRevision);
      } else if (res.queued && res.item) {
        const items = upsertQueuedPromptList(state.queuedPrompts[id] ?? [], res.item);
        state.reconcileSessionQueuedPrompts(id, items, revision, snapshotRevision);
      }
    },
  };

  const sendPrompt = useMutation({
    mutationFn: ({ busyTurn: _, ...payload }: {
      prompt: string;
      attachmentIds?: string[];
      audioFallbackText?: string;
      requestId: string;
      whenBusy: "follow_up" | "steer" | "reject";
      busyTurn?: { turnId?: string; startedAt?: number };
    }) => confirmPromptReceipt(sessionId!, payload.requestId, () => api.sendPrompt(sessionId!, payload)),
    retry: false,
    ...queueMutation,
  });

  const cancelQueuedPrompt = useMutation({
    ...queueMutation,
    mutationFn: (queueId: string) => api.cancelQueuedPrompt(sessionId!, queueId),
  });

  const clearQueuedPrompts = useMutation({
    ...queueMutation,
    mutationFn: () => api.clearQueue(sessionId!),
  });

  const steerQueuedPrompt = useMutation({
    ...queueMutation,
    mutationFn: (queueId: string) => api.steerQueuedPrompt(sessionId!, queueId),
  });

  const respondPermission = useMutation({
    mutationFn: (params: { token: string } & PermissionResponsePayloadDto) =>
      api.respondPermission(sessionId!, params.token, {
        ...(params.optionId !== undefined ? { optionId: params.optionId } : {}),
        ...(params.cancel !== undefined ? { cancel: params.cancel } : {}),
        ...(params.answers !== undefined ? { answers: params.answers } : {}),
        ...(params.formContent !== undefined ? { formContent: params.formContent } : {}),
      }),
  });

  const startRemoteAuth = useMutation({
    mutationFn: (payload?: { methodId?: string; logoutFirst?: boolean }) =>
      api.startRemoteAuth(sessionId!, payload),
    onSuccess: (res) => {
      useWorkbenchStore.getState().upsertAuthFlow(res.flow);
    },
  });

  const submitRemoteAuthCode = useMutation({
    mutationFn: (code: string) => api.submitRemoteAuthCode(sessionId!, code),
    onSuccess: (res) => {
      useWorkbenchStore.getState().upsertAuthFlow(res.flow);
    },
  });

  const cancelRemoteAuth = useMutation({
    mutationFn: () => api.cancelRemoteAuth(sessionId!),
    onSuccess: () => {
      if (sessionId) {
        useWorkbenchStore.getState().clearAuthFlow(sessionId);
      }
    },
  });

  const logoutSession = useMutation({
    mutationFn: () => api.logoutSession(sessionId!),
    onSuccess: () => invalidateSession(),
  });

  const renameSession = useMutation({
    mutationFn: (customTitle: string | null) => api.patchSession(sessionId!, { customTitle }),
    onSuccess: () => invalidateSession(),
  });

  const setActiveSession = useMutation({
    mutationFn: (id: string) => api.patchSession(id, { setActive: true }),
    onSuccess: (_res, id) => {
      // Optimistically mark the active default session in cache — zero redundant turns/state refetches!
      qc.setQueryData<SessionSummary[]>(["sessions"], (prev) =>
        prev ? prev.map((s) => ({ ...s, isActiveDefault: s.id === id })) : prev,
      );
    },
  });

  const createSession = useMutation({
    mutationFn: (payload: { runtimeId: string; workspacePath: string }) =>
      api.createSession(payload),
    onSuccess: (res) =>
      invalidateSession(res.session.id, { includeTurns: true, includeBootstrap: true }),
  });

  const importLocalSession = useMutation({
    mutationFn: (payload: {
      runtimeId: string;
      acpSessionId: string;
      workspacePath: string;
      title?: string | null;
    }) => api.importLocalSession(payload),
    onSuccess: (res) => {
      invalidateSession(res.session.id, { includeTurns: true, includeBootstrap: true });
      void qc.invalidateQueries({ queryKey: ["local-sessions"] });
    },
  });

  const archiveSession = useMutation({
    mutationFn: (id: string) => api.archiveSession(id),
    onSuccess: (_res, id) => {
      void removeCachedSession(id);
      saveSessionList(qc.getQueryData<SessionSummary[]>(["sessions"])?.filter(s => s.id !== id));
      qc.removeQueries({ queryKey: ["session-turns", id] });
      qc.removeQueries({ queryKey: ["session-state", id] });
      invalidateSession(undefined, { includeBootstrap: true });
    },
  });

  return {
    updateConfig,
    refreshQuota,
    reconnect,
    compactSession,
    rewindSession,
    forkSession,
    setThreadGoal,
    startCodeReview,
    stopTurn,
    sendPrompt,
    cancelQueuedPrompt,
    clearQueuedPrompts,
    steerQueuedPrompt,
    respondPermission,
    startRemoteAuth,
    submitRemoteAuthCode,
    cancelRemoteAuth,
    logoutSession,
    renameSession,
    setActiveSession,
    createSession,
    importLocalSession,
    archiveSession,
  };
}

export function useLocalSessions(params: {
  enabled: boolean;
  scope: "workspace" | "all";
  workspacePath?: string;
  runtimeId?: string;
  refreshNonce?: number;
}) {
  return useQuery({
    queryKey: [
      "local-sessions",
      params.scope,
      params.scope === "workspace" ? params.workspacePath ?? "" : "",
      params.runtimeId ?? "",
      params.refreshNonce ?? 0,
    ],
    queryFn: () =>
      api.listLocalSessions({
        scope: params.scope,
        workspacePath: params.scope === "workspace" ? params.workspacePath : undefined,
        runtimeId: params.runtimeId || undefined,
        refresh: Boolean(params.refreshNonce && params.refreshNonce > 0),
      }),
    enabled: params.enabled,
    staleTime: 25_000,
  });
}
