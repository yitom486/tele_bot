import { randomUUID } from "node:crypto";
import type { ChannelId, ExternalChatId, ExternalThreadId, PrincipalId } from "../domain/models";
import {
  formatInitialSessionTitle,
  formatPrincipalId,
  normalizePrincipalId,
  sessionToChannelTarget,
  toLegacyNumericId,
} from "../domain/rules";
import type { CreateIsolatedSessionParams, CreateIsolatedSessionResult } from "../ports/inbound";
import type { SessionServiceDeps } from "./session-service";
export class SessionCreation {
  constructor(private readonly deps: SessionServiceDeps) {}

  async createIsolatedSession(params: CreateIsolatedSessionParams): Promise<CreateIsolatedSessionResult> {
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

    const channel = channels?.get(channelId);
    const shouldNotify = params.notifyChannel ?? params.notifyTelegram ?? Boolean(channel);

    const currentTarget = {
      channel: channelId,
      chatId: externalChatId,
      threadId: currentExternalThreadId,
      legacyChatId: params.chatId ?? toLegacyNumericId(externalChatId),
      legacyThreadId: params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId),
    };

    const wsCheck = workspace.validateWorkspacePath(params.workspacePath);
    if (!wsCheck.ok) {
      if (shouldNotify && channel) {
        await channel.sendNotice({
          target: currentTarget,
          markdown: `❌ **工作区无效**：${wsCheck.reason}`,
          fallbackPlain: `❌ 工作区无效：${wsCheck.reason}`,
        });
      }
      return { ok: false, error: wsCheck.reason };
    }

    const runtimeInfo = runtime.resolveRuntime(params.runtimeId);
    if (!runtimeInfo) {
      if (shouldNotify && channel) {
        await channel.sendNotice({
          target: currentTarget,
          markdown: `❌ 未知运行时：\`${params.runtimeId}\``,
          fallbackPlain: `❌ 未知运行时：${params.runtimeId}`,
        });
      }
      return { ok: false, error: `未知运行时：${params.runtimeId}` };
    }

    const initialTitle = formatInitialSessionTitle(runtimeInfo.name, wsCheck.path);

    const hasExplicitThread =
      channelId === "telegram"
        ? toLegacyNumericId(currentExternalThreadId) > 0
        : Boolean(currentExternalThreadId);
    const existingInCurrentThread = hasExplicitThread
      ? repo.getSessionByChannelThread(channelId, externalChatId, currentExternalThreadId)
      : null;
    // When invoked from inside an existing unbound thread/topic (with no active session),
    // bind directly to this thread instead of spawning a new one.
    const shouldBindCurrentUnboundTopic = hasExplicitThread && !existingInCurrentThread;

    let targetExternalThreadId: ExternalThreadId = currentExternalThreadId;
    let targetThreadId = params.currentThreadId ?? toLegacyNumericId(currentExternalThreadId);
    let topicCreated = false;
    let topicError: string | undefined;

    if (shouldBindCurrentUnboundTopic && shouldNotify && channel?.reopenThread) {
      await channel.reopenThread(currentTarget).catch(() => undefined);
    } else if (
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

    if (!topicCreated && !shouldBindCurrentUnboundTopic) {
      if (params.allowMultipleInChat && !channel?.capabilities.supportsTopics) {
        targetExternalThreadId = `s:${randomUUID().slice(0, 8)}`;
        targetThreadId = 0;
      } else {
        const existing = repo.getSessionByChannelThread(channelId, externalChatId, targetExternalThreadId);
        if (existing) {
          await runtime.archiveSession(existing.id);
        }
      }
    }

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
    repo.upsertUserPrefs({ principalId: ownerPrincipalId, activeSessionId: record.id });

    const target = sessionToChannelTarget(record);
    const openRes = await runtime.openOrRestoreSession(record.id);
    if (!openRes.ok && shouldNotify && channel) {
      await channel.sendNotice({
        target,
        markdown: [
          `⚠️ **会话已创建但初始化连接失败**`,
          `- **运行时**: ${runtimeInfo.name} (\`${params.runtimeId}\`)`,
          `- **工作区**: \`${wsCheck.path}\``,
          `- **原因**: \`${openRes.error.code}\` ${openRes.error.message}`,
          openRes.error.code === "UNAUTHORIZED"
            ? "\n请发送 `/auth` 查看登录指引后，使用 `/panel` 点击「🔄 重连」。"
            : "\n你可以修复环境后直接在此话题发送消息或点击「🔄 重连」。",
        ].join("\n"),
        fallbackPlain: `⚠️ 会话已创建但初始化失败 (${openRes.error.code}): ${openRes.error.message}`,
      });
    }

    if (shouldNotify && channel) {
      await channel.sendAndPinControlPanel?.(record.id).catch(() => undefined);
      await channel.syncThreadTitle?.(record.id).catch(() => undefined);

      if (shouldBindCurrentUnboundTopic) {
        await channel.sendNotice({
          target,
          markdown: [
            `✅ 已将当前话题直接绑定到隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetExternalThreadId}\``,
            `- 工作区: \`${wsCheck.path}\``,
            `- 现在可直接在当前话题继续对话。`,
          ].join("\n"),
          fallbackPlain: `✅ 已将当前话题绑定到隔离会话：${initialTitle} (Topic #${targetExternalThreadId})`,
        });
      } else if (topicCreated && targetExternalThreadId !== currentExternalThreadId) {
        const hint = channel.getThreadCreatedHint?.();
        const jumpUrl = channel.buildThreadJumpLink?.(target);
        await channel.sendNotice({
          target: currentTarget,
          markdown: [
            `✅ 已创建并激活隔离会话：**${initialTitle}**`,
            `- Topic ID: \`#${targetExternalThreadId}\``,
            `- 现在无论你在 **该话题内** 还是直接在当前总览界面发消息，都会路由到这个会话。`,
            ...(hint ? [`- 提示：${hint}`] : []),
          ].join("\n"),
          fallbackPlain: `✅ 已创建并激活隔离会话：${initialTitle} (Topic #${targetExternalThreadId})`,
          jumpUrl,
        });
      } else if (topicError) {
        await channel.sendNotice({
          target,
          markdown: `ℹ️ 未能新建私聊话题（\`${topicError}\`），已在当前对话绑定隔离会话。`,
          fallbackPlain: `ℹ️ 未能新建私聊话题 (${topicError})，已在当前对话绑定隔离会话。`,
        });
      }
    }

    eventBus.emit({ type: "session.updated", sessionId: record.id });
    return {
      ok: true,
      record,
      targetThreadId,
      targetExternalThreadId,
      topicCreated,
      topicError,
      openError: openRes.ok ? undefined : { code: openRes.error.code, message: openRes.error.message },
    };
  }
}
