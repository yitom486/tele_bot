import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import type {
  AvailableCommandDto,
  LiveStreamDeltaDto,
  PendingPermissionDto,
  QueuedPromptDto,
  RuntimeAuthFlowDto,
  TurnAttachmentDto,
  TurnSegmentDto,
} from "@shared/contracts";
import {
  pruneComposerAttachmentsMap,
  removeComposerAttachmentFromList,
  upsertComposerAttachmentList,
} from "@/lib/composer-drafts";
import { getDeepLinkParams } from "@/lib/platform";
import {
  pruneQueuedPromptsMap,
  shouldClearLiveStream,
  sortQueuedPrompts,
  upsertQueuedPromptList,
} from "@/lib/queue-state";

const MAX_PERSISTED_DRAFTS = 50;
const MAX_SINGLE_DRAFT_CHARS = 100_000;

const safeDraftStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(name, value);
    } catch {
      // ignore storage quota / private mode errors
    }
  },
  removeItem: (name) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(name);
    } catch {
      // ignore
    }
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
  hydrateLiveStreams: (streams: LiveStreamState[]) => void;
  upsertLiveStream: (payload: LiveStreamState) => void;
  batchUpsertLiveStreams: (payloads: LiveStreamState[]) => void;
  clearLiveStream: (
    sessionId: string,
    guard?: { expectedTurnId?: string; maxStartedAt?: number },
  ) => void;
  hydratePendingPermissions: (items: PendingPermissionDto[]) => void;
  upsertPendingPermission: (item: PendingPermissionDto) => void;
  removePendingPermission: (token: string) => void;
  upsertAuthFlow: (flow: RuntimeAuthFlowDto) => void;
  clearAuthFlow: (sessionId: string) => void;
  hydrateQueuedPrompts: (items: QueuedPromptDto[]) => void;
  setSessionQueuedPrompts: (sessionId: string, items: QueuedPromptDto[]) => void;
  upsertQueuedPrompt: (sessionId: string, item: QueuedPromptDto) => void;
  reconcileSessionQueuedPrompts: (
    sessionId: string,
    items: QueuedPromptDto[],
    expectedRevision: number,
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

const initialDeepLink = getDeepLinkParams();

export const useWorkbenchStore = create<WorkbenchStore>()(
  persist(
    (set) => ({
      activeTab: "reader",
      layoutWidth: "comfortable",
      selectedSessionId: initialDeepLink.sessionId ?? null,
      selectedTurnId: initialDeepLink.turnId ?? null,
      currentDir: "",
      openFilePath: null,
      sessionSearch: "",
      wsConnected: false,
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
      hydrateLiveStreams: (streams) =>
        set(() => {
          const next: Record<string, LiveStreamState> = {};
          for (const s of streams) {
            next[s.sessionId] = s;
          }
          return { liveStreams: next };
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
      hydratePendingPermissions: (items) =>
        set(() => {
          const next: Record<string, PendingPermissionDto> = {};
          for (const item of items) {
            next[item.token] = item;
          }
          return { pendingPermissions: next };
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
      hydrateQueuedPrompts: (items) =>
        set((s) => {
          const next: Record<string, QueuedPromptDto[]> = {};
          for (const item of items) {
            if (!next[item.sessionId]) next[item.sessionId] = [];
            next[item.sessionId].push(item);
          }
          for (const sid of Object.keys(next)) {
            next[sid] = sortQueuedPrompts(next[sid]);
          }
          const nextRevs: Record<string, number> = { ...s.queueRevisions };
          const touched = new Set<string>([
            ...Object.keys(s.queuedPrompts),
            ...Object.keys(next),
            ...Object.keys(s.queueRevisions),
          ]);
          for (const sid of touched) {
            nextRevs[sid] = (nextRevs[sid] ?? 0) + 1;
          }
          return {
            queuedPrompts: pruneQueuedPromptsMap(next),
            queueRevisions: nextRevs,
          };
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
      reconcileSessionQueuedPrompts: (sessionId, items, expectedRevision) =>
        set((s) => {
          if ((s.queueRevisions[sessionId] ?? 0) !== expectedRevision) {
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
      name: "tele_bot:drafts:v1",
      storage: createJSONStorage(() => safeDraftStorage),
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
