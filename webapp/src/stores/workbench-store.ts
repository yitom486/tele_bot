import { create } from "zustand";
import { getDeepLinkParams } from "@/lib/telegram";

export type WorkbenchTab = "reader" | "controls" | "files" | "sessions";

export interface LiveStreamState {
  sessionId: string;
  phase: "thinking" | "tooling" | "answering" | "done" | "stopped" | "error";
  elapsedSec: number;
  thoughtLength: number;
  toolCount: number;
  answerLength: number;
  answerPreview: string;
}

interface WorkbenchStore {
  activeTab: WorkbenchTab;
  selectedSessionId: string | null;
  selectedTurnId: string | null;
  currentDir: string;
  openFilePath: string | null;
  zoomMermaidSvg: string | null;
  sessionSearch: string;
  wsConnected: boolean;
  liveStreams: Record<string, LiveStreamState>;

  setActiveTab: (tab: WorkbenchTab) => void;
  selectSession: (sessionId: string | null) => void;
  selectTurn: (turnId: string | null) => void;
  setCurrentDir: (dir: string) => void;
  setOpenFilePath: (path: string | null) => void;
  setZoomMermaidSvg: (svg: string | null) => void;
  setSessionSearch: (q: string) => void;
  setWsConnected: (connected: boolean) => void;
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
  zoomMermaidSvg: null,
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
  setZoomMermaidSvg: (zoomMermaidSvg) => set({ zoomMermaidSvg }),
  setSessionSearch: (sessionSearch) => set({ sessionSearch }),
  setWsConnected: (wsConnected) => set({ wsConnected }),
  upsertLiveStream: (payload) =>
    set((s) => ({
      liveStreams: {
        ...s.liveStreams,
        [payload.sessionId]: payload,
      },
    })),
  clearLiveStream: (sessionId) =>
    set((s) => {
      const next = { ...s.liveStreams };
      delete next[sessionId];
      return { liveStreams: next };
    }),
}));
