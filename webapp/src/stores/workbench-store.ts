import { create } from "zustand";
import type { LiveStreamDeltaDto } from "@shared/contracts";
import { getDeepLinkParams } from "@/lib/telegram";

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
        return {
          liveStreams: {
            ...s.liveStreams,
            [payload.sessionId]: {
              sessionId: payload.sessionId,
              userPrompt: payload.userPrompt || prev?.userPrompt || "",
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
}));
