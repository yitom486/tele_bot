import { answerWidgetQuerySafe } from "../bot-api-10";
import { formatApprovalModeBadge } from "../rich-renderer";
import { isValidWidgetAction, nextApprovalMode } from "../widget-panel";
import type { TelegramHandlerContext } from "./context";

export function registerWidgetHandlers(hctx: TelegramHandlerContext): void {
  const {
    deps: { bot, repo, sessionManager, sessionService, turnService, turnRegistry },
    setActiveSessionForUser,
    sendModelPicker,
    sendConfigCenter,
  } = hctx;

  // Native Bot API 10.2 Stop Generation Update
  bot.on("stopped_message_generation", async (ctx) => {
    const stopped = ctx.update.stopped_message_generation;
    const entry = turnRegistry.findByDraft(stopped.chat.id, stopped.draft_id);
    if (entry) {
      await entry.cancel();
    }
  });

  // Native Bot API 10.4 Interactive HTML Widget Query
  bot.on("widget_query", async (ctx) => {
    const wq = ctx.update.widget_query;
    const chatId = wq.chat?.id;
    const msgId = wq.message_id;
    const action = wq.data?.trim() ?? "";

    if (!chatId || !msgId) {
      await answerWidgetQuerySafe(bot.api, wq.id, "缺少消息上下文");
      return;
    }

    const sessions = repo.listSessions({ chatId, limit: 100 });
    const session = sessions.find((s) => s.widgetMessageId === msgId);
    if (!session) {
      await answerWidgetQuerySafe(bot.api, wq.id, "会话已归档或不存在");
      return;
    }
    setActiveSessionForUser(wq.from?.id, session.id);

    if (!isValidWidgetAction(action)) {
      await answerWidgetQuerySafe(bot.api, wq.id, `未知操作: ${action}`);
      return;
    }

    switch (action) {
      case "ap:next": {
        const nextMode = nextApprovalMode(session.approvalMode);
        await sessionService.updateConfig(session.id, { approvalMode: nextMode });
        await answerWidgetQuerySafe(bot.api, wq.id, `已切至 ${formatApprovalModeBadge(nextMode)}`);
        break;
      }
      case "q:ref": {
        await answerWidgetQuerySafe(bot.api, wq.id, "正在刷新配额...");
        await sessionService.refreshQuota(session.id);
        break;
      }
      case "m:open": {
        await answerWidgetQuerySafe(bot.api, wq.id, "请在下方消息选择模型");
        await sessionManager.openOrRestoreSession(session.id);
        const view = sessionManager.getRuntimeView(session.id)!;
        await sendModelPicker(session.chatId, session.threadId, view);
        break;
      }
      case "c:open": {
        await answerWidgetQuerySafe(bot.api, wq.id, "请在下方消息修改配置");
        await sessionManager.openOrRestoreSession(session.id);
        const view = sessionManager.getRuntimeView(session.id)!;
        await sendConfigCenter(session.chatId, session.threadId, view);
        break;
      }
      case "t:stop": {
        await turnService.cancelTurn(session.id);
        await hctx.deps.panelManager.refreshControlPanel(session.id);
        await answerWidgetQuerySafe(bot.api, wq.id, "已发送停止信号");
        break;
      }
      case "s:reconn": {
        await answerWidgetQuerySafe(bot.api, wq.id, "正在重连 ACP...");
        await sessionService.reconnectSession(session.id);
        break;
      }
    }
  });
}
