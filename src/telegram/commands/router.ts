import { answerWidgetQuerySafe } from "../bot-api-10";
import { registerCallbackHandlers } from "../handlers/callbacks";
import { registerCommandHandlers } from "../handlers/commands";
import { createTelegramHandlerContext, type RouterDeps } from "../handlers/context";
import { registerMessageHandlers } from "../handlers/messages";
import { registerWidgetHandlers } from "../handlers/widgets";

export type { RouterDeps } from "../handlers/context";

/**
 * Registers the strict allowlist guard and delegates Telegram updates to modular handler modules.
 */
export function registerBotHandlers(deps: RouterDeps): void {
  const hctx = createTelegramHandlerContext(deps);
  const allowedSet = new Set(deps.config.telegram.allowedUserIds);

  // Strict allowlist guard on ALL incoming updates
  deps.bot.use(async (ctx, next) => {
    const userId = hctx.getUserId(ctx);
    if (!userId || !allowedSet.has(userId)) {
      console.warn(
        `[tele_bot] Rejected unauthorized Telegram update from userId=${userId ?? "unknown"}`,
      );
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: "⛔ 未授权访问", show_alert: true }).catch(() => undefined);
      } else if (ctx.update.widget_query) {
        await answerWidgetQuerySafe(deps.bot.api, ctx.update.widget_query.id, "⛔ 未授权").catch(
          () => undefined,
        );
      }
      return;
    }
    await next();
  });

  registerCommandHandlers(hctx);
  registerWidgetHandlers(hctx);
  registerCallbackHandlers(hctx);
  registerMessageHandlers(hctx);
}
