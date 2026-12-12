import { formatCommandPrompt } from "@yitom/acp-client";
import { formatAcpErrorWithGuidance } from "../../shared/acp-format";
import { buildQuickWorkspaceEntries } from "../../domain/rules";
import { directoryExistsSync } from "../../webapp/workspace-fs";
import { editRichMessageSafe, sendRichMessageSafe } from "../bot-api-10";
import {
  buildConfigMenuPanel,
  buildOptionValuesKeyboard,
  buildQueuePanel,
  buildRuntimePickerKeyboard,
  buildSessionsListKeyboard,
  buildUnifiedModelAndConfigPanel,
  buildWorkspacePickerKeyboard,
  formatWorkspaceListMarkdown,
} from "../commands/pickers";
import { buildQuotaRichMessage, formatApprovalModeBadge } from "../rich-renderer";
import { buildApprovalModeKeyboard } from "../status-card";
import { nextApprovalMode } from "../widget-panel";
import type { TelegramHandlerContext } from "./context";

export function registerCallbackHandlers(hctx: TelegramHandlerContext): void {
  const {
    deps: { bot, config, repo, sessionManager, sessionService, turnService, permissionUi },
    tokens,
    pendingCustomWorkspace,
    getThreadId,
    getBotUsername,
    setActiveSessionForUser,
    sendModelPicker,
    sendConfigCenter,
    promptForRename,
  } = hctx;

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const msgId = ctx.callbackQuery.message?.message_id;

    if (data.startsWith("perm:")) {
      const res = permissionUi.handleCallback(data);
      await ctx.answerCallbackQuery({ text: res.answerText ?? "已处理" }).catch(() => undefined);
      return;
    }

    if (data === "new:all_runtimes") {
      await ctx.answerCallbackQuery().catch(() => undefined);
      await ctx
        .editMessageReplyMarkup({
          reply_markup: buildRuntimePickerKeyboard(sessionManager.listRuntimeCatalog(), tokens, true),
        })
        .catch(() => undefined);
      return;
    }

    if (data.startsWith("tok:")) {
      const tok = data.slice(4);
      const payload = tokens.get(tok);
      if (!payload) {
        await ctx
          .answerCallbackQuery({ text: "按钮已过期，请重新发送命令", show_alert: true })
          .catch(() => undefined);
        return;
      }

      const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
      const threadId = getThreadId(ctx);
      if (!chatId) return;

      switch (payload.kind) {
        case "new_rt": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          const rt = sessionManager.resolveRuntime(payload.runtimeId);
          const uid = ctx.from?.id;
          const quickWorkspaces = uid
            ? buildQuickWorkspaceEntries(
                (repo.getUserPrefs(uid)?.pinnedWorkspaces ?? []).filter(directoryExistsSync),
                repo.listRecentWorkspaces(uid, 8).filter((r) => directoryExistsSync(r.workspaceRoot)),
              )
            : undefined;
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: formatWorkspaceListMarkdown(
                config,
                rt?.name ?? payload.runtimeId,
                quickWorkspaces,
              ),
            },
            fallbackPlain: `已选运行时 ${rt?.name ?? payload.runtimeId}，请选择工作区目录`,
            preferRich: config.telegram.preferRichMessages,
            replyMarkup: buildWorkspacePickerKeyboard(
              config,
              payload.runtimeId,
              tokens,
              quickWorkspaces,
            ),
          });
          break;
        }
        case "new_ws": {
          await ctx.answerCallbackQuery({ text: "正在创建会话..." }).catch(() => undefined);
          await sessionService.createIsolatedSession({
            chatId,
            userId: ctx.from?.id,
            currentThreadId: threadId,
            isPrivateChat: ctx.chat?.type === "private",
            runtimeId: payload.runtimeId,
            workspacePath: payload.workspacePath,
          });
          break;
        }
        case "new_custom_ws": {
          pendingCustomWorkspace.set(`${chatId}:${threadId}`, {
            runtimeId: payload.runtimeId,
            expiresAt: Date.now() + 5 * 60_000,
          });
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: `✍️ 请直接发送一个本机目录绝对路径（例如 \`/path/to/your/project\`），5 分钟内有效。`,
            },
            fallbackPlain: "请直接发送一个本机目录绝对路径。",
            preferRich: config.telegram.preferRichMessages,
          });
          break;
        }
        case "cfg_open": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          const view = sessionManager.getRuntimeView(payload.sessionId);
          const opt = view?.configOptions.find((o) => o.configId === payload.configId);
          if (!view || !opt) return;
          if (msgId) {
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: {
                markdown: `### 🎛️ ${opt.name}\n当前值：**${opt.currentValue ?? "—"}**`,
              },
              fallbackPlain: `${opt.name}: ${opt.currentValue ?? "—"}`,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: buildOptionValuesKeyboard(payload.sessionId, opt, tokens),
            });
          }
          break;
        }
        case "cfg_set": {
          const res = await sessionService.updateConfig(payload.sessionId, {
            configId: payload.configId,
            value: payload.value,
          });
          if (!res.ok) {
            await ctx
              .answerCallbackQuery({ text: `❌ ${res.error}`, show_alert: true })
              .catch(() => undefined);
            return;
          }
          setActiveSessionForUser(ctx.from?.id, payload.sessionId);
          await ctx.answerCallbackQuery({ text: "✅ 配置已更新" }).catch(() => undefined);

          if (msgId && res.view) {
            const panel =
              payload.panelKind === "unified"
                ? buildUnifiedModelAndConfigPanel(res.view, tokens)
                : buildConfigMenuPanel(res.view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "auth_do": {
          await ctx.answerCallbackQuery({ text: "正在触发认证..." }).catch(() => undefined);
          const authRes = await sessionManager.authenticate(payload.sessionId, payload.methodId);
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: authRes.ok
                ? "✅ 认证完成！请发送 `/panel` 或点击重连。"
                : `❌ 认证失败：${formatAcpErrorWithGuidance(authRes.error as any)}`,
            },
            fallbackPlain: authRes.ok
              ? "✅ 认证完成！"
              : `❌ 认证失败：${formatAcpErrorWithGuidance(authRes.error as any)}`,
            preferRich: config.telegram.preferRichMessages,
          });
          break;
        }
        case "auth_logout": {
          await ctx.answerCallbackQuery({ text: "正在退出登录..." }).catch(() => undefined);
          let ok = false;
          let errMsg = "";
          if (sessionService.logoutSession) {
            const res = await sessionService.logoutSession(payload.sessionId);
            ok = res.ok;
            if (!res.ok) errMsg = res.error;
          } else if (sessionManager.logout) {
            const logoutRes = await sessionManager.logout(payload.sessionId);
            ok = logoutRes.ok;
            if (!logoutRes.ok) errMsg = formatAcpErrorWithGuidance(logoutRes.error as any);
          } else {
            errMsg = "当前运行时不支持退出登录";
          }
          await sendRichMessageSafe(bot.api, {
            chatId,
            threadId,
            richMessage: {
              markdown: ok
                ? "✅ 已退出当前 ACP 运行时登录（同运行时空闲会话已同步失效）。"
                : `❌ 退出登录失败：${errMsg}`,
            },
            fallbackPlain: ok ? "✅ 已退出当前 ACP 运行时登录。" : `❌ 退出登录失败：${errMsg}`,
            preferRich: config.telegram.preferRichMessages,
          });
          break;
        }
        case "cmd_run": {
          await ctx.answerCallbackQuery({ text: `执行 /${payload.commandName}` }).catch(() => undefined);
          const promptText = formatCommandPrompt(payload.commandName);
          hctx.dispatchTurn({
            chatId,
            inboundThreadId: threadId,
            sessionId: payload.sessionId,
            promptText,
          });
          break;
        }
        case "sess_switch": {
          const target = repo.getSessionById(payload.sessionId);
          if (!target || target.archived) {
            await ctx.answerCallbackQuery({ text: "会话不存在或已归档" }).catch(() => undefined);
            return;
          }
          setActiveSessionForUser(ctx.from?.id, target.id);
          await ctx.answerCallbackQuery({ text: `✅ 已切换当前默认会话` }).catch(() => undefined);
          const list = repo.listSessions({ chatId, limit: 25 });
          if (msgId) {
            await ctx
              .editMessageReplyMarkup({
                reply_markup: buildSessionsListKeyboard(list, target.id, getBotUsername(), tokens),
              })
              .catch(() => undefined);
          }
          break;
        }
        case "queue_cancel": {
          const deleted = turnService.cancelQueuedPrompt(payload.sessionId, payload.queueId);
          await ctx
            .answerCallbackQuery({ text: deleted ? "✅ 已取消该条排队" : "该排队指令已执行或不存在" })
            .catch(() => undefined);
          if (msgId) {
            const panel = buildQueuePanel(
              payload.sessionId,
              turnService.listQueuedPrompts(payload.sessionId),
              tokens,
            );
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "queue_steer": {
          const res = await turnService.promoteQueuedPrompt(payload.sessionId, payload.queueId);
          await ctx
            .answerCallbackQuery({
              text: res.ok ? "⚡ 已触发插队执行" : "该排队指令已执行或不存在",
            })
            .catch(() => undefined);
          if (msgId) {
            const panel = buildQueuePanel(
              payload.sessionId,
              turnService.listQueuedPrompts(payload.sessionId),
              tokens,
            );
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "queue_clear": {
          const removed = turnService.clearQueuedPrompts(payload.sessionId);
          await ctx
            .answerCallbackQuery({
              text: removed > 0 ? `🧹 已清空 ${removed} 条排队` : "当前队列为空",
            })
            .catch(() => undefined);
          if (msgId) {
            const panel = buildQueuePanel(payload.sessionId, [], tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
      }
      return;
    }

    if (data.startsWith("sess:")) {
      const parts = data.split(":");
      const action = parts[1];
      const sessionId = parts[2];
      const arg = parts[3];
      const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
      const threadId = getThreadId(ctx);
      if (!sessionId || !chatId) return;

      setActiveSessionForUser(ctx.from?.id, sessionId);

      switch (action) {
        case "ap_next": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const next = nextApprovalMode(cur.approvalMode);
          await sessionService.updateConfig(sessionId, { approvalMode: next });
          await ctx
            .answerCallbackQuery({ text: `已切至 ${formatApprovalModeBadge(next)}` })
            .catch(() => undefined);
          break;
        }
        case "ap_menu": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          await ctx.answerCallbackQuery().catch(() => undefined);
          if (msgId) {
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: {
                markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(cur.approvalMode)}**`,
              },
              fallbackPlain: `当前审批策略: ${cur.approvalMode}`,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: buildApprovalModeKeyboard(sessionId, cur.approvalMode),
            });
          }
          break;
        }
        case "ap_set": {
          if (arg === "auto_all" || arg === "auto_readonly" || arg === "ask") {
            await sessionService.updateConfig(sessionId, { approvalMode: arg });
            await ctx
              .answerCallbackQuery({ text: `✅ ${formatApprovalModeBadge(arg)}` })
              .catch(() => undefined);
            if (msgId) {
              await editRichMessageSafe(bot.api, {
                chatId,
                messageId: msgId,
                richMessage: {
                  markdown: `### ⚡ 工具权限审批策略\n当前策略：**${formatApprovalModeBadge(arg)}**`,
                },
                fallbackPlain: `当前审批策略: ${arg}`,
                preferRich: config.telegram.preferRichMessages,
                replyMarkup: buildApprovalModeKeyboard(sessionId, arg),
              });
            }
          }
          break;
        }
        case "models": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sessionManager.openOrRestoreSession(sessionId);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view) await sendModelPicker(chatId, threadId, view);
          break;
        }
        case "config": {
          await ctx.answerCallbackQuery().catch(() => undefined);
          await sessionManager.openOrRestoreSession(sessionId);
          const view = sessionManager.getRuntimeView(sessionId);
          if (view) await sendConfigCenter(chatId, threadId, view);
          break;
        }
        case "rename": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          await ctx.answerCallbackQuery({ text: "请在聊天框输入新名称" }).catch(() => undefined);
          await promptForRename(chatId, threadId, cur);
          break;
        }
        case "toggle_think": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const res = await sessionService.updateConfig(sessionId, {
            showThinking: !cur.showThinking,
          });
          await ctx
            .answerCallbackQuery({
              text: `思考详情：${!cur.showThinking ? "开" : "关（仅状态）"}`,
            })
            .catch(() => undefined);
          if (res.ok && res.view && msgId) {
            const panel = buildConfigMenuPanel(res.view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "toggle_tools": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const res = await sessionService.updateConfig(sessionId, {
            showTools: !cur.showTools,
          });
          await ctx
            .answerCallbackQuery({
              text: `工具详情：${!cur.showTools ? "开" : "关（仅状态）"}`,
            })
            .catch(() => undefined);
          if (res.ok && res.view && msgId) {
            const panel = buildConfigMenuPanel(res.view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "toggle_cm": {
          const cur = repo.getSessionById(sessionId);
          if (!cur) return;
          const nextCm = cur.codeMode === "on" ? "off" : "on";
          const res = await sessionService.updateConfig(sessionId, { codeMode: nextCm });
          await ctx
            .answerCallbackQuery({ text: `Code Mode=${nextCm}（重连后生效）` })
            .catch(() => undefined);
          if (res.ok && res.view && msgId) {
            const panel = buildConfigMenuPanel(res.view, tokens);
            await editRichMessageSafe(bot.api, {
              chatId,
              messageId: msgId,
              richMessage: { markdown: panel.markdown },
              fallbackPlain: panel.plainFallback,
              preferRich: config.telegram.preferRichMessages,
              replyMarkup: panel.keyboard,
            });
          }
          break;
        }
        case "quota": {
          await ctx.answerCallbackQuery({ text: "正在刷新配额..." }).catch(() => undefined);
          const { quota, view } = await sessionService.refreshQuota(sessionId);
          if (view) {
            const card = buildQuotaRichMessage(view.runtimeName, quota, view.capabilities.supportsQuota);
            await sendRichMessageSafe(bot.api, {
              chatId,
              threadId,
              richMessage: card.richMessage,
              fallbackHtml: card.fallbackHtml,
              fallbackPlain: card.fallbackPlain,
              preferRich: config.telegram.preferRichMessages,
            });
          }
          break;
        }
        case "stop": {
          await turnService.cancelTurn(sessionId);
          await ctx.answerCallbackQuery({ text: "已发送停止信号" }).catch(() => undefined);
          break;
        }
        case "reconn": {
          await ctx.answerCallbackQuery({ text: "正在重连..." }).catch(() => undefined);
          await sessionService.reconnectSession(sessionId);
          break;
        }
        case "refresh": {
          await sessionManager.openOrRestoreSession(sessionId);
          await hctx.deps.panelManager.refreshControlPanel(sessionId);
          await ctx.answerCallbackQuery({ text: "面板已刷新" }).catch(() => undefined);
          break;
        }
      }
    }
  });
}
