import type { SessionImagesDto } from "@shared/reader-citations";
import type { OperationsReport } from "@shared/operations";
import type { SessionMetricsDto } from "@shared/session-metrics";
import type { ProjectConfigDto, ProjectConfigChange } from "@shared/project-config";
import type {
  AcpConfigOptionDto,
  BootstrapResponseDto,
  ConfigOptionValueDto,
  ContextUsageDto,
  ListLocalSessionsResponseDto,
  LocalRuntimeSessionItemDto,
  LocalSessionScopeDto,
  MermaidExportFormat,
  MermaidExportResponseDto,
  PendingPermissionDto,
  PermissionResponsePayloadDto,
  PromptBusyModeDto,
  QueuedPromptDto,
  QuotaExtraWindowDto,
  QuotaInfoDto,
  QuotaWindowDto,
  ReviewTargetDto,
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeEntryDto,
  SessionRuntimeViewDto,
  SessionSummaryDto,
  ThreadGoalDto,
  TurnAttachmentDto,
  TurnOutputImageDto,
  TurnRecordDto,
  WorkspaceBrowseEntryDto,
  WorkspaceBrowseResponseDto,
  WorkspaceDirEntryDto,
  WorkspaceFileContentDto,
  WorkspaceFileExportResponseDto,
  WorkspaceGitDiffDto,
  WorkspaceQuickEntryDto,
} from "@shared/contracts";
import { telegramLoginMessage } from "./telegram-session";
import { consumeEarlyBootstrap } from "./early-bootstrap";
import { SIMPLE_UPLOAD_LIMIT } from "@shared/large-upload";
import { uploadLargeFile, type UploadProgress } from "./large-upload";
import { connection } from "./connection";
import { appendAuthQueryParams, getAuthHeaders } from "./platform";

export type LocalRuntimeSessionItem = LocalRuntimeSessionItemDto;
export type ListLocalSessionsResponse = ListLocalSessionsResponseDto;
export type LocalSessionScope = LocalSessionScopeDto;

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
export type TurnAttachment = TurnAttachmentDto;
export type TurnOutputImage = TurnOutputImageDto;
export type PendingPermission = PendingPermissionDto;
export type QueuedPrompt = QueuedPromptDto;
export type PromptBusyMode = PromptBusyModeDto;
export type BootstrapResponse = BootstrapResponseDto;
export type WorkspaceDirEntry = WorkspaceDirEntryDto;
export type WorkspaceFileContent = WorkspaceFileContentDto;
export type WorkspaceGitDiff = WorkspaceGitDiffDto;
export type WorkspaceQuickEntry = WorkspaceQuickEntryDto;
export type WorkspaceBrowseEntry = WorkspaceBrowseEntryDto;
export type WorkspaceBrowseResponse = WorkspaceBrowseResponseDto;

export function buildAttachmentUrl(
  sessionId: string,
  attachmentId: string,
  options?: { download?: boolean },
): string {
  const params = new URLSearchParams();
  appendAuthQueryParams(params);
  if (options?.download) params.set("download", "1");
  const qs = params.toString();
  return `${connection.origin()}/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}${qs ? `?${qs}` : ""}`;
}

function apiErrorMessage(status: number, error?: string) {
  if (status === 401) return telegramLoginMessage(error);
  return error || `HTTP ${status}`;
}

export class ApiResponseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(getAuthHeaders())) {
    headers.set(k, v);
  }
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
  if (init?.body && !isFormData && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const res = await connection.fetchApi(path, { ...init, headers });
  const json = (await res.json().catch(() => {
    if (res.ok) throw new Error("响应不完整，请检查操作结果后再重试");
    return {};
  })) as { error?: string } & T;
  if (!res.ok) {
    throw new ApiResponseError(res.status, apiErrorMessage(res.status, json.error));
  }
  return json;
}

export const api = {
  operations: () => apiFetch<OperationsReport>("/api/operations", { cache: "no-store" }),
  bootstrap: async (sessionId?: string): Promise<BootstrapResponse> => {
    const path = sessionId
      ? `/api/bootstrap?sessionId=${encodeURIComponent(sessionId)}`
      : "/api/bootstrap";
    const headers = getAuthHeaders();
    const early = consumeEarlyBootstrap<BootstrapResponse>(
      path,
      headers["x-telegram-init-data"] ?? "",
      headers["x-dev-bypass"] === "1",
    );
    if (early) {
      const prefetched = await early;
      if (prefetched && Array.isArray(prefetched.sessions)) {
        return prefetched;
      }
    }
    return apiFetch<BootstrapResponse>(path);
  },
  listSessions: () => apiFetch<{ sessions: SessionSummary[] }>("/api/sessions"),
  createSession: (payload: { runtimeId: string; workspacePath: string }) =>
    apiFetch<{ ok: boolean; session: SessionSummary }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listLocalSessions: (params: {
    scope: LocalSessionScope;
    workspacePath?: string;
    runtimeId?: string;
    refresh?: boolean;
  }) => {
    const qs = new URLSearchParams({ scope: params.scope });
    if (params.workspacePath) qs.set("workspacePath", params.workspacePath);
    if (params.runtimeId) qs.set("runtimeId", params.runtimeId);
    if (params.refresh) qs.set("refresh", "1");
    return apiFetch<ListLocalSessionsResponse>(`/api/sessions/local?${qs.toString()}`);
  },
  importLocalSession: (payload: {
    runtimeId: string;
    acpSessionId: string;
    workspacePath: string;
    title?: string | null;
  }) =>
    apiFetch<{ ok: boolean; session: SessionSummary; alreadyImported: boolean }>(
      "/api/sessions/import",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  patchSession: (id: string, payload: { customTitle?: string | null; setActive?: boolean }) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
      keepalive: payload.setActive === true,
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
  sessionMetrics: (id: string) =>
    apiFetch<SessionMetricsDto>(`/api/sessions/${encodeURIComponent(id)}/metrics`, { cache: "no-store" }),
  projectConfig: (id: string, change?: ProjectConfigChange) =>
    apiFetch<ProjectConfigDto>(
      `/api/sessions/${encodeURIComponent(id)}/project-config`,
      change ? { method: "POST", body: JSON.stringify(change) } : { cache: "no-store" },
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
  compactSession: (id: string, payload?: { instructions?: string }) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView }>(
      `/api/sessions/${encodeURIComponent(id)}/compact`,
      {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      },
    ),
  rewindSession: (id: string, payload?: { numTurns?: number; dryRun?: boolean }) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView; detail?: unknown }>(
      `/api/sessions/${encodeURIComponent(id)}/rewind`,
      {
        method: "POST",
        body: JSON.stringify(payload ?? { numTurns: 1 }),
      },
    ),
  forkSession: (
    id: string,
    payload?: {
      title?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
    },
  ) =>
    apiFetch<{
      ok: boolean;
      session: { id: string; title: string };
      view: SessionRuntimeView | null;
      topicCreated?: boolean;
    }>(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    }),
  getThreadGoal: (id: string) =>
    apiFetch<{ ok: boolean; goal: ThreadGoalDto | null; view: SessionRuntimeView | null }>(
      `/api/sessions/${encodeURIComponent(id)}/goal`,
    ),
  setThreadGoal: (
    id: string,
    payload: { objective?: string; clear?: boolean; status?: string; tokenBudget?: number | null },
  ) =>
    apiFetch<{ ok: boolean; goal: ThreadGoalDto | null; cleared?: boolean; view: SessionRuntimeView | null }>(
      `/api/sessions/${encodeURIComponent(id)}/goal`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  startCodeReview: (id: string, target?: ReviewTargetDto) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView | null; detail?: unknown }>(
      `/api/sessions/${encodeURIComponent(id)}/review`,
      {
        method: "POST",
        body: JSON.stringify(target ? { target } : {}),
      },
    ),
  stopTurn: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" }),
  transcribeAudio: (id: string, attachmentId: string) =>
    apiFetch<{ ok: true; text: string }>(
      `/api/sessions/${encodeURIComponent(id)}/transcribe`,
      {
        method: "POST",
        body: JSON.stringify({ attachmentId }),
      },
    ),
  sendPrompt: (
    id: string,
    payload:
      | string
      | {
          prompt?: string;
          attachmentIds?: string[];
          audioFallbackText?: string;
          requestId?: string;
          whenBusy?: PromptBusyModeDto;
        },
  ) => {
    const body = typeof payload === "string" ? { prompt: payload } : payload;
    return apiFetch<{
      ok: boolean;
      accepted: boolean;
      status?: "started" | "queued" | "steered";
      queued?: boolean;
      steeredInPlace?: boolean;
      item?: QueuedPromptDto;
      position?: number;
      deduplicated?: boolean;
      interruptedCurrent?: boolean;
    }>(`/api/sessions/${encodeURIComponent(id)}/prompt`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },
  listQueue: (id: string) =>
    apiFetch<{ items: QueuedPromptDto[] }>(`/api/sessions/${encodeURIComponent(id)}/queue`),
  clearQueue: (id: string) =>
    apiFetch<{ ok: boolean; cleared: number; items: QueuedPromptDto[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue`,
      { method: "DELETE" },
    ),
  cancelQueuedPrompt: (id: string, queueId: string) =>
    apiFetch<{ ok: boolean; deleted: boolean; items: QueuedPromptDto[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}`,
      { method: "DELETE" },
    ),
  steerQueuedPrompt: (id: string, queueId: string) =>
    apiFetch<{ ok: boolean; item?: QueuedPromptDto; items: QueuedPromptDto[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}/steer`,
      { method: "POST" },
    ),
  uploadAttachment: (
    id: string,
    file: File,
    onProgress?: UploadProgress,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; attachment: TurnAttachment }> => {
    if (file.size > SIMPLE_UPLOAD_LIMIT) return uploadLargeFile(apiFetch, id, file, onProgress, signal);
    const url = `/api/sessions/${encodeURIComponent(id)}/attachments`;
    const form = new FormData();
    form.append("file", file, file.name);

    if (typeof XMLHttpRequest === "undefined") {
      return apiFetch<{ ok: boolean; attachment: TurnAttachment }>(url, {
        method: "POST",
        body: form,
      });
    }

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const origin = connection.uploadOrigin();
      xhr.open("POST", origin + url);
      xhr.timeout = 90_000;
      for (const [k, v] of Object.entries(getAuthHeaders())) {
        xhr.setRequestHeader(k, v);
      }

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };

      xhr.onload = () => {
        let parsed: { ok?: boolean; attachment?: TurnAttachment; error?: string } = {};
        try {
          parsed = JSON.parse(xhr.responseText || "{}") as typeof parsed;
        } catch {
          // ignore
        }
        if (xhr.status >= 200 && xhr.status < 300 && parsed.attachment) {
          onProgress?.(100);
          resolve({ ok: true, attachment: parsed.attachment });
        } else {
          if ([502, 503, 504].includes(xhr.status)) connection.coolUpload(origin);
          reject(new Error(apiErrorMessage(xhr.status, parsed.error || `上传失败 (HTTP ${xhr.status})`)));
        }
      };

      xhr.onerror = xhr.ontimeout = () => {
        connection.coolUpload(origin);
        reject(new Error("上传中断，请检查附件状态后再重试"));
      };
      const abort = () => xhr.abort();
      xhr.onabort = () => reject(new Error("上传已取消"));
      xhr.onloadend = () => signal?.removeEventListener("abort", abort);
      signal?.throwIfAborted();
      signal?.addEventListener("abort", abort, { once: true });
      xhr.send(form);
    });
  },
  listPermissions: (id: string) =>
    apiFetch<{ permissions: PendingPermission[] }>(
      `/api/sessions/${encodeURIComponent(id)}/permissions`,
    ),
  respondPermission: (
    id: string,
    token: string,
    payload: PermissionResponsePayloadDto,
  ) =>
    apiFetch<{ ok: boolean; statusText: string }>(
      `/api/sessions/${encodeURIComponent(id)}/permissions/${encodeURIComponent(token)}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  getAuthFlow: (id: string) =>
    apiFetch<{ flow: RuntimeAuthFlowDto | null }>(
      `/api/sessions/${encodeURIComponent(id)}/auth/flow`,
    ),
  getAuthStatus: (id: string) =>
    apiFetch<{ status: RuntimeAuthStatusDto | null }>(
      `/api/sessions/${encodeURIComponent(id)}/auth/status`,
    ),
  startRemoteAuth: (id: string, payload?: { methodId?: string; logoutFirst?: boolean }) =>
    apiFetch<{ ok: boolean; flow: RuntimeAuthFlowDto }>(
      `/api/sessions/${encodeURIComponent(id)}/auth/start`,
      {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      },
    ),
  submitRemoteAuthCode: (id: string, code: string) =>
    apiFetch<{ ok: boolean; flow: RuntimeAuthFlowDto }>(
      `/api/sessions/${encodeURIComponent(id)}/auth/code`,
      {
        method: "POST",
        body: JSON.stringify({ code }),
      },
    ),
  cancelRemoteAuth: (id: string) =>
    apiFetch<{ ok: boolean; cancelled: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/auth/cancel`,
      { method: "POST" },
    ),
  logoutSession: (id: string) =>
    apiFetch<{ ok: boolean; view: SessionRuntimeView | null }>(
      `/api/sessions/${encodeURIComponent(id)}/logout`,
      { method: "POST" },
    ),
  listTurns: (id: string, options?: { limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.offset !== undefined) params.set("offset", String(options.offset));
    const qs = params.toString();
    return apiFetch<{ turns: TurnRecord[] }>(
      `/api/sessions/${encodeURIComponent(id)}/turns${qs ? `?${qs}` : ""}`,
    );
  },
  getTurn: (turnId: string) =>
    apiFetch<{ turn: TurnRecord; session: SessionRuntimeView | null }>(
      `/api/turns/${encodeURIComponent(turnId)}`,
    ),
  listSessionImages: (id: string, signal: AbortSignal) =>
    apiFetch<SessionImagesDto>('/api/sessions/' + encodeURIComponent(id) + '/images', { signal }),
  listFiles: (id: string, path = "") =>
    apiFetch<{ relPath: string; entries: WorkspaceDirEntry[] }>(
      `/api/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`,
    ),
  readFile: (id: string, path: string) =>
    apiFetch<WorkspaceFileContent>(
      `/api/sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    ),
  // Stay on the page origin so native Range requests receive the scoped cookie.
  openPreview: async (sessionId: string, path: string, signal: AbortSignal) => {
    const response = await fetch("/api/sessions/" + encodeURIComponent(sessionId) + "/file/preview", {
      method: "POST", headers: { ...getAuthHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ path }), signal, credentials: "same-origin", redirect: "error",
      cache: "no-store", referrerPolicy: "no-referrer",
    });
    if (response.status === 401) throw new Error(telegramLoginMessage(undefined));
    if (response.status === 403) throw new Error("没有权限预览该文件。");
    if (!response.ok) throw new Error("无法预览，请检查文件是否存在、格式是否正确。");
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("id" in result) ||
        typeof result.id !== "string" || !/^[0-9a-f-]{36}$/.test(result.id)) throw new Error("预览地址无效。");
    if (!("size" in result) || typeof result.size !== "number" || !Number.isSafeInteger(result.size) || result.size < 1) {
      throw new Error("预览文件大小无效。");
    }
    return { url: "/api/preview/" + result.id, size: result.size };
  },
  closePreview: (url: string) => fetch(url, {
    method: "DELETE", credentials: "same-origin", redirect: "error", keepalive: true, referrerPolicy: "no-referrer",
  }).catch(() => undefined),
  readFileRawText: async (id: string, path: string, signal: AbortSignal): Promise<string> => {
    const res = await connection.fetchApi(
      `/api/sessions/${encodeURIComponent(id)}/file/raw?path=${encodeURIComponent(path)}`,
      { headers: getAuthHeaders(), signal },
    );
    if (!res.ok) {
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(apiErrorMessage(res.status, json.error));
    }
    return res.text();
  },
  readFileRawBlob: (id: string, path: string, signal: AbortSignal, thumbnail = false) =>
    connection.readMedia(
      `/api/sessions/${encodeURIComponent(id)}/file/raw?path=${encodeURIComponent(path)}${thumbnail ? "&thumbnail=1" : ""}`,
      signal,
    ),
  gitDiff: (id: string) =>
    apiFetch<WorkspaceGitDiff>(`/api/sessions/${encodeURIComponent(id)}/git-diff`),
  browseWorkspaces: (path?: string, showHidden = false) => {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (showHidden) params.set("hidden", "1");
    const qs = params.toString();
    return apiFetch<WorkspaceBrowseResponse>(`/api/workspaces/browse${qs ? `?${qs}` : ""}`);
  },
  togglePinnedWorkspace: (payload: { path: string; pinned: boolean }) =>
    apiFetch<{
      ok: boolean;
      pinnedWorkspaces: string[];
      recentWorkspaces: WorkspaceQuickEntry[];
    }>("/api/workspaces/pins", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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
  exportWorkspaceFile: (payload: {
    sessionId: string;
    path: string;
    deliverToChat?: boolean;
    caption?: string;
  }, signal?: AbortSignal) =>
    apiFetch<WorkspaceFileExportResponseDto>("/api/export/workspace-file", {
      signal,
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
