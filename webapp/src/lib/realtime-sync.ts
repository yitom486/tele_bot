export interface ReconnectInvalidationPlan {
  invalidateBootstrapAndSessions: boolean;
  sessionIdsToRefresh: string[];
}

export interface MergeableTurnLike {
  id: string;
  updatedAt?: number;
  phase?: string;
  answerMarkdown?: string;
  errorMessage?: string | null;
}

export function isTurnInProgress(phase: string | undefined): boolean {
  return phase === "thinking" || phase === "tooling" || phase === "answering";
}

export function isFinalPhase(phase: string | undefined): boolean {
  return phase === "done" || phase === "stopped" || phase === "interrupted" || phase === "error";
}

function shouldPreferIncomingTurn<T extends MergeableTurnLike>(prev: T, next: T): boolean {
  // HTTP can finish after turn_finished. Progress and final records share the same id
  // and createdAt, and a final answer may be shorter than the streaming draft.
  if (isFinalPhase(prev.phase) && isTurnInProgress(next.phase)) return false;
  if (isTurnInProgress(prev.phase) && isFinalPhase(next.phase)) return true;
  const prevUpdated = prev.updatedAt ?? 0;
  const nextUpdated = next.updatedAt ?? 0;
  if (nextUpdated > prevUpdated) return true;
  if (nextUpdated < prevUpdated) return false;
  if (next.phase !== undefined && next.phase !== prev.phase) return true;
  if (
    next.answerMarkdown !== undefined &&
    next.answerMarkdown.length > (prev.answerMarkdown?.length ?? 0)
  ) {
    return true;
  }
  if (next.errorMessage !== undefined && next.errorMessage !== prev.errorMessage) {
    return true;
  }
  return false;
}

/**
 * Merges a shallow `/api/bootstrap` turn window (e.g. latest 8 turns) into an existing
 * cached `["session-turns", sessionId]` list without truncating older loaded history or
 * downgrading fuller turn records with compacted bootstrap copies.
 */
export function mergeBootstrapTurns<T extends MergeableTurnLike>(
  existing: T[] | undefined,
  incoming: T[],
): T[] {
  if (!existing || existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  const existingById = new Map<string, T>();
  const existingIndexById = new Map<string, number>();
  existing.forEach((turn, idx) => {
    existingById.set(turn.id, turn);
    existingIndexById.set(turn.id, idx);
  });

  const incomingIds = new Set(incoming.map((t) => t.id));
  const mergedIncoming = incoming.map((next) => {
    const prev = existingById.get(next.id);
    if (!prev) return next;
    return shouldPreferIncomingTurn(prev, next) ? next : prev;
  });

  // Preserve any brand-new head turns already delivered via WebSocket before bootstrap returned.
  let firstMatchedIdx = Number.POSITIVE_INFINITY;
  for (const next of incoming) {
    const idx = existingIndexById.get(next.id);
    if (idx !== undefined && idx < firstMatchedIdx) {
      firstMatchedIdx = idx;
    }
  }

  const leading =
    Number.isFinite(firstMatchedIdx) && firstMatchedIdx > 0
      ? existing.slice(0, firstMatchedIdx).filter((t) => !incomingIds.has(t.id))
      : [];
  const leadingIds = new Set(leading.map((t) => t.id));
  const tail = existing.filter((t) => !incomingIds.has(t.id) && !leadingIds.has(t.id));

  const merged = [...leading, ...mergedIncoming, ...tail];
  if (
    merged.length === existing.length &&
    merged.every((item, idx) => item === existing[idx])
  ) {
    return existing;
  }
  return merged;
}

interface StreamIdentity {
  sessionId: string;
  turnId?: string;
  startedAt?: number;
}

export function changedTurn(previous: StreamIdentity, next: StreamIdentity): boolean {
  if (previous.turnId && next.turnId) return previous.turnId !== next.turnId;
  return previous.startedAt !== undefined && next.startedAt !== undefined &&
    previous.startedAt !== next.startedAt;
}

/**
 * Computes which TanStack Query keys should be invalidated after a WebSocket `hello` frame
 * so turns or approvals that finished while the socket was disconnected are immediately fetched.
 */
export function computeReconnectInvalidations(params: {
  isReconnect: boolean;
  previousStreams: StreamIdentity[];
  nextActiveStreams: StreamIdentity[];
  selectedSessionId: string | null;
}): ReconnectInvalidationPlan {
  if (!params.isReconnect) {
    return {
      invalidateBootstrapAndSessions: false,
      sessionIdsToRefresh: [],
    };
  }

  const active = new Map(params.nextActiveStreams.map((s) => [s.sessionId, s]));
  const toRefresh = new Set<string>();

  if (params.selectedSessionId) {
    toRefresh.add(params.selectedSessionId);
  }
  for (const previous of params.previousStreams) {
    const next = active.get(previous.sessionId);
    if (!next || changedTurn(previous, next)) {
      toRefresh.add(previous.sessionId);
    }
  }

  return {
    invalidateBootstrapAndSessions: true,
    sessionIdsToRefresh: [...toRefresh],
  };
}

/** Keep the first reconnect fast, then spread repeated failures over at most 30 seconds. */
export function reconnectDelay(failures: number, baseMs: number, random = Math.random()): number {
  const delay = Math.min(25_000, baseMs * 2 ** Math.min(8, failures));
  return Math.round(delay * (0.8 + random * 0.4));
}
