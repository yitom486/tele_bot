import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";
import { shallow } from "zustand/vanilla/shallow";
import type {
  AvailableCommandDto,
  LiveStreamDeltaDto,
  PendingPermissionDto,
  QueuedPromptDto,
  RuntimeAuthFlowDto,
  TurnAttachmentDto,
  TurnSegmentDto,
  WebAppRealtimeEvent,
} from "@shared/contracts";
import {
  pruneComposerAttachmentsMap,
  removeComposerAttachmentFromList,
  upsertComposerAttachmentList,
} from "@/lib/composer-drafts";
import { changedTurn } from "@/lib/realtime-sync";
import { readView, loadAnchor } from "@/lib/workbench-resume";
import { rememberReaderPosition } from "@/lib/session-lru";
import { cacheOwner, getDeepLinkParams, isDevBypassEnabled } from "@/lib/platform";
import {
  pruneQueuedPromptsMap,
  shouldClearLiveStream,
  sortQueuedPrompts,
  upsertQueuedPromptList,
} from "@/lib/queue-state";

const MAX_PERSISTED_DRAFTS = 50;
const MAX_SINGLE_DRAFT_CHARS = 100_000;

const legacyKey = "tele_bot:drafts:v1";
const draftOwner = cacheOwner ?? (typeof window !== "undefined" && isDevBypassEnabled() ? "dev" : null);
type DraftState = Pick<WorkbenchStore, "layoutWidth" | "composerDrafts" | "composerAttachments" |
  "terminalDrafts" | "cachedCommandsByRuntime" | "queuedPrompts">;

let lastSaved: DraftState | undefined;
const safeDraftStorage: PersistStorage<DraftState> = {
  getItem(name) {
    if (!draftOwner) return null;
    try {
      return JSON.parse(localStorage.getItem(name) ?? "null");
    } catch { return null; }
  },
  setItem(name, value) {
    // Zustand invokes persist even on a stream delta. Skip serialization and
    // synchronous storage entirely when none of the persisted maps changed.
    if (!draftOwner || shallow(lastSaved, value.state)) return;
    try {
      localStorage.setItem(name, JSON.stringify(value));
      lastSaved = value.state;
    } catch { /* Keep editing in memory when storage is full. */ }
  },
  removeItem(name) {
    lastSaved = undefined;
    try { localStorage.removeItem(name); } catch { /* Storage is optional. */ }
  },
};

function pruneDraftsMap(drafts: Record<string, string>): Record<string, string> {
  const entries = Object.entries(drafts).filter(([, v]) => v.length > 0);
  const sliced =
    entries.length > MAX_PERSISTED_DRAFTS
      ? entries.slice(entries.length - MAX_PERSISTED_DRAFTS)
      : entries;
  return Object.fromEntries(sliced);
}

function reconcileSegments(
  prev: TurnSegmentDto[] | undefined,
  next: TurnSegmentDto[] | undefined,
): TurnSegmentDto[] | undefined {
  if (!next) return prev;
  if (!prev || prev.length === 0) return next;
  return next.map((seg, i) => {
    const old = prev[i];
    if (!old || old.id !== seg.id || old.type !== seg.type) return seg;
    if (
      (old.type === "text" && seg.type === "text" && old.text === seg.text) ||
      (old.type === "thought" && seg.type === "thought" && old.text === seg.text) ||
      (old.type === "tool" && seg.type === "tool" && old.toolCallId === seg.toolCallId) ||
      (old.type === "image" && seg.type === "image" && old.image.id === seg.image.id)
    ) {
      return old;
    }
    return seg;
  });
}

function mergeLiveStreamEntry(
  prev: LiveStreamState | undefined,
  payload: LiveStreamState,
): LiveStreamState {
  if (prev && changedTurn(prev, payload)) prev = undefined;
  if (payload.incremental) {
    const mergedThought =
      (prev?.thoughtText ?? "") + (payload.thoughtDelta ?? payload.thoughtText ?? "");
    const mergedAnswer =
      (prev?.answerMarkdown ?? "") + (payload.answerDelta ?? payload.answerMarkdown ?? "");
    let mergedSegments = prev?.segments;
    if (payload.segmentDelta) {
      const { index, id, type, delta } = payload.segmentDelta;
      const base = mergedSegments ?? [];
      const target = base[index];
      if (target && target.id === id && target.type === type) {
        mergedSegments = base.slice();
        mergedSegments[index] = { ...target, text: target.text + delta };
      } else if (index === base.length) {
        mergedSegments = [...base, { type, id, text: delta }];
      } else if (payload.segments) {
        mergedSegments = reconcileSegments(base, payload.segments);
      }
    }
    return {
      turnId: payload.turnId ?? prev?.turnId,
      requestId: payload.requestId ?? prev?.requestId,
      sessionId: payload.sessionId,
      userPrompt: payload.userPrompt || prev?.userPrompt || "",
      attachments: payload.attachments ?? prev?.attachments,
      outputImages: payload.outputImages ?? prev?.outputImages,
      segments: mergedSegments,
      startedAt: payload.startedAt ?? prev?.startedAt ?? Date.now(),
      phase: payload.phase,
      elapsedSec: payload.elapsedSec,
      thoughtLength: mergedThought.length,
      thoughtText: mergedThought,
      toolCount: payload.toolCount,
      tools: payload.tools ?? prev?.tools ?? [],
      plan: payload.plan ?? prev?.plan,
      liveNotice: payload.liveNotice ?? prev?.liveNotice,
      proposedPlan: payload.proposedPlan ?? prev?.proposedPlan,
      answerLength: mergedAnswer.length,
      answerMarkdown: mergedAnswer,
      answerPreview: mergedAnswer.slice(-2400),
    };
  }

  return {
    ...payload,
    turnId: payload.turnId ?? prev?.turnId,
    attachments: payload.attachments ?? prev?.attachments,
    outputImages: payload.outputImages ?? prev?.outputImages,
    tools: payload.tools ?? prev?.tools ?? [],
    plan: payload.plan ?? prev?.plan,
    liveNotice: payload.liveNotice ?? prev?.liveNotice,
    proposedPlan: payload.proposedPlan ?? prev?.proposedPlan,
    segments: reconcileSegments(prev?.segments, payload.segments),
    startedAt: payload.startedAt ?? prev?.startedAt ?? Date.now(),
  };
}

export type WorkbenchTab = "reader" | "terminal" | "controls" | "files" | "sessions";
export type WorkbenchLayoutWidth = "comfortable" | "full";

export type LiveStreamState = LiveStreamDeltaDto;

export type InAppNotificationKind = "done" | "error" | "permission" | "question";

export interface InAppNotificationItem {
  id: string;
  sessionId: string;
  sessionTitle: string;
  kind: InAppNotificationKind;
  summary: string;
  createdAt: number;
}

const MAX_IN_APP_NOTIFICATIONS = 4;

interface WorkbenchStore {
  activeTab: WorkbenchTab;
  layoutWidth: WorkbenchLayoutWidth;
  selectedSessionId: string | null;
  selectedTurnId: string | null;
  currentDir: string;
  openFilePath: string | null;
  sessionSearch: string;
  wsConnected: boolean;
  snapshotRevision: number;
  liveStreams: Record<string, LiveStreamState>;
  pendingPermissions: Record<string, PendingPermissionDto>;
  authFlows: Record<string, RuntimeAuthFlowDto>;
  queuedPrompts: Record<string, QueuedPromptDto[]>;
  queueRevisions: Record<string, number>;
  unreadBySession: Record<string, number>;
  inAppNotifications: InAppNotificationItem[];
  composerDrafts: Record<string, string>;
  composerAttachments: Record<string, TurnAttachmentDto[]>;
  terminalDrafts: Record<string, string>;
  cachedCommandsByRuntime: Record<string, AvailableCommandDto[]>;
  pendingComposerDraft: string | null;

  setActiveTab: (tab: WorkbenchTab) => void;
  setLayoutWidth: (width: WorkbenchLayoutWidth) => void;
  selectSession: (sessionId: string | null) => void;
  selectTurn: (turnId: string | null) => void;
  setCurrentDir: (dir: string) => void;
  setOpenFilePath: (path: string | null) => void;
  setSessionSearch: (q: string) => void;
  setWsConnected: (connected: boolean) => void;
  applyRealtimeSnapshot: (hello: Extract<WebAppRealtimeEvent, { type: "hello" }>) => void;
  upsertLiveStream: (payload: LiveStreamState) => void;
  batchUpsertLiveStreams: (payloads: LiveStreamState[]) => void;
  clearLiveStream: (
    sessionId: string,
    guard?: { expectedTurnId?: string; maxStartedAt?: number },
  ) => void;
  upsertPendingPermission: (item: PendingPermissionDto) => void;
  removePendingPermission: (token: string) => void;
  upsertAuthFlow: (flow: RuntimeAuthFlowDto) => void;
  clearAuthFlow: (sessionId: string) => void;
  setSessionQueuedPrompts: (sessionId: string, items: QueuedPromptDto[]) => void;
  upsertQueuedPrompt: (sessionId: string, item: QueuedPromptDto) => void;
  reconcileSessionQueuedPrompts: (
    sessionId: string,
    items: QueuedPromptDto[],
    expectedRevision: number,
    expectedSnapshot: number,
  ) => void;
  pushInAppNotification: (
    item: Omit<InAppNotificationItem, "id" | "createdAt"> & { id?: string; incrementUnread?: boolean },
  ) => void;
  dismissInAppNotification: (id: string) => void;
  markSessionRead: (sessionId: string) => void;
  setComposerDraft: (sessionId: string, text: string) => void;
  clearComposerDraft: (sessionId: string) => void;
  addComposerAttachment: (sessionId: string, attachment: TurnAttachmentDto) => void;
  removeComposerAttachment: (sessionId: string, attachmentId: string) => void;
  clearComposerAttachments: (sessionId: string) => void;
  setTerminalDraft: (sessionId: string, text: string) => void;
  clearTerminalDraft: (sessionId: string) => void;
  setRuntimeCommandsCache: (runtimeId: string, commands: AvailableCommandDto[]) => void;
  setPendingComposerDraft: (text: string | null) => void;
}

const initialDeepLink = typeof window === "undefined" ? {} : getDeepLinkParams();

// A session or turn link is an explicit destination, never reopen a file over it.
const resume = initialDeepLink.sessionId || initialDeepLink.turnId ? undefined : readView();
if (resume?.selectedSessionId) {
  const anchor = loadAnchor(resume.selectedSessionId);
  if (anchor) rememberReaderPosition(resume.selectedSessionId, anchor);
}

export const useWorkbenchStore = create<WorkbenchStore>()(
  persist(
    (set) => ({
      activeTab: resume?.activeTab ?? "reader",
      layoutWidth: "comfortable",
      selectedSessionId: initialDeepLink.sessionId ?? resume?.selectedSessionId ?? null,
      selectedTurnId: initialDeepLink.turnId ?? null,
      currentDir: resume?.currentDir ?? "",
      openFilePath: resume?.openFilePath ?? null,
      sessionSearch: "",
      wsConnected: false,
      snapshotRevision: 0,
      liveStreams: {},
      pendingPermissions: {},
      authFlows: {},
      queuedPrompts: {},
      queueRevisions: {},
      unreadBySession: {},
      inAppNotifications: [],
      composerDrafts: {},
      composerAttachments: {},
      terminalDrafts: {},
      cachedCommandsByRuntime: {},
      pendingComposerDraft: null,

      setActiveTab: (activeTab) =>
        set((s) => {
          if (activeTab === "reader" && s.selectedSessionId) {
            const sid = s.selectedSessionId;
            const hasUnread = Boolean(s.unreadBySession[sid]);
            const filtered = s.inAppNotifications.filter((n) => n.sessionId !== sid);
            if (hasUnread || filtered.length !== s.inAppNotifications.length) {
              const nextUnread = { ...s.unreadBySession };
              delete nextUnread[sid];
              return { activeTab, unreadBySession: nextUnread, inAppNotifications: filtered };
            }
          }
          return { activeTab };
        }),
      setLayoutWidth: (layoutWidth) => set({ layoutWidth }),
      selectSession: (selectedSessionId) =>
        set((s) => {
          const nextUnread = { ...s.unreadBySession };
          let nextNotifs = s.inAppNotifications;
          if (selectedSessionId) {
            delete nextUnread[selectedSessionId];
            nextNotifs = s.inAppNotifications.filter((n) => n.sessionId !== selectedSessionId);
          }
          return {
            selectedSessionId,
            selectedTurnId: s.selectedSessionId === selectedSessionId ? s.selectedTurnId : null,
            currentDir: s.selectedSessionId === selectedSessionId ? s.currentDir : "",
            openFilePath: s.selectedSessionId === selectedSessionId ? s.openFilePath : null,
            unreadBySession: nextUnread,
            inAppNotifications: nextNotifs,
          };
        }),
      selectTurn: (selectedTurnId) => set({ selectedTurnId }),
      setCurrentDir: (currentDir) => set({ currentDir }),
      setOpenFilePath: (openFilePath) => set({ openFilePath }),
      setSessionSearch: (sessionSearch) => set({ sessionSearch }),
      setWsConnected: (wsConnected) => set({ wsConnected }),
      applyRealtimeSnapshot: (hello) =>
        set((s) => {
          const queues: Record<string, QueuedPromptDto[]> = {};
          for (const item of hello.queuedPrompts ?? []) {
            (queues[item.sessionId] ??= []).push(item);
          }
          // Replace all three views together. Even sessions absent from hello invalidate old reads.
          return {
            wsConnected: true,
            snapshotRevision: s.snapshotRevision + 1,
            liveStreams: Object.fromEntries((hello.activeStreams ?? []).map((x) => [x.sessionId, x])),
            pendingPermissions: Object.fromEntries((hello.pendingPermissions ?? []).map((x) => [x.token, x])),
            queuedPrompts: pruneQueuedPromptsMap(queues),
            queueRevisions: {},
          };
        }),
      upsertLiveStream: (payload) =>
        set((s) => ({
          liveStreams: {
            ...s.liveStreams,
            [payload.sessionId]: mergeLiveStreamEntry(s.liveStreams[payload.sessionId], payload),
          },
        })),
      batchUpsertLiveStreams: (payloads) =>
        set((s) => {
          if (payloads.length === 0) return s;
          const next = { ...s.liveStreams };
          for (const payload of payloads) {
            next[payload.sessionId] = mergeLiveStreamEntry(next[payload.sessionId], payload);
          }
          return { liveStreams: next };
        }),
      clearLiveStream: (sessionId, guard) =>
        set((s) => {
          if (!shouldClearLiveStream(s.liveStreams[sessionId], guard)) {
            return s;
          }
          const next = { ...s.liveStreams };
          delete next[sessionId];
          return { liveStreams: next };
        }),
      upsertPendingPermission: (item) =>
        set((s) => ({
          pendingPermissions: { ...s.pendingPermissions, [item.token]: item },
        })),
      removePendingPermission: (token) =>
        set((s) => {
          if (!(token in s.pendingPermissions)) return s;
          const next = { ...s.pendingPermissions };
          delete next[token];
          return { pendingPermissions: next };
        }),
      setSessionQueuedPrompts: (sessionId, items) =>
        set((s) => {
          const next = { ...s.queuedPrompts };
          if (items.length === 0) {
            delete next[sessionId];
          } else {
            next[sessionId] = sortQueuedPrompts(items);
          }
          return {
            queuedPrompts: pruneQueuedPromptsMap(next),
            queueRevisions: {
              ...s.queueRevisions,
              [sessionId]: (s.queueRevisions[sessionId] ?? 0) + 1,
            },
          };
        }),
      upsertQueuedPrompt: (sessionId, item) =>
        set((s) => {
          const prev = s.queuedPrompts[sessionId] ?? [];
          const merged = upsertQueuedPromptList(prev, item);
          return {
            queuedPrompts: pruneQueuedPromptsMap({
              ...s.queuedPrompts,
              [sessionId]: merged,
            }),
            queueRevisions: {
              ...s.queueRevisions,
              [sessionId]: (s.queueRevisions[sessionId] ?? 0) + 1,
            },
          };
        }),
      reconcileSessionQueuedPrompts: (sessionId, items, expectedRevision, expectedSnapshot) =>
        set((s) => {
          if (
            s.snapshotRevision !== expectedSnapshot ||
            (s.queueRevisions[sessionId] ?? 0) !== expectedRevision
          ) {
            return s;
          }
          const next = { ...s.queuedPrompts };
          if (items.length === 0) {
            delete next[sessionId];
          } else {
            next[sessionId] = sortQueuedPrompts(items);
          }
          return {
            queuedPrompts: pruneQueuedPromptsMap(next),
            queueRevisions: {
              ...s.queueRevisions,
              [sessionId]: expectedRevision + 1,
            },
          };
        }),
      setComposerDraft: (sessionId, text) =>
        set((s) => {
          const bounded =
            text.length > MAX_SINGLE_DRAFT_CHARS ? text.slice(0, MAX_SINGLE_DRAFT_CHARS) : text;
          const prevVal = s.composerDrafts[sessionId] ?? "";
          if (prevVal === bounded) return s;
          const next = { ...s.composerDrafts };
          if (!bounded) {
            delete next[sessionId];
          } else {
            // Re-insert at tail to preserve LRU recency
            delete next[sessionId];
            next[sessionId] = bounded;
          }
          return { composerDrafts: pruneDraftsMap(next) };
        }),
      clearComposerDraft: (sessionId) =>
        set((s) => {
          if (!(sessionId in s.composerDrafts)) return s;
          const next = { ...s.composerDrafts };
          delete next[sessionId];
          return { composerDrafts: next };
        }),
      addComposerAttachment: (sessionId, attachment) =>
        set((s) => {
          const next = { ...s.composerAttachments };
          const updated = upsertComposerAttachmentList(next[sessionId], attachment);
          delete next[sessionId];
          next[sessionId] = updated;
          return { composerAttachments: pruneComposerAttachmentsMap(next) };
        }),
      removeComposerAttachment: (sessionId, attachmentId) =>
        set((s) => {
          const prev = s.composerAttachments[sessionId];
          if (!prev || prev.length === 0) return s;
          const filtered = removeComposerAttachmentFromList(prev, attachmentId);
          if (filtered.length === prev.length) return s;
          const next = { ...s.composerAttachments };
          if (filtered.length === 0) {
            delete next[sessionId];
          } else {
            next[sessionId] = filtered;
          }
          return { composerAttachments: next };
        }),
      clearComposerAttachments: (sessionId) =>
        set((s) => {
          if (!(sessionId in s.composerAttachments)) return s;
          const next = { ...s.composerAttachments };
          delete next[sessionId];
          return { composerAttachments: next };
        }),
      setTerminalDraft: (sessionId, text) =>
        set((s) => {
          const bounded =
            text.length > MAX_SINGLE_DRAFT_CHARS ? text.slice(0, MAX_SINGLE_DRAFT_CHARS) : text;
          const prevVal = s.terminalDrafts[sessionId] ?? "";
          if (prevVal === bounded) return s;
          const next = { ...s.terminalDrafts };
          if (!bounded) {
            delete next[sessionId];
          } else {
            delete next[sessionId];
            next[sessionId] = bounded;
          }
          return { terminalDrafts: pruneDraftsMap(next) };
        }),
      clearTerminalDraft: (sessionId) =>
        set((s) => {
          if (!(sessionId in s.terminalDrafts)) return s;
          const next = { ...s.terminalDrafts };
          delete next[sessionId];
          return { terminalDrafts: next };
        }),
      setRuntimeCommandsCache: (runtimeId, commands) =>
        set((s) => {
          if (!runtimeId || commands.length === 0) return s;
          const prev = s.cachedCommandsByRuntime[runtimeId];
          if (
            prev &&
            prev.length === commands.length &&
            prev.every(
              (c, i) =>
                c.name === commands[i]?.name &&
                c.description === commands[i]?.description &&
                (c.input?.hint ?? "") === (commands[i]?.input?.hint ?? ""),
            )
          ) {
            return s;
          }
          return {
            cachedCommandsByRuntime: {
              ...s.cachedCommandsByRuntime,
              [runtimeId]: commands,
            },
          };
        }),
      setPendingComposerDraft: (pendingComposerDraft) => set({ pendingComposerDraft }),
      pushInAppNotification: ({ id, incrementUnread = true, ...rest }) =>
        set((s) => {
          const entry: InAppNotificationItem = {
            ...rest,
            id: id ?? `notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            createdAt: Date.now(),
          };
          const deduped = s.inAppNotifications.filter((n) => n.id !== entry.id);
          const nextNotifs = [entry, ...deduped].slice(0, MAX_IN_APP_NOTIFICATIONS);
          const nextUnread = incrementUnread
            ? {
                ...s.unreadBySession,
                [entry.sessionId]: (s.unreadBySession[entry.sessionId] ?? 0) + 1,
              }
            : s.unreadBySession;
          return {
            inAppNotifications: nextNotifs,
            unreadBySession: nextUnread,
          };
        }),
      dismissInAppNotification: (id) =>
        set((s) => ({
          inAppNotifications: s.inAppNotifications.filter((n) => n.id !== id),
        })),
      markSessionRead: (sessionId) =>
        set((s) => {
          if (!s.unreadBySession[sessionId]) return s;
          const nextUnread = { ...s.unreadBySession };
          delete nextUnread[sessionId];
          return {
            unreadBySession: nextUnread,
            inAppNotifications: s.inAppNotifications.filter((n) => n.sessionId !== sessionId),
          };
        }),
      upsertAuthFlow: (flow) =>
        set((s) => {
          // A delayed HTTP response can arrive after a newer WebSocket update.
          const current = s.authFlows[flow.sessionId];
          if (current && (current.startedAt > flow.startedAt ||
            (current.flowId === flow.flowId && current.updatedAt >= flow.updatedAt))) return s;
          return { authFlows: { ...s.authFlows, [flow.sessionId]: flow } };
        }),
      clearAuthFlow: (sessionId) =>
        set((s) => {
          if (!(sessionId in s.authFlows)) return s;
          const next = { ...s.authFlows };
          delete next[sessionId];
          return { authFlows: next };
        }),
    }),
    {
      name: legacyKey + ":" + draftOwner,
      storage: safeDraftStorage,
      partialize: (state) => ({
        layoutWidth: state.layoutWidth,
        composerDrafts: state.composerDrafts,
        composerAttachments: state.composerAttachments,
        terminalDrafts: state.terminalDrafts,
        cachedCommandsByRuntime: state.cachedCommandsByRuntime,
        queuedPrompts: state.queuedPrompts,
      }),
      version: 1,
    },
  ),
);

// The old key was shared across accounts. Transfer only sessions in the
// authenticated list and leave other accounts' drafts available for migration.
export function migrateLegacyDrafts(sessions: readonly { id: string }[]) {
  if (!draftOwner) return;
  try {
    const raw = localStorage.getItem(legacyKey);
    if (!raw) return;
    const legacy: { version: number; state: Partial<DraftState> } = JSON.parse(raw);
    if (legacy.version !== 1 || !legacy.state) return;
    const current = useWorkbenchStore.getState();
    const updates: Partial<DraftState> = {};
    for (const field of ["composerDrafts", "terminalDrafts", "composerAttachments"] as const) {
      const old = legacy.state[field];
      if (!old) continue;
      const owned = Object.fromEntries(sessions.flatMap(({ id }) => {
        const item = old[id];
        if (field === "composerAttachments" ? !Array.isArray(item) : typeof item !== "string") return [];
        delete old[id];
        return [[id, item]];
      }));
      if (Object.keys(owned).length) Object.assign(updates, { [field]: { ...owned, ...current[field] } });
    }
    if (!Object.keys(updates).length) return;
    useWorkbenchStore.setState(updates);
    // Do not discard the source if the scoped write failed.
    if (Object.entries(updates).every(([key, value]) => lastSaved?.[key as keyof DraftState] === value)) {
      localStorage.setItem(legacyKey, JSON.stringify(legacy));
    }
  } catch { /* An old or malformed cache must never block startup. */ }
}
