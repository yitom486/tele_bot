/**
 * Pure LRU slot manager for keeping the most recently viewed TurnReaderView instances
 * mounted (CSS `hidden` when inactive) so switching back between active tasks is instant
 * with zero Markdown re-parsing, zero network calls, and preserved scroll position.
 */
export const DEFAULT_KEEP_ALIVE_SLOTS = 3;

export function touchLruSession(
  current: readonly string[],
  sessionId: string | null | undefined,
  maxSlots = DEFAULT_KEEP_ALIVE_SLOTS,
): string[] {
  if (!sessionId) return [...current];
  const limit = Math.max(1, maxSlots);
  // Preserve DOM order for already-mounted items? No — keep recency in a separate or move-to-front
  // Note: React keys preserve component instances regardless of array order, and placing MRU at front
  // makes eviction trivial (`slice(0, limit)`).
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
