import type { Query, QueryClient } from "@tanstack/react-query";

export const TURN_PAGE_SIZE = 30;
const MAX_IDLE_HISTORIES = 8;

/** Mounted readers own their loaded pages. Retain one page per recent unmounted reader. */
export function installHistoryCacheLimits(client: QueryClient) {
  const cache = client.getQueryCache();
  const idle = new Set<Query>();

  return cache.subscribe((event) => {
    const { query } = event;
    if (query.queryKey[0] !== "session-turns") return;

    if (event.type === "removed" || event.type === "observerAdded") {
      idle.delete(query);
      return;
    }
    if (event.type !== "observerRemoved" && event.type !== "updated") return;
    if (query.getObserversCount() || query.state.fetchStatus !== "idle") {
      idle.delete(query);
      return;
    }
    if (event.type === "updated" && event.action.type === "setState") return;
    if (!Array.isArray(query.state.data)) return;

    // StrictMode and tab changes may reattach the same reader in this render pass.
    queueMicrotask(() => {
      if (cache.get(query.queryHash) !== query || query.getObserversCount()) return;
      const { data, fetchStatus } = query.state;
      if (fetchStatus !== "idle" || !Array.isArray(data)) return;
      idle.delete(query);
      idle.add(query);
      if (data.length > TURN_PAGE_SIZE) {
        // Preserve dataUpdatedAt and isInvalidated so trimming cannot make stale history fresh.
        query.setState({ data: data.slice(0, TURN_PAGE_SIZE) });
      }
      if (idle.size > MAX_IDLE_HISTORIES) {
        const oldest = idle.values().next().value;
        if (oldest) cache.remove(oldest);
      }
    });
  });
}

export function appendHistoryPage<T extends { id: string }>(
  existing: T[] | undefined,
  offset: number,
  page: T[],
): T[] | undefined {
  // An undefined updater result leaves both the query and its freshness untouched.
  if (!existing || existing.length < offset) return undefined;
  const seen = new Set(existing.map((turn) => turn.id));
  const extra = page.filter((turn) => !seen.has(turn.id));
  return extra.length > 0 ? [...existing, ...extra] : undefined;
}
