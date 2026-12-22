import {
  AcpSessionHandle,
  type AcpCompactSessionOptions,
  type AcpForkSessionOptions,
  type AcpRewindSessionOptions,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { SessionRepositoryPort } from "../ports/outbound";
import type { ReviewTargetDto, ThreadGoalDto } from "../shared/contracts";
import { formatAcpErrorWithGuidance, setConfigOptionCompat } from "./compatibility";
import { CodexCompaction } from "./codex-compaction";
import { parseThreadGoalObject } from "./event-normalizer";
import { isCodexNativeRuntime } from "./runtime-catalog";

import type { ManagedSession, SessionLifecycleListener, SessionRuntimeView } from "./managed-session";
import type { SessionEvents } from "./session-events";
import type { SessionManager } from "./session-manager";

export class AcpSessionControls {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: SessionRepositoryPort,
    private readonly listener: SessionLifecycleListener,
    private readonly managed: ReadonlyMap<string, ManagedSession>,
    private readonly events: SessionEvents,
    private readonly openOrRestoreSession: SessionManager["openOrRestoreSession"],
    private readonly getRuntimeView: SessionManager["getRuntimeView"],
  ) {}

  async compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (entry.activeTurnSink || entry.compaction) {
      return { ok: false, error: { code: "INVALID_STATE", message: "会话正在生成或压缩中，请稍后再试。" } };
    }
    if (!openRes.value.capabilities.supportsCompact) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持主动压缩上下文 (compact)" },
      };
    }
    const maybeCompact = (
      entry.handle as AcpSessionHandle & {
        compact?: (opts?: AcpCompactSessionOptions) => Promise<Result<unknown, AppError>>;
      }
    ).compact;
    if (typeof maybeCompact !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 compact" },
      };
    }
    entry.lastActivityAt = Date.now();
    const compactOpts =
      options?.instructions && openRes.value.capabilities.supportsCompactionInstructions
        ? { instructions: options.instructions }
        : undefined;
    // Leave time for connecting and relaying a response within the gateway's 120s deadline.
    const pending = isCodexNativeRuntime(entry.record.runtimeId)
      ? new CodexCompaction(entry.handle.sessionId, Math.min(105_000, this.config.session.requestTimeoutMs))
      : undefined;
    const priorUsage = entry.contextUsage;
    entry.compaction = pending;
    try {
      const res = await maybeCompact.call(entry.handle, compactOpts);
      if (pending && entry.compaction !== pending) {
        return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "原会话连接已关闭。" } };
      }
      if (!res.ok) {
        entry.lastError = formatAcpErrorWithGuidance(res.error);
        return { ok: false, error: { ...res.error, message: entry.lastError } };
      }
      if (pending) {
        const error = await pending.result;
        if (error) {
          if (entry.compaction === pending) entry.lastError = error.message;
          return { ok: false, error };
        }
        if (entry.contextUsage === priorUsage) entry.contextUsage = null;
      }
      entry.lastError = undefined;
      this.repo.appendEventLog({ sessionId, kind: "session_compacted", summary: "Compacted context" });
      return res;
    } finally {
      pending?.close();
      if (entry.compaction === pending) entry.compaction = undefined;
    }
  }

  async rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!openRes.value.capabilities.supportsRewind) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持回退轮次 (rewind)" },
      };
    }
    const maybeRewind = (
      entry.handle as AcpSessionHandle & {
        rewind?: (opts?: AcpRewindSessionOptions) => Promise<Result<unknown, AppError>>;
      }
    ).rewind;
    if (typeof maybeRewind !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 rewind" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await maybeRewind.call(entry.handle, options);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "session_rewound",
      summary: `Rewound session (${JSON.stringify(options ?? { numTurns: 1 })})`,
    });
    return res;
  }

  async forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<{ acpSessionId: string }, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!openRes.value.capabilities.supportsFork) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持会话分叉 (fork)" },
      };
    }
    const maybeFork = (
      entry.handle as AcpSessionHandle & {
        fork?: (opts?: AcpForkSessionOptions) => Promise<Result<AcpSessionHandle, AppError>>;
      }
    ).fork;
    if (typeof maybeFork !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 fork" },
      };
    }
    entry.lastActivityAt = Date.now();
    const forkOpts: AcpForkSessionOptions = {
      cwd: options?.cwd ?? entry.record.workspaceRoot,
      ...(options?.upToMessageId ? { upToMessageId: options.upToMessageId } : {}),
      ...(options?.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
      ...(options?.beforeTurnId ? { beforeTurnId: options.beforeTurnId } : {}),
    };
    const res = await maybeFork.call(entry.handle, forkOpts);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const forkedAcpSessionId = res.value.sessionId;
    // Close forked handle on source client (without deleting persisted session) so the new
    // SessionRecord opens in its own strictly isolated AcpClient process.
    if (entry.client?.closeSession && forkedAcpSessionId !== entry.handle.sessionId) {
      await entry.client.closeSession(forkedAcpSessionId).catch(() => undefined);
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "session_forked",
      summary: `Forked ACP session ${entry.handle.sessionId} -> ${forkedAcpSessionId}`,
    });
    return { ok: true, value: { acpSessionId: forkedAcpSessionId } };
  }

  async getThreadGoal(sessionId: string): Promise<Result<ThreadGoalDto | null, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持线程目标 (thread/goal)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/get", {
      threadId: entry.handle.sessionId,
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { goal?: unknown } | null | undefined;
    const goal = parseThreadGoalObject(payload?.goal);
    entry.threadGoal = goal;
    return { ok: true, value: goal };
  }

  async setThreadGoal(
    sessionId: string,
    options: { objective: string; status?: string; tokenBudget?: number | null },
  ): Promise<Result<ThreadGoalDto | null, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持设置线程目标 (thread/goal/set)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/set", {
      threadId: entry.handle.sessionId,
      origin: "user",
      objective: options.objective,
      ...(options.status ? { status: options.status } : {}),
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { goal?: unknown } | null | undefined;
    const goal = parseThreadGoalObject(payload?.goal) ?? { objective: options.objective };
    entry.threadGoal = goal;
    this.repo.appendEventLog({
      sessionId,
      kind: "thread_goal_set",
      summary: `Set thread goal: ${goal.objective.slice(0, 160)}`,
    });
    return { ok: true, value: goal };
  }

  async clearThreadGoal(sessionId: string): Promise<Result<{ cleared: boolean }, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持清除线程目标 (thread/goal/clear)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const res = await entry.client.requestAgent("thread/goal/clear", {
      threadId: entry.handle.sessionId,
      origin: "user",
    });
    if (!res.ok) {
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    const payload = res.value as { cleared?: boolean } | null | undefined;
    entry.threadGoal = null;
    this.repo.appendEventLog({
      sessionId,
      kind: "thread_goal_cleared",
      summary: "Cleared thread goal",
    });
    return { ok: true, value: { cleared: Boolean(payload?.cleared ?? true) } };
  }

  async startCodeReview(sessionId: string, target: ReviewTargetDto): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (!isCodexNativeRuntime(entry.record.runtimeId) || typeof entry.client.requestAgent !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持原生代码评审 (review/start)" },
      };
    }
    entry.lastActivityAt = Date.now();
    const rpcTarget =
      target.type === "commit" ? { type: "commit", sha: target.sha, title: target.title ?? null } : target;
    const res = await entry.client.requestAgent("review/start", {
      threadId: entry.handle.sessionId,
      target: rpcTarget,
      delivery: "inline",
    });
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
      return {
        ok: false,
        error: { ...res.error, message: formatAcpErrorWithGuidance(res.error) },
      };
    }
    this.repo.appendEventLog({
      sessionId,
      kind: "code_review_started",
      summary: `Started Codex review (${target.type})`,
    });
    return res;
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<SessionRuntimeView, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId)!;
    if (!entry.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }

    const existingOpt = (
      entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions
    ).find((opt) => opt.configId === configId);
    const isModeTarget = existingOpt?.category === "mode" || configId === "mode";
    const preferSetModeForModeOption = Boolean(
      entry.sessionModes?.availableModes?.length && !entry.hasNativeModeConfigOption,
    );

    const res = await setConfigOptionCompat(
      entry.handle,
      entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions,
      configId,
      value,
      {
        runtimeId: entry.record.runtimeId,
        sessionModes: entry.sessionModes,
        preferSetModeForModeOption,
      },
    );
    if (!res.ok) {
      return {
        ok: false,
        error: { code: "ACP_PROTOCOL_ERROR", message: res.error ?? "修改配置失败" },
      };
    }

    if (isModeTarget && entry.sessionModes) {
      entry.sessionModes = {
        ...entry.sessionModes,
        currentModeId: String(value),
      };
    }
    this.events.setEntryConfigOptions(entry, res.updatedOptions);
    this.repo.updateSessionRecord(sessionId, {
      configSnapshotJson: JSON.stringify(entry.configOptions),
    });
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return { ok: true, value: this.getRuntimeView(sessionId)! };
  }

  async setSessionMode(sessionId: string, modeId: string): Promise<Result<SessionRuntimeView, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId)!;
    if (!entry.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }

    const maybeSetMode = (
      entry.handle as AcpSessionHandle & {
        setMode?: (id: string) => Promise<Result<unknown, AppError>>;
      }
    ).setMode;
    if (typeof maybeSetMode !== "function") {
      return { ok: false, error: { code: "ACP_UNSUPPORTED", message: "当前会话不支持切换模式" } };
    }

    const res = await maybeSetMode.call(entry.handle, modeId);
    if (!res.ok) {
      return res;
    }

    if (entry.sessionModes) {
      entry.sessionModes = {
        ...entry.sessionModes,
        currentModeId: modeId,
      };
    }
    const baseOptions = entry.rawConfigOptions.length > 0 ? entry.rawConfigOptions : entry.configOptions;
    const hasModeOpt = baseOptions.some((opt) => opt.category === "mode" || opt.configId === "mode");
    const updatedRaw = hasModeOpt
      ? baseOptions.map((opt) =>
          opt.category === "mode" || opt.configId === "mode" ? { ...opt, currentValue: modeId } : opt,
        )
      : baseOptions;
    if (hasModeOpt || entry.sessionModes) {
      this.events.setEntryConfigOptions(entry, updatedRaw);
      this.repo.updateSessionRecord(sessionId, {
        configSnapshotJson: JSON.stringify(entry.configOptions),
      });
    }
    void this.listener.onConfigOrMetaChanged?.(sessionId);
    return { ok: true, value: this.getRuntimeView(sessionId)! };
  }
}
