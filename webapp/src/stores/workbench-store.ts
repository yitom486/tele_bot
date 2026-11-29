import { create } from "zustand";
import type { LiveStreamDeltaDto, PendingPermissionDto, TurnSegmentDto } from "@shared/contracts";
import { getDeepLinkParams } from "@/lib/telegram";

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

export type WorkbenchTab = "reader" | "terminal" | "controls" | "files" | "sessions";

export type LiveStreamState = LiveStreamDeltaDto;

interface WorkbenchStore {
  activeTab: WorkbenchTab;
  selectedSessionId: string | null;
  selectedTurnId: string | null;
  currentDir: string;
  openFilePath: string | null;
  sessionSearch: string;
  wsConnected: boolean;
  liveStreams: Record<string, LiveStreamState>;
  pendingPermissions: Record<string, PendingPermissionDto>;
  pendingComposerDraft: string | null;

  setActiveTab: (tab: WorkbenchTab) => void;
  selectSession: (sessionId: string | null) => void;
  selectTurn: (turnId: string | null) => void;
  setCurrentDir: (dir: string) => void;
  setOpenFilePath: (path: string | null) => void;
  setSessionSearch: (q: string) => void;
  setWsConnected: (connected: boolean) => void;
  hydrateLiveStreams: (streams: LiveStreamState[]) => void;
  upsertLiveStream: (payload: LiveStreamState) => void;
  clearLiveStream: (sessionId: string) => void;
  hydratePendingPermissions: (items: PendingPermissionDto[]) => void;
  upsertPendingPermission: (item: PendingPermissionDto) => void;
  removePendingPermission: (token: string) => void;
  setPendingComposerDraft: (text: string | null) => void;
}

const initialDeepLink = getDeepLinkParams();

export const useWorkbenchStore = create<WorkbenchStore>((set) => ({
  activeTab: "reader",
  selectedSessionId: initialDeepLink.sessionId ?? null,
  selectedTurnId: initialDeepLink.turnId ?? null,
  currentDir: "",
  openFilePath: null,
  sessionSearch: "",
  wsConnected: false,
  liveStreams: {},
  pendingPermissions: {},
  pendingComposerDraft: null,

  setActiveTab: (activeTab) => set({ activeTab }),
  selectSession: (selectedSessionId) =>
    set((s) => ({
      selectedSessionId,
      selectedTurnId: s.selectedSessionId === selectedSessionId ? s.selectedTurnId : null,
      currentDir: s.selectedSessionId === selectedSessionId ? s.currentDir : "",
      openFilePath: s.selectedSessionId === selectedSessionId ? s.openFilePath : null,
    })),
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
    set((s) => {
      const prev = s.liveStreams[payload.sessionId];
      if (payload.incremental) {
        const mergedThought = (prev?.thoughtText ?? "") + (payload.thoughtDelta ?? payload.thoughtText ?? "");
        const mergedAnswer = (prev?.answerMarkdown ?? "") + (payload.answerDelta ?? payload.answerMarkdown ?? "");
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
          liveStreams: {
            ...s.liveStreams,
            [payload.sessionId]: {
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
              tools: payload.tools,
              answerLength: mergedAnswer.length,
              answerMarkdown: mergedAnswer,
              answerPreview: mergedAnswer.slice(-2400),
            },
          },
        };
      }

      return {
        liveStreams: {
          ...s.liveStreams,
          [payload.sessionId]: {
            ...payload,
            attachments: payload.attachments ?? prev?.attachments,
            outputImages: payload.outputImages ?? prev?.outputImages,
            segments: reconcileSegments(prev?.segments, payload.segments),
            startedAt: payload.startedAt ?? prev?.startedAt ?? Date.now(),
          },
        },
      };
    }),
  clearLiveStream: (sessionId) =>
    set((s) => {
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
  setPendingComposerDraft: (pendingComposerDraft) => set({ pendingComposerDraft }),
}));
