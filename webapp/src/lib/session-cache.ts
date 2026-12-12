import type { SessionRuntimeViewDto, TurnRecordDto } from "../../../src/shared/contracts";
import { getPlatformCacheUserKey } from "./platform";

const SESSION_CACHE_PREFIX = "tele_bot:session-lru:v1:";
const MAX_CACHED_SESSIONS = 8;
const MAX_CACHED_TURNS_PER_SESSION = 10;
const MAX_CACHED_TEXT_CHARS = 8_000;

export interface CachedSessionEntry {
  sessionId: string;
  updatedAt: number;
  turns?: TurnRecordDto[];
  state?: SessionRuntimeViewDto;
}

interface SessionCacheStore {
  order: string[];
  entries: Record<string, CachedSessionEntry>;
}

function getCacheKey(): string {
  return `${SESSION_CACHE_PREFIX}${getPlatformCacheUserKey()}`;
}

function readStore(): SessionCacheStore {
  if (typeof window === "undefined") return { order: [], entries: {} };
  try {
    const raw = window.localStorage.getItem(getCacheKey());
    if (!raw) return { order: [], entries: {} };
    const parsed = JSON.parse(raw) as SessionCacheStore;
    if (!parsed || !Array.isArray(parsed.order) || !parsed.entries || typeof parsed.entries !== "object") {
      return { order: [], entries: {} };
    }
    return parsed;
  } catch {
    return { order: [], entries: {} };
  }
}

function writeStore(store: SessionCacheStore): void {
  if (typeof window === "undefined") return;
  // Prune to LRU budget before persisting
  const keptIds = store.order.slice(0, MAX_CACHED_SESSIONS);
  const prunedEntries: Record<string, CachedSessionEntry> = {};
  for (const id of keptIds) {
    if (store.entries[id]) {
      prunedEntries[id] = store.entries[id];
    }
  }
  const next: SessionCacheStore = { order: keptIds, entries: prunedEntries };
  try {
    window.localStorage.setItem(getCacheKey(), JSON.stringify(next));
  } catch {
    // Quota exceeded: drop oldest half and retry once
    const smallerIds = keptIds.slice(0, Math.max(2, Math.floor(keptIds.length / 2)));
    const smallerEntries: Record<string, CachedSessionEntry> = {};
    for (const id of smallerIds) {
      if (prunedEntries[id]) smallerEntries[id] = prunedEntries[id];
    }
    try {
      window.localStorage.setItem(
        getCacheKey(),
        JSON.stringify({ order: smallerIds, entries: smallerEntries }),
      );
    } catch {
      // ignore storage restrictions
    }
  }
}

export function compactTurnsForCache(turns: TurnRecordDto[]): TurnRecordDto[] {
  return turns.slice(0, MAX_CACHED_TURNS_PER_SESSION).map((t) => ({
    ...t,
    thoughtText:
      t.thoughtText.length > MAX_CACHED_TEXT_CHARS
        ? t.thoughtText.slice(0, MAX_CACHED_TEXT_CHARS)
        : t.thoughtText,
    answerMarkdown:
      t.answerMarkdown.length > MAX_CACHED_TEXT_CHARS * 2
        ? t.answerMarkdown.slice(0, MAX_CACHED_TEXT_CHARS * 2)
        : t.answerMarkdown,
    toolsJson: t.toolsJson.length > MAX_CACHED_TEXT_CHARS ? "[]" : t.toolsJson,
    ...(t.segmentsJson && t.segmentsJson.length > MAX_CACHED_TEXT_CHARS * 2
      ? { segmentsJson: undefined }
      : {}),
  }));
}

export function readCachedSessionTurns(
  sessionId: string | null | undefined,
): { turns: TurnRecordDto[]; updatedAt: number } | undefined {
  if (!sessionId) return undefined;
  const entry = readStore().entries[sessionId];
  if (!entry || !Array.isArray(entry.turns)) return undefined;
  return { turns: entry.turns, updatedAt: entry.updatedAt };
}

export function readCachedSessionState(
  sessionId: string | null | undefined,
): { state: SessionRuntimeViewDto; updatedAt: number } | undefined {
  if (!sessionId) return undefined;
  const entry = readStore().entries[sessionId];
  if (!entry?.state) return undefined;
  return { state: entry.state, updatedAt: entry.updatedAt };
}

export function writeCachedSessionTurns(sessionId: string, turns: TurnRecordDto[]): void {
  if (!sessionId) return;
  const store = readStore();
  const prev = store.entries[sessionId];
  store.entries[sessionId] = {
    ...prev,
    sessionId,
    turns: compactTurnsForCache(turns),
    updatedAt: Date.now(),
  };
  store.order = [sessionId, ...store.order.filter((id) => id !== sessionId)];
  writeStore(store);
}

export function writeCachedSessionState(sessionId: string, state: SessionRuntimeViewDto): void {
  if (!sessionId) return;
  const store = readStore();
  const prev = store.entries[sessionId];
  store.entries[sessionId] = {
    ...prev,
    sessionId,
    state,
    updatedAt: Date.now(),
  };
  store.order = [sessionId, ...store.order.filter((id) => id !== sessionId)];
  writeStore(store);
}

export function removeCachedSession(sessionId: string): void {
  if (!sessionId) return;
  const store = readStore();
  if (!store.entries[sessionId]) return;
  delete store.entries[sessionId];
  store.order = store.order.filter((id) => id !== sessionId);
  writeStore(store);
}
