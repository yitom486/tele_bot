import { randomUUID } from "node:crypto";
import type { ChannelId, ExternalChatId, ExternalThreadId, PrincipalId } from "../domain/models";
import {
  formatInitialSessionTitle,
  formatPrincipalId,
  normalizePrincipalId,
  sessionToChannelTarget,
  toLegacyNumericId,
} from "../domain/rules";
import type { ImportLocalSessionParams, ImportLocalSessionResult } from "../ports/inbound";
import type {
  ListLocalSessionsResponseDto,
  LocalRuntimeSessionItemDto,
  LocalSessionScopeDto,
} from "../shared/contracts";
import type { SessionServiceDeps } from "./session-service";
export class SessionImport {
  constructor(private readonly deps: SessionServiceDeps) {}

  async listLocalSessions(
    userId: PrincipalId | number,
    options: {
      scope?: LocalSessionScopeDto;
      workspacePath?: string;
      runtimeId?: string;
      forceRefresh?: boolean;
    } = {},
  ): Promise<ListLocalSessionsResponseDto> {
    const { config, repo, runtime, workspace } = this.deps;
    const principalId = normalizePrincipalId(userId);
    const scope: LocalSessionScopeDto = options.scope === "all" ? "all" : "workspace";

    const existingSessions = repo.listSessions({ ownerPrincipalId: principalId, limit: 200 });
    const importedMap = new Map<string, string>();
    for (const s of existingSessions) {
      if (s.acpSessionId) {
        importedMap.set(`${s.runtimeId}:${s.acpSessionId}`, s.id);
      }
    }

    let resolvedWorkspacePath: string | null = null;
    if (scope === "workspace") {
      const requested = options.workspacePath?.trim();
      const activeId = repo.getUserPrefs(principalId)?.activeSessionId;
      const activeSession = activeId ? existingSessions.find((s) => s.id === activeId) : undefined;
      const candidate = requested || activeSession?.workspaceRoot || config.workspaces.defaultWorkspace;
      const check = workspace.validateWorkspacePath(candidate);
      if (check.ok) {
        resolvedWorkspacePath = check.path;
      } else if (workspace.directoryExists(config.workspaces.defaultWorkspace)) {
        resolvedWorkspacePath = config.workspaces.defaultWorkspace;
      }
    }

    const candidateCwds: string[] = [];
    if (scope === "all") {
      const seen = new Set<string>();
      const pushDir = (dir?: string | null) => {
        if (!dir || seen.has(dir)) return;
        if (!workspace.directoryExists(dir)) return;
        seen.add(dir);
        candidateCwds.push(dir);
      };
      for (const s of existingSessions) pushDir(s.workspaceRoot);
      for (const p of repo.getUserPrefs(principalId)?.pinnedWorkspaces ?? []) pushDir(p);
      for (const dir of Object.values(config.workspaces.presets)) pushDir(dir);
      pushDir(config.workspaces.defaultWorkspace);
    }

    if (!runtime.listLocalSessions) {
      return {
        scope,
        workspacePath: resolvedWorkspacePath,
        items: [],
        runtimes: [],
      };
    }

    const raw = await runtime.listLocalSessions({
      runtimeId: options.runtimeId?.trim() || undefined,
      cwd: scope === "workspace" ? (resolvedWorkspacePath ?? undefined) : undefined,
      cwds: scope === "all" ? candidateCwds : undefined,
      limitPerRuntime: 30,
      forceRefresh: Boolean(options.forceRefresh),
    });

    const now = Date.now();
    const RECENTLY_ACTIVE_WINDOW_MS = 2 * 60_000;
    const enforceRoots = config.workspaces.allowedRoots.length > 0;

    const items: LocalRuntimeSessionItemDto[] = [];
    for (const item of raw.items) {
      if (enforceRoots && item.cwd) {
        const wsCheck = workspace.validateWorkspacePath(item.cwd);
        if (!wsCheck.ok) continue;
      }
      const parsedMs = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
      const updatedAtMs = Number.isFinite(parsedMs) ? parsedMs : null;
      const recentlyActive =
        updatedAtMs !== null &&
        now - updatedAtMs <= RECENTLY_ACTIVE_WINDOW_MS &&
        now - updatedAtMs >= -60_000;
      const fallbackTitle =
        item.title?.trim() ||
        formatInitialSessionTitle(item.runtimeName, item.cwd || config.workspaces.defaultWorkspace);

      items.push({
        runtimeId: item.runtimeId,
        runtimeName: item.runtimeName,
        acpSessionId: item.acpSessionId,
        cwd: item.cwd,
        title: fallbackTitle,
        updatedAt: item.updatedAt ?? null,
        updatedAtMs,
        recentlyActive,
        importedSessionId: importedMap.get(`${item.runtimeId}:${item.acpSessionId}`) ?? null,
      });
    }

    items.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));

    return {
      scope,
      workspacePath: resolvedWorkspacePath,
      items,
      runtimes: raw.runtimes,
    };
  }

  async importLocalSession(params: ImportLocalSessionParams): Promise<ImportLocalSessionResult> {
    const { config, repo, runtime, workspace, channels, eventBus } = this.deps;

    const channelId: ChannelId = params.channel ?? "telegram";
    const externalChatId: ExternalChatId = params.externalChatId ?? String(params.chatId ?? 0);
    const currentExternalThreadId: ExternalThreadId =
      params.currentExternalThreadId !== undefined
        ? params.currentExternalThreadId
        : channelId === "telegram"
          ? String(params.currentThreadId ?? 0)
          : "";
    const ownerPrincipalId: PrincipalId = params.ownerPrincipalId
      ? normalizePrincipalId(params.ownerPrincipalId, channelId)
      : params.userId !== undefined
        ? formatPrincipalId(channelId, params.userId)
        : formatPrincipalId(channelId, externalChatId);

    const acpSessionId = params.acpSessionId.trim();
    if (!acpSessionId) {
      return { ok: false, error: "缺少本地会话 ID (acpSessionId)" };
    }

    // Idempotent check: reuse already-imported active session for this user
    const existingList = repo.listSessions({ ownerPrincipalId, limit: 200 });
    const existing = existingList.find(
      (s) => s.runtimeId === params.runtimeId && s.acpSessionId === acpSessionId,
    );
    if (existing) {
      repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: existing.id });
      eventBus.emit({ type: "session.updated", sessionId: existing.id });
      return {
        ok: true,
        record: existing,
        targetThreadId: existing.threadId,
        targetExternalThreadId: existing.externalThreadId,
        topicCreated: false,
        alreadyImported: true,
      };
    }

    const wsCheck = workspace.validateWorkspacePath(params.workspacePath);
    if (!wsCheck.ok) {
      return { ok: false, error: wsCheck.reason };
    }

    const runtimeInfo = runtime.resolveRuntime(params.runtimeId);
    if (!runtimeInfo) {
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const cleanTitle = params.title?.trim() || null;
    const initialTitle = cleanTitle || formatInitialSessionTitle(runtimeInfo.name, wsCheck.path);

    const channel = channels?.get(channelId);
    const shouldNotify = params.notifyChannel ?? Boolean(channel);
    const currentTarget = {
      channel: channelId,
      chatId: externalChatId,
      threadId: currentExternalThreadId,
      legacyChatId: params.chatId ?? toLegacyNumericId(externalChatId),
      legacyThreadId: params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId),
    };

    let targetExternalThreadId: ExternalThreadId = currentExternalThreadId;
    let targetThreadId = params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId);
    let topicCreated = false;
    let topicError: string | undefined;

    if (
      shouldNotify &&
      channel?.capabilities.supportsTopics &&
      channel.createThread &&
      params.isPrivateChat
    ) {
      const topicRes = await channel.createThread(currentTarget, initialTitle);
      if (topicRes.ok) {
        targetExternalThreadId = topicRes.threadId;
        targetThreadId = topicRes.legacyThreadId ?? toLegacyNumericId(topicRes.threadId);
        topicCreated = true;
      } else {
        topicError = topicRes.error;
      }
    }

    if (!topicCreated) {
      if (params.allowMultipleInChat && !channel?.capabilities.supportsTopics) {
        targetExternalThreadId = `s:${randomUUID().slice(0, 8)}`;
        targetThreadId = 0;
      } else {
        const existingInThread = repo.getSessionByChannelThread(
          channelId,
          externalChatId,
          targetExternalThreadId,
        );
        if (existingInThread) {
          targetExternalThreadId = `imp:${randomUUID().slice(0, 8)}`;
          targetThreadId = 0;
        }
      }
    }

    // Lightweight non-locking bind: persist acpSessionId in SQLite WITHOUT calling openOrRestoreSession,
    // so an active desktop/CLI session is never interrupted or lock-contested until the user sends a prompt.
    const record = repo.createSessionRecord({
      channel: channelId,
      externalChatId,
      externalThreadId: targetExternalThreadId,
      ownerPrincipalId,
      chatId: params.chatId ?? toLegacyNumericId(externalChatId),
      ownerUserId: params.userId ?? toLegacyNumericId(ownerPrincipalId),
      threadId: targetThreadId,
      runtimeId: params.runtimeId,
      workspaceRoot: wsCheck.path,
      title: initialTitle,
      approvalMode: config.session.defaultApprovalMode,
      codeMode: config.runtimes.overrides[params.runtimeId]?.codeMode ?? config.session.defaultCodeMode,
      showThinking: config.session.showThinkingDefault,
      showTools: config.session.showToolsDefault,
    });
    const bound =
      repo.updateSessionRecord(record.id, {
        acpSessionId,
        ...(cleanTitle ? { agentTitle: cleanTitle } : {}),
      }) ?? record;
    repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: bound.id });

    const target = sessionToChannelTarget(bound);
    if (shouldNotify && channel) {
      await channel.sendNotice({
        target,
        markdown: [
          `📥 **已轻导入本地会话**：**${initialTitle}**`,
          `- **运行时**: ${runtimeInfo.name} (\`${params.runtimeId}\`)`,
          `- **工作区**: \`${wsCheck.path}\``,
          `- **绑定策略**: 按需延迟恢复（未抢占桌面端写锁），直接发送消息即可自动 \`resumeSession\` 接续上下文。`,
        ].join("\n"),
        fallbackPlain: `📥 已轻导入本地会话：${initialTitle}（直接发消息即可接续上下文）`,
      });
    }

    eventBus.emit({ type: "session.updated", sessionId: bound.id });
    return {
      ok: true,
      record: bound,
      targetThreadId,
      targetExternalThreadId,
      topicCreated,
      topicError,
      alreadyImported: false,
    };
  }
}
