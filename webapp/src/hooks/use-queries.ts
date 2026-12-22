import { useRef } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type { BootstrapResponse, SessionSummary } from "@/lib/api";
import { api } from "@/lib/api";
import { connection } from "@/lib/connection";
import { getPlatformCacheUserKey } from "@/lib/platform";
import { upsertQueuedPromptList } from "@/lib/queue-state";
import { mergeBootstrapTurns } from "@/lib/realtime-sync";
import {
  readCachedSessionState,
  readCachedSessionTurns,
  removeCachedSession,
  writeCachedSessionState,
  writeCachedSessionTurns,
} from "@/lib/session-cache";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { PermissionResponsePayloadDto, QueuedPromptDto, TurnRecordDto } from "@shared/contracts";

const SESSION_QUERY_STALE_MS = 5 * 60_000;
const SESSION_LIST_STALE_MS = 3 * 60_000;
const SESSION_QUERY_GC_MS = 30 * 60_000;

const BOOT_CACHE_PREFIX = "tele_bot:boot:v1:";

function getBootCacheKey(): string {
  return `${BOOT_CACHE_PREFIX}${getPlatformCacheUserKey()}`;
}

function readBootCache(): BootstrapResponse | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(getBootCacheKey());
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as BootstrapResponse;
    if (!parsed || !Array.isArray(parsed.sessions)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function writeBootCache(data: BootstrapResponse): void {
  if (typeof window === "undefined") return;
  try {
    const compact: BootstrapResponse = {
      ...data,
      routing: undefined,
      canViewOperations: undefined,
      initialTurns: data.initialTurns?.slice(0, 8),
    };
    window.localStorage.setItem(getBootCacheKey(), JSON.stringify(compact));
  } catch {
    // ignore storage quota / private mode errors
  }
}

export function useBootstrap(preferredSessionId?: string | null) {
  const qc = useQueryClient();
  const initialSessionRef = useRef(preferredSessionId ?? undefined);
  const seededCacheRef = useRef(false);

  return useQuery({
    queryKey: ["bootstrap"],
    queryFn: async () => {
      const { queueRevisions, snapshotRevision, pendingPermissions } = useWorkbenchStore.getState();
      const res = await api.bootstrap(initialSessionRef.current);
      connection.configure(res.routing);
      qc.setQueryData<SessionSummary[]>(["sessions"], res.sessions);
      let cachedTurns = res.initialTurns;
      if (res.initialSessionId && res.initialTurns) {
        const incomingTurns = res.initialTurns;
        const merged = qc.setQueryData<NonNullable<BootstrapResponse["initialTurns"]>>(
          ["session-turns", res.initialSessionId],
          (prev) => mergeBootstrapTurns(prev, incomingTurns),
        );
        if (merged) {
          writeCachedSessionTurns(res.initialSessionId, merged);
          // Persist the reconciled window too, so a reload cannot revive an older draft.
          cachedTurns = merged;
        }
      }
      if (res.initialSessionId && res.initialSessionState) {
        qc.setQueryData(["session-state", res.initialSessionId], res.initialSessionState);
        writeCachedSessionState(res.initialSessionId, res.initialSessionState);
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
      writeBootCache({ ...res, initialTurns: cachedTurns });
      return res;
    },
    initialData: () => {
      const cached = readBootCache();
      if (cached && !seededCacheRef.current) {
        seededCacheRef.current = true;
        if (qc.getQueryData(["sessions"]) === undefined) {
          qc.setQueryData<SessionSummary[]>(["sessions"], cached.sessions);
        }
        if (
          cached.initialSessionId &&
          cached.initialTurns &&
          qc.getQueryData(["session-turns", cached.initialSessionId]) === undefined
        ) {
          qc.setQueryData(["session-turns", cached.initialSessionId], cached.initialTurns);
        }
        if (
          cached.initialSessionId &&
          cached.initialSessionState &&
          qc.getQueryData(["session-state", cached.initialSessionId]) === undefined
        ) {
          qc.setQueryData(["session-state", cached.initialSessionId], cached.initialSessionState);
        }
      }
      return cached;
    },
    initialDataUpdatedAt: 0,
    staleTime: SESSION_LIST_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

export function useSessions(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["sessions"],
    queryFn: () => api.listSessions().then((r) => r.sessions),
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
      writeCachedSessionState(sessionId!, r.view);
      return r.view;
    },
    initialData: () => readCachedSessionState(sessionId)?.state,
    initialDataUpdatedAt: 0,
    enabled: Boolean(sessionId),
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

export function useSessionTurns(sessionId: string | null) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ["session-turns", sessionId],
    queryFn: async () => {
      const r = await api.listTurns(sessionId!);
      const existing = qc.getQueryData<TurnRecordDto[]>(["session-turns", sessionId!]);
      const merged = mergeBootstrapTurns(existing, r.turns);
      writeCachedSessionTurns(sessionId!, merged);
      return merged;
    },
    initialData: () => readCachedSessionTurns(sessionId)?.turns,
    initialDataUpdatedAt: 0,
    enabled: Boolean(sessionId),
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
}

/**
 * Warms both turns and runtime state for a session in TanStack Query cache without
 * triggering duplicate requests when the session is already warm within `SESSION_QUERY_STALE_MS`.
 */
export function prefetchSession(qc: QueryClient, sessionId: string): void {
  if (!sessionId) return;
  void qc.prefetchQuery({
    queryKey: ["session-turns", sessionId],
    queryFn: async () => {
      const r = await api.listTurns(sessionId);
      const existing = qc.getQueryData<TurnRecordDto[]>(["session-turns", sessionId]);
      const merged = mergeBootstrapTurns(existing, r.turns);
      writeCachedSessionTurns(sessionId, merged);
      return merged;
    },
    staleTime: SESSION_QUERY_STALE_MS,
    gcTime: SESSION_QUERY_GC_MS,
  });
  void qc.prefetchQuery({
    queryKey: ["session-state", sessionId],
    queryFn: async () => {
      const r = await api.getSessionState(sessionId, false);
      writeCachedSessionState(sessionId, r.view);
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
    queryFn: () => api.readFileRawText(sessionId!, relPath!),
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
    }) => api.sendPrompt(sessionId!, payload),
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
      qc.setQueryData<BootstrapResponse>(["bootstrap"], (prev) =>
        prev
          ? {
              ...prev,
              initialSessionId: id,
              sessions: prev.sessions.map((s) => ({ ...s, isActiveDefault: s.id === id })),
            }
          : prev,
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
      removeCachedSession(id);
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
