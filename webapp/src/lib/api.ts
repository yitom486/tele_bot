import { getTelegramInitData, isDevBypassEnabled } from "./telegram";

export interface RuntimeEntry {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  commandFound: boolean;
  authReady: boolean;
}

export interface ContextUsageInfo {
  used: number;
  size?: number;
}

export interface QuotaWindow {
  label: string;
  percentLeft: number;
  resetsAt?: string;
}

export interface QuotaExtraWindow {
  group?: string;
  label: string;
  percentLeft: number;
  resetsAt?: string;
}

export interface QuotaInfo {
  status?: string;
  message?: string;
  updatedAt: number;
  account?: { plan?: string; email?: string };
  primaryWindow?: QuotaWindow;
  secondaryWindow?: QuotaWindow;
  extraWindows?: QuotaExtraWindow[];
  credits?: { unlimited?: boolean; balance?: string | number; currency?: string };
}

export interface SessionSummary {
  id: string;
  chatId: number;
  threadId: number;
  runtimeId: string;
  runtimeName: string;
  workspaceRoot: string;
  acpSessionId: string | null;
  title: string;
  customTitle: string | null;
  agentTitle: string | null;
  displayTitle: string;
  isActiveDefault: boolean;
  approvalMode: "auto_all" | "auto_readonly" | "ask";
  codeMode: "on" | "off";
  showThinking: boolean;
  showTools: boolean;
  connectionStatus: "idle" | "connecting" | "connected" | "awaiting_auth" | "disconnected" | "error";
  isTurnRunning: boolean;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  contextUsage: ContextUsageInfo | null;
  quota: QuotaInfo | null;
  updatedAt: number;
}

export interface ConfigOptionValue {
  value: string;
  name: string;
}

export interface AcpConfigOption {
  configId: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string | boolean;
  options?: ConfigOptionValue[];
}

export interface SessionRuntimeView {
  record: {
    id: string;
    chatId: number;
    threadId: number;
    runtimeId: string;
    workspaceRoot: string;
    acpSessionId: string | null;
    title: string;
    customTitle: string | null;
    agentTitle: string | null;
    titleLocked: boolean;
    approvalMode: "auto_all" | "auto_readonly" | "ask";
    codeMode: "on" | "off";
    showThinking: boolean;
    showTools: boolean;
  };
  runtimeName: string;
  connectionStatus: SessionSummary["connectionStatus"];
  isTurnRunning: boolean;
  capabilities: {
    agentName?: string;
    agentVersion?: string;
    supportsResume: boolean;
    supportsLoad: boolean;
    supportsImages: boolean;
    supportsCodeMode: boolean;
    supportsModelSwitch: boolean;
    supportsThinkingSwitch: boolean;
    supportsModeSwitch: boolean;
    supportsQuota: boolean;
  };
  configOptions: AcpConfigOption[];
  meta: {
    modelOption?: AcpConfigOption;
    thinkingOption?: AcpConfigOption;
    modeOption?: AcpConfigOption;
    otherOptions: AcpConfigOption[];
    modelLabel: string;
    thinkingLabel: string;
    modeLabel: string;
  };
  quota: QuotaInfo | null;
  contextUsage: ContextUsageInfo | null;
  lastError?: string;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  userPrompt: string;
  answerMarkdown: string;
  thoughtText: string;
  toolsJson: string;
  planJson: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  phase: string;
  elapsedSec: number;
  errorMessage: string | null;
  createdAt: number;
}

export interface BootstrapResponse {
  user: { id: number; first_name?: string; username?: string };
  workspaces: {
    defaultWorkspace: string;
    presets: Record<string, string>;
    allowCustomPaths: boolean;
  };
  runtimes: RuntimeEntry[];
  sessions: SessionSummary[];
}

export interface WorkspaceDirEntry {
  name: string;
  relPath: string;
  isDirectory: boolean;
  size: number;
}

export interface WorkspaceFileContent {
  relPath: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  size: number;
  language: string;
}

export interface WorkspaceGitDiff {
  isGitRepo: boolean;
  branch: string;
  statusLines: string[];
  diff: string;
  truncated: boolean;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const initData = getTelegramInitData();
  if (initData) headers.set("x-telegram-init-data", initData);
  if (isDevBypassEnabled()) headers.set("x-dev-bypass", "1");
  if (init?.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const res = await fetch(path, { ...init, headers });
  const json = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

export const api = {
  bootstrap: () => apiFetch<BootstrapResponse>("/api/bootstrap"),
  listSessions: () => apiFetch<{ sessions: SessionSummary[] }>("/api/sessions"),
  createSession: (payload: { runtimeId: string; workspacePath: string }) =>
    apiFetch<{ ok: boolean; session: SessionSummary }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  patchSession: (id: string, payload: { customTitle?: string | null; setActive?: boolean }) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  archiveSession: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getSessionState: (id: string, connect = false) =>
    apiFetch<{ view: SessionRuntimeView }>(
      `/api/sessions/${encodeURIComponent(id)}/state${connect ? "?connect=1" : ""}`,
    ),
  updateConfig: (
    id: string,
    payload: {
      configId?: string;
      value?: string | boolean;
      approvalMode?: "auto_all" | "auto_readonly" | "ask";
      showThinking?: boolean;
      showTools?: boolean;
      codeMode?: "on" | "off";
    },
  ) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(
      `/api/sessions/${encodeURIComponent(id)}/config`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  refreshQuota: (id: string) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(
      `/api/sessions/${encodeURIComponent(id)}/quota/refresh`,
      { method: "POST" },
    ),
  reconnect: (id: string) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(
      `/api/sessions/${encodeURIComponent(id)}/reconnect`,
      { method: "POST" },
    ),
  stopTurn: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" }),
  sendPrompt: (id: string, prompt: string) =>
    apiFetch<{ ok: boolean; accepted: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/prompt`,
      {
        method: "POST",
        body: JSON.stringify({ prompt }),
      },
    ),
  listTurns: (id: string) =>
    apiFetch<{ turns: TurnRecord[] }>(`/api/sessions/${encodeURIComponent(id)}/turns`),
  getTurn: (turnId: string) =>
    apiFetch<{ turn: TurnRecord; session: SessionRuntimeView | null }>(
      `/api/turns/${encodeURIComponent(turnId)}`,
    ),
  listFiles: (id: string, path = "") =>
    apiFetch<{ relPath: string; entries: WorkspaceDirEntry[] }>(
      `/api/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`,
    ),
  readFile: (id: string, path: string) =>
    apiFetch<WorkspaceFileContent>(
      `/api/sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    ),
  gitDiff: (id: string) =>
    apiFetch<WorkspaceGitDiff>(`/api/sessions/${encodeURIComponent(id)}/git-diff`),
};
