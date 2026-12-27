import type { SessionSummaryDto, TurnRecordDto } from "../../../src/shared/contracts";
import { cacheOwner } from "./platform";

const MAX_CACHED_SESSIONS = 8;
const MAX_CACHED_TURNS_PER_SESSION = 10;
const MAX_CACHED_TEXT_CHARS = 8_000;
const MAX_ENTRY_BYTES = 512 * 1024;
const MAX_AGE_MS = 24 * 60 * 60_000;
const STORE = "history";

const summaryKey = "tele_bot:sessions:v2:" + cacheOwner;

// Keep just the lightweight list for the first authenticated frame. No bootstrap,
// auth flow, network configuration or file contents are read from disk.
export function readSessionList(): SessionSummaryDto[] | undefined {
  if (!cacheOwner) return;
  try {
    const snapshot = JSON.parse(localStorage.getItem(summaryKey) ?? "null");
    const age = Date.now() - snapshot?.savedAt;
    if (age >= 0 && age < MAX_AGE_MS && Array.isArray(snapshot?.sessions) &&
        snapshot.sessions.every((s: SessionSummaryDto) => typeof s?.id === "string" &&
          typeof s.displayTitle === "string" && typeof s.runtimeName === "string" &&
          typeof s.workspaceRoot === "string")) return snapshot.sessions;
    localStorage.removeItem(summaryKey);
  } catch { /* Optional storage. */ }
}

export function saveSessionList(sessions: SessionSummaryDto[] | undefined) {
  if (!cacheOwner) return;
  try {
    // The previous version duplicated history across two unbounded synchronous writes.
    localStorage.removeItem("tele_bot:boot:v1:" + cacheOwner);
    localStorage.removeItem("tele_bot:session-lru:v1:" + cacheOwner);
    if (sessions) localStorage.setItem(summaryKey, JSON.stringify({ savedAt: Date.now(), sessions }));
    else localStorage.removeItem(summaryKey);
  } catch { /* Quota errors leave the network-backed query intact. */ }
}

let opening: Promise<IDBDatabase | undefined> | undefined;

// Only cache recent display records. Live routing, runtime capabilities, queues
// and approvals must come from the current authenticated connection.
function database() {
  if (!cacheOwner) return Promise.resolve(undefined);
  return opening ??= new Promise<IDBDatabase | undefined>(resolve => {
    const request = indexedDB.open("tele_bot:reader", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: ["owner", "sessionId"] });
      store.createIndex("recent", ["owner", "updatedAt", "sessionId"]);
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
    request.onerror = request.onblocked = () => resolve(undefined);
  }).catch(() => undefined);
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

export async function readCachedSessionTurns(sessionId: string): Promise<TurnRecordDto[] | undefined> {
  const db = await database();
  if (!db || !cacheOwner) return;
  try {
    const request = db.transaction(STORE).objectStore(STORE).get([cacheOwner, sessionId]);
    return await new Promise<TurnRecordDto[] | undefined>(resolve => {
      request.onerror = () => resolve(undefined);
      request.onsuccess = () => {
        const data = request.result;
        const age = Date.now() - data?.updatedAt;
        const valid = age >= 0 && age < MAX_AGE_MS && Array.isArray(data?.turns) &&
          data.turns.length <= MAX_CACHED_TURNS_PER_SESSION && data.turns.every((t: TurnRecordDto) =>
            t?.sessionId === sessionId && typeof t.id === "string" && typeof t.answerMarkdown === "string" &&
            typeof t.userPrompt === "string" && typeof t.thoughtText === "string" && typeof t.toolsJson === "string");
        resolve(valid ? data.turns : undefined);
      };
    });
  } catch { return undefined; }
}

export async function writeCachedSessionTurns(sessionId: string, records: TurnRecordDto[]) {
  const db = await database();
  if (!db || !cacheOwner) return;
  try {
    const turns: TurnRecordDto[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const turn of compactTurnsForCache(records)) {
      if (turn.sessionId !== sessionId) break;
      bytes += encoder.encode(JSON.stringify(turn)).length;
      if (bytes > MAX_ENTRY_BYTES) break;
      turns.push(turn);
    }
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    const updatedAt = Date.now();
    if (turns.length) store.put({ owner: cacheOwner, sessionId, updatedAt, turns });
    else store.delete([cacheOwner, sessionId]);
    // Walk index keys only, never deserialize other sessions on the hot path.
    const range = IDBKeyRange.bound([cacheOwner], [cacheOwner, []]);
    const cursor = store.index("recent").openKeyCursor(range, "prev");
    let count = 0;
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      const time = Array.isArray(row.key) ? Number(row.key[1]) : 0;
      if (updatedAt - time >= MAX_AGE_MS || ++count > MAX_CACHED_SESSIONS) store.delete(row.primaryKey);
      row.continue();
    };
  } catch { /* Private browsing or quota limits must never block live history. */ }
}

export async function removeCachedSession(sessionId: string) {
  const db = await database();
  if (!db || !cacheOwner) return;
  try {
    db.transaction(STORE, "readwrite").objectStore(STORE).delete([cacheOwner, sessionId]);
  } catch { /* Optional cache. */ }
}
