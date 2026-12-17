import type { QueuedPromptDto, ToolTraceItemDto } from "@shared/contracts";

export const MAX_PERSISTED_QUEUE_SESSIONS = 30;
export const MAX_PERSISTED_QUEUE_ITEMS_PER_SESSION = 50;

export function sortQueuedPrompts(items: QueuedPromptDto[]): QueuedPromptDto[] {
  return [...items].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
}

export function pruneQueuedPromptsMap(
  map: Record<string, QueuedPromptDto[]>,
): Record<string, QueuedPromptDto[]> {
  const entries = Object.entries(map)
    .filter(([, items]) => Array.isArray(items) && items.length > 0)
    .map(([sid, items]) => [sid, items.slice(0, MAX_PERSISTED_QUEUE_ITEMS_PER_SESSION)] as const);
  const sliced =
    entries.length > MAX_PERSISTED_QUEUE_SESSIONS
      ? entries.slice(entries.length - MAX_PERSISTED_QUEUE_SESSIONS)
      : entries;
  return Object.fromEntries(sliced);
}

export function upsertQueuedPromptList(
  prev: QueuedPromptDto[],
  item: QueuedPromptDto,
): QueuedPromptDto[] {
  const filtered = prev.filter(
    (existing) =>
      existing.id !== item.id &&
      !(item.requestId && existing.requestId && existing.requestId === item.requestId),
  );
  return sortQueuedPrompts([...filtered, item]);
}

export function shouldClearLiveStream(
  current: { turnId?: string; startedAt?: number } | undefined,
  guard?: { expectedTurnId?: string; maxStartedAt?: number },
): boolean {
  if (!current) return false;
  if (!guard) return true;
  if (guard.expectedTurnId && current.turnId && current.turnId !== guard.expectedTurnId) {
    return false;
  }
  if (
    guard.maxStartedAt !== undefined &&
    (!guard.expectedTurnId || !current.turnId) &&
    (current.startedAt ?? 0) > guard.maxStartedAt
  ) {
    return false;
  }
  return true;
}

/**
 * In @assistant-ui/react, a tool-call part is treated as `running` (activating spinner + shimmer)
 * only while `result` is `undefined`. Once the tool settles or the turn is historical, we populate
 * `result` so it renders in its completed/failed resting state.
 */
export function resolveToolCallResult(
  tool: Pick<ToolTraceItemDto, "status" | "approvalNote">,
  isStreaming: boolean,
): string | undefined {
  if (isStreaming && (tool.status === "pending" || tool.status === "running" || tool.status === "in_progress")) {
    return undefined;
  }
  return tool.approvalNote ? `${tool.status} · ${tool.approvalNote}` : tool.status;
}
