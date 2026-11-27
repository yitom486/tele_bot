import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export function useBootstrap() {
  return useQuery({
    queryKey: ["bootstrap"],
    queryFn: () => api.bootstrap(),
    staleTime: 10_000,
  });
}

export function useSessions() {
  return useQuery({
    queryKey: ["sessions"],
    queryFn: () => api.listSessions().then((r) => r.sessions),
    staleTime: 5_000,
  });
}

export function useSessionState(sessionId: string | null, connect = false) {
  return useQuery({
    queryKey: ["session-state", sessionId],
    queryFn: () => api.getSessionState(sessionId!, connect).then((r) => r.view),
    enabled: Boolean(sessionId),
    staleTime: 3_000,
  });
}

export function useSessionTurns(sessionId: string | null) {
  return useQuery({
    queryKey: ["session-turns", sessionId],
    queryFn: () => api.listTurns(sessionId!).then((r) => r.turns),
    enabled: Boolean(sessionId),
    staleTime: 3_000,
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

export function useWorkspaceFile(sessionId: string | null, relPath: string | null) {
  return useQuery({
    queryKey: ["workspace-file", sessionId, relPath],
    queryFn: () => api.readFile(sessionId!, relPath!),
    enabled: Boolean(sessionId && relPath),
    staleTime: 10_000,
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

export function useSessionMutations(sessionId: string | null) {
  const qc = useQueryClient();

  const invalidateSession = (id?: string) => {
    const target = id ?? sessionId;
    void qc.invalidateQueries({ queryKey: ["sessions"] });
    void qc.invalidateQueries({ queryKey: ["bootstrap"] });
    if (target) {
      void qc.invalidateQueries({ queryKey: ["session-state", target] });
      void qc.invalidateQueries({ queryKey: ["session-turns", target] });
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
      if (sessionId) qc.setQueryData(["session-state", sessionId], res.view);
      invalidateSession();
    },
  });

  const stopTurn = useMutation({
    mutationFn: () => api.stopTurn(sessionId!),
    onSuccess: () => invalidateSession(),
  });

  const sendPrompt = useMutation({
    mutationFn: (prompt: string) => api.sendPrompt(sessionId!, prompt),
    onSuccess: () => invalidateSession(),
  });

  const renameSession = useMutation({
    mutationFn: (customTitle: string | null) => api.patchSession(sessionId!, { customTitle }),
    onSuccess: () => invalidateSession(),
  });

  const setActiveSession = useMutation({
    mutationFn: (id: string) => api.patchSession(id, { setActive: true }),
    onSuccess: (_res, id) => invalidateSession(id),
  });

  const createSession = useMutation({
    mutationFn: (payload: { runtimeId: string; workspacePath: string }) =>
      api.createSession(payload),
    onSuccess: (res) => invalidateSession(res.session.id),
  });

  const archiveSession = useMutation({
    mutationFn: (id: string) => api.archiveSession(id),
    onSuccess: () => invalidateSession(),
  });

  return {
    updateConfig,
    refreshQuota,
    reconnect,
    stopTurn,
    sendPrompt,
    renameSession,
    setActiveSession,
    createSession,
    archiveSession,
  };
}
