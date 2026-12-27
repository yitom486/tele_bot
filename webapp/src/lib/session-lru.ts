/**
 * Keep the most recent readers mounted (CSS `hidden` when inactive).
 */
export const DEFAULT_KEEP_ALIVE_SLOTS = 3;

// Only evicted readers need a bookmark. Never keep DOM references or message
// contents here, or write to the persisted draft store on each scroll event.
export type ReaderPosition = { messageId: string; offsetTop: number; loadedTurns: number };
const positions = new Map<string, ReaderPosition>();
const MAX_READER_POSITIONS = 8;

export function readerPosition(sessionId?: string | null) {
  return sessionId ? positions.get(sessionId) : undefined;
}

export function clearReaderPosition(sessionId?: string | null) {
  if (sessionId) positions.delete(sessionId);
}

export function rememberReaderPosition(sessionId: string, position: ReaderPosition) {
  positions.delete(sessionId);
  positions.set(sessionId, position);
  if (positions.size > MAX_READER_POSITIONS) {
    const oldest = positions.keys().next().value;
    if (oldest) positions.delete(oldest);
  }
}

export function touchLruSession(
  current: readonly string[],
  sessionId: string | null | undefined,
  maxSlots = DEFAULT_KEEP_ALIVE_SLOTS,
): string[] {
  if (!sessionId) return [...current];
  const limit = Math.max(1, maxSlots);
  // Recency determines eviction only. The UI keeps a stable DOM order.
  if (current[0] === sessionId && current.length <= limit) {
    return current as string[];
  }
  const next = [sessionId, ...current.filter((id) => id !== sessionId)];
  return next.length > limit ? next.slice(0, limit) : next;
}

export function pruneLruSessions(
  current: readonly string[],
  validSessionIds: ReadonlySet<string>,
): string[] {
  let changed = false;
  const next: string[] = [];
  for (const id of current) {
    if (validSessionIds.has(id)) {
      next.push(id);
    } else {
      changed = true;
    }
  }
  return changed ? next : (current as string[]);
}
