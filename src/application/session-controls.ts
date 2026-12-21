import { randomUUID } from "node:crypto";
import type { SessionRecord, SessionRuntimeSnapshot } from "../domain/models";
import { resolveSessionDisplayTitle, sessionToChannelTarget, toLegacyNumericId } from "../domain/rules";
import type { UpdateSessionConfigPatch } from "../ports/inbound";
import type { QuotaInfoDto, ReviewTargetDto, ThreadGoalDto } from "../shared/contracts";
import type { SessionServiceDeps } from "./session-service";
export class SessionControls {
  constructor(private readonly deps: SessionServiceDeps) {}

  async renameSession(sessionId: string, customTitle: string | null): Promise<SessionRuntimeSnapshot | null> {
    const view = this.deps.runtime.setManualTitle(sessionId, customTitle);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return view;
  }

  async updateConfig(
    sessionId: string,
    patch: UpdateSessionConfigPatch,
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    if (patch.configId !== undefined && patch.value !== undefined) {
      const res = await this.deps.runtime.setConfigOption(sessionId, patch.configId, patch.value);
      if (!res.ok) {
        return { ok: false, error: res.error.message };
      }
    }

    if (patch.approvalMode) {
      this.deps.runtime.setApprovalMode(sessionId, patch.approvalMode);
    }

    if (patch.showThinking !== undefined || patch.showTools !== undefined || patch.codeMode !== undefined) {
      this.deps.runtime.setDisplayPreferences(sessionId, {
        showThinking: patch.showThinking,
        showTools: patch.showTools,
        codeMode: patch.codeMode,
      });
    }

    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view };
  }

  async refreshQuota(sessionId: string): Promise<{
    quota: QuotaInfoDto | null;
    view: SessionRuntimeSnapshot | null;
  }> {
    const quota = await this.deps.runtime.refreshQuota(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.quota_updated", sessionId });
    return {
      quota,
      view,
    };
  }

  async reconnectSession(sessionId: string) {
    const res = await this.deps.runtime.reconnectSession(sessionId);
    if (res.ok) this.deps.turns?.resumeAfterAuth?.(sessionId);
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return {
      ok: res.ok,
      view,
    };
  }

  async compactSession(
    sessionId: string,
    options?: { instructions?: string },
  ): Promise<{ ok: true; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }> {
    if (!this.deps.runtime.compactSession) {
      return { ok: false, error: "当前运行时不支持上下文压缩" };
    }
    const res = await this.deps.runtime.compactSession(sessionId, options);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view };
  }

  async rewindSession(
    sessionId: string,
    options?: { numTurns?: number; dryRun?: boolean },
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.rewindSession) {
      return { ok: false, error: "当前运行时不支持回退轮次" };
    }
    const res = await this.deps.runtime.rewindSession(sessionId, options);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const view = this.deps.runtime.getRuntimeView(sessionId);
    const channel = view ? this.deps.channels?.get(view.record.channel) : undefined;
    await channel?.refreshControlPanel?.(sessionId).catch(() => undefined);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view, detail: res.value };
  }

  async forkSession(
    sessionId: string,
    options?: {
      title?: string;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
      notifyChannel?: boolean;
    },
  ): Promise<
    | {
        ok: true;
        record: SessionRecord;
        view: SessionRuntimeSnapshot | null;
        topicCreated: boolean;
        topicError?: string;
        openError?: { code: string; message: string };
      }
    | { ok: false; error: string }
  > {
    const { repo, runtime, channels, eventBus } = this.deps;
    const source = repo.getSessionById(sessionId);
    if (!source || source.archived) {
      return { ok: false, error: "源会话不存在或已归档" };
    }
    if (!runtime.forkSession) {
      return { ok: false, error: "当前运行时不支持会话分叉" };
    }

    const forkRes = await runtime.forkSession(sessionId, {
      cwd: source.workspaceRoot,
      upToMessageId: options?.upToMessageId,
      lastTurnId: options?.lastTurnId,
      beforeTurnId: options?.beforeTurnId,
    });
    if (!forkRes.ok) {
      return { ok: false, error: forkRes.error.message };
    }

    const baseTitle = resolveSessionDisplayTitle(source);
    const customTitle = options?.title?.trim() || null;
    const forkTitle = customTitle || `${baseTitle} (Fork)`;
    const channel = channels?.get(source.channel);
    const shouldNotify = options?.notifyChannel ?? true;

    let targetExternalThreadId = `fork:${randomUUID().slice(0, 8)}`;
    let targetThreadId = 0;
    let topicCreated = false;
    let topicError: string | undefined;

    if (channel?.capabilities.supportsTopics && channel.createThread) {
      const created = await channel.createThread(
        {
          channel: source.channel,
          chatId: source.externalChatId,
          legacyChatId: source.chatId,
        },
        forkTitle,
      );
      if (created.ok) {
        targetExternalThreadId = created.threadId;
        targetThreadId = created.legacyThreadId ?? toLegacyNumericId(created.threadId);
        topicCreated = true;
      } else {
        topicError = created.error;
      }
    }

    const record = repo.createSessionRecord({
      channel: source.channel,
      externalChatId: source.externalChatId,
      externalThreadId: targetExternalThreadId,
      ownerPrincipalId: source.ownerPrincipalId,
      chatId: source.chatId,
      ownerUserId: source.ownerUserId,
      threadId: targetThreadId,
      runtimeId: source.runtimeId,
      workspaceRoot: source.workspaceRoot,
      acpSessionId: forkRes.value.acpSessionId,
      title: forkTitle,
      approvalMode: source.approvalMode,
      codeMode: source.codeMode,
      showThinking: source.showThinking,
      showTools: source.showTools,
    });
    if (customTitle) {
      repo.setSessionCustomTitle(record.id, customTitle);
    }
    repo.upsertUserPrefs({ principalId: source.ownerPrincipalId, activeSessionId: record.id });

    // Open the forked ACP session inside its own strictly isolated AcpClient process
    const openRes = await runtime.openOrRestoreSession(record.id);
    const view = runtime.getRuntimeView(record.id);

    if (shouldNotify && channel) {
      const forkTarget = sessionToChannelTarget(record);
      await channel.sendAndPinControlPanel?.(record.id).catch(() => undefined);
      await channel.syncThreadTitle?.(record.id).catch(() => undefined);
      if (topicCreated) {
        const jumpUrl = channel.buildThreadJumpLink?.(forkTarget);
        await channel
          .sendNotice({
            target: sessionToChannelTarget(source),
            markdown: `🌿 已分叉出独立新会话：**${forkTitle}**（Topic \`#${targetExternalThreadId}\`）`,
            fallbackPlain: `🌿 已分叉出独立新会话：${forkTitle} (Topic #${targetExternalThreadId})`,
            jumpUrl,
          })
          .catch(() => undefined);
      }
    }

    eventBus.emit({ type: "session.updated", sessionId: record.id });
    return {
      ok: true,
      record: repo.getSessionById(record.id) ?? record,
      view,
      topicCreated,
      topicError,
      openError: openRes.ok ? undefined : { code: openRes.error.code, message: openRes.error.message },
    };
  }

  async getThreadGoal(
    sessionId: string,
  ): Promise<
    | { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null }
    | { ok: false; error: string }
  > {
    if (!this.deps.runtime.getThreadGoal) {
      return { ok: false, error: "当前运行时不支持线程目标" };
    }
    const res = await this.deps.runtime.getThreadGoal(sessionId);
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, goal: res.value, view: this.deps.runtime.getRuntimeView(sessionId) };
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<
    | { ok: true; goal: ThreadGoalDto | null; view: SessionRuntimeSnapshot | null }
    | { ok: false; error: string }
  > {
    if (!this.deps.runtime.setThreadGoal) {
      return { ok: false, error: "当前运行时不支持设置线程目标" };
    }
    const res = await this.deps.runtime.setThreadGoal(sessionId, options);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, goal: res.value, view };
  }

  async clearThreadGoal(
    sessionId: string,
  ): Promise<
    { ok: true; cleared: boolean; view: SessionRuntimeSnapshot | null } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.clearThreadGoal) {
      return { ok: false, error: "当前运行时不支持清除线程目标" };
    }
    const res = await this.deps.runtime.clearThreadGoal(sessionId);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, cleared: res.value.cleared, view };
  }

  async startCodeReview(
    sessionId: string,
    target: ReviewTargetDto,
  ): Promise<
    { ok: true; view: SessionRuntimeSnapshot | null; detail?: unknown } | { ok: false; error: string }
  > {
    if (!this.deps.runtime.startCodeReview) {
      return { ok: false, error: "当前运行时不支持原生代码评审" };
    }
    const res = await this.deps.runtime.startCodeReview(sessionId, target);
    if (!res.ok) return { ok: false, error: res.error.message };
    const view = this.deps.runtime.getRuntimeView(sessionId);
    this.deps.eventBus.emit({ type: "session.updated", sessionId });
    return { ok: true, view, detail: res.value };
  }
}
