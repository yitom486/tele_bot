import type {
  AcpConfigOptionDto,
  BootstrapResponseDto,
  ConfigOptionValueDto,
  ContextUsageDto,
  MermaidExportFormat,
  MermaidExportResponseDto,
  QuotaExtraWindowDto,
  QuotaInfoDto,
  QuotaWindowDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
  TurnRecordDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceGitDiffDto,
} from "@shared/contracts";
import { getTelegramInitData, isDevBypassEnabled } from "./telegram";

export type RuntimeEntry = RuntimeEntryDto;
export type ContextUsageInfo = ContextUsageDto;
export type QuotaWindow = QuotaWindowDto;
export type QuotaExtraWindow = QuotaExtraWindowDto;
export type QuotaInfo = QuotaInfoDto;
export type SessionSummary = SessionSummaryDto;
export type ConfigOptionValue = ConfigOptionValueDto;
export type AcpConfigOption = AcpConfigOptionDto;
export type SessionRuntimeView = SessionRuntimeViewDto;
export type TurnRecord = TurnRecordDto;
export type BootstrapResponse = BootstrapResponseDto;
export type WorkspaceDirEntry = WorkspaceDirEntryDto;
export type WorkspaceFileContent = WorkspaceFileContentDto;
export type WorkspaceGitDiff = WorkspaceGitDiffDto;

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
  bootstrap: (sessionId?: string) =>
    apiFetch<BootstrapResponse>(
      sessionId ? `/api/bootstrap?sessionId=${encodeURIComponent(sessionId)}` : "/api/bootstrap",
    ),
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
  exportMermaid: (payload: {
    format: MermaidExportFormat;
    source: string;
    svg?: string;
    theme?: "dark" | "light";
    backgroundColor?: string;
    fileName?: string;
    sessionId?: string;
    deliverToChat?: boolean;
  }) =>
    apiFetch<MermaidExportResponseDto>("/api/export/mermaid", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
