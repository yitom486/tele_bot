export interface ReconnectInvalidationPlan {
  invalidateBootstrapAndSessions: boolean;
  sessionIdsToRefresh: string[];
}

/**
 * Computes which TanStack Query keys should be invalidated after a WebSocket `hello` frame
 * so turns or approvals that finished while the socket was disconnected are immediately fetched.
 */
export function computeReconnectInvalidations(params: {
  isReconnect: boolean;
  prevLiveStreamSessionIds: string[];
  nextActiveStreams: Array<{ sessionId: string }>;
  selectedSessionId: string | null;
}): ReconnectInvalidationPlan {
  if (!params.isReconnect) {
    return {
      invalidateBootstrapAndSessions: false,
      sessionIdsToRefresh: [],
    };
  }

  const stillActive = new Set(params.nextActiveStreams.map((s) => s.sessionId));
  const toRefresh = new Set<string>();

  if (params.selectedSessionId) {
    toRefresh.add(params.selectedSessionId);
  }
  for (const sid of params.prevLiveStreamSessionIds) {
    if (!stillActive.has(sid)) {
      toRefresh.add(sid);
    }
  }

  return {
    invalidateBootstrapAndSessions: true,
    sessionIdsToRefresh: [...toRefresh],
  };
}
