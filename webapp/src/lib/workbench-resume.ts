import type { WorkbenchTab } from "../stores/workbench-store";
import type { ReaderPosition } from "./session-lru";
import { cacheOwner } from "./platform";

const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const viewKey = "tele_bot:view:v1:" + cacheOwner;
const anchorKey = "tele_bot:anchor:v1:" + cacheOwner;

type View = {
  selectedSessionId: string | null;
  activeTab: WorkbenchTab;
  currentDir: string;
  openFilePath: string | null;
};

function read(key: string): unknown {
  if (!cacheOwner) return;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (value && typeof value === "object" && "savedAt" in value && typeof value.savedAt === "number") {
      const age = Date.now() - value.savedAt;
      if (age >= 0 && age < MAX_AGE_MS) return value;
    }
    localStorage.removeItem(key);
  } catch { /* Storage is optional in a WebView. */ }
}

function write(key: string, value: object | null) {
  if (!cacheOwner) return;
  try {
    if (value) localStorage.setItem(key, JSON.stringify({ ...value, savedAt: Date.now() }));
    else localStorage.removeItem(key);
  } catch { /* Do not block navigation on storage quota errors. */ }
}

function isRelativePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 4096 && !path.startsWith("/") &&
    !path.includes("\\") && !path.includes("\0") && !path.split("/").includes("..");
}

export function readView(): View | undefined {
  const item = read(viewKey);
  if (!item || typeof item !== "object" || !("selectedSessionId" in item) || !("activeTab" in item)) return;
  const { selectedSessionId, activeTab } = item;
  if (typeof selectedSessionId !== "string" || !/^[\w-]{1,128}$/.test(selectedSessionId)) return;
  if (activeTab !== "reader" && activeTab !== "files" && activeTab !== "sessions" &&
      activeTab !== "terminal" && activeTab !== "controls") return;
  return {
    selectedSessionId, activeTab,
    currentDir: "currentDir" in item && isRelativePath(item.currentDir) ? item.currentDir : "",
    openFilePath: "openFilePath" in item && isRelativePath(item.openFilePath) ? item.openFilePath : null,
  };
}

// Subscribe to navigation only. Streaming deltas and keystrokes must not rewrite the bookmark.
export function saveView(view: View, prev?: View) {
  const { selectedSessionId, activeTab, currentDir, openFilePath } = view;
  if (prev && prev.selectedSessionId === selectedSessionId && prev.activeTab === activeTab &&
      prev.currentDir === currentDir && prev.openFilePath === openFilePath) return;
  write(viewKey, selectedSessionId ? { selectedSessionId, activeTab, currentDir, openFilePath } : null);
}

export function loadAnchor(sessionId: string): ReaderPosition | undefined {
  const value = read(anchorKey);
  if (!value || typeof value !== "object" || !("sessionId" in value) || value.sessionId !== sessionId ||
      !("messageId" in value) || typeof value.messageId !== "string" || value.messageId.length > 256 ||
      !("offsetTop" in value) || typeof value.offsetTop !== "number" || !Number.isFinite(value.offsetTop) ||
      !("loadedTurns" in value) || typeof value.loadedTurns !== "number" || !Number.isSafeInteger(value.loadedTurns) ||
      value.loadedTurns < 0) return;
  return { messageId: value.messageId, offsetTop: value.offsetTop, loadedTurns: Math.min(300, value.loadedTurns) };
}

export function saveAnchor(sessionId: string, position?: ReaderPosition) {
  if (position) write(anchorKey, { sessionId, ...position });
  else if (loadAnchor(sessionId)) write(anchorKey, null);
}

export function clearResume() {
  write(viewKey, null);
  write(anchorKey, null);
}
