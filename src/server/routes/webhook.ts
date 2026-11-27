import { Hono } from "hono";
import type { Api, RawApi } from "grammy";
import { z } from "zod";
import type { AppConfig } from "../../config/schema";
import type { NotificationBus } from "../../notifications/event-bus";
import { sendRichMessageSafe } from "../../telegram/bot-api-10";
import { escapeBasicHtml } from "../../telegram/rich-renderer";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody } from "../validation";

const NotifyBodySchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    chatId: z.number().int().optional(),
    threadId: z.number().int().optional(),
    title: z.string().optional(),
    message: z.string().min(1, "message is required"),
  })
  .refine((v) => Boolean(v.sessionId) || typeof v.chatId === "number", {
    message: "sessionId or chatId is required",
  });

export interface WebhookRoutesDeps {
  config: AppConfig;
  notificationBus?: NotificationBus;
  botApi?: Api<RawApi>;
}

export function createWebhookRoutes(deps: WebhookRoutesDeps): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.post("/notify", async (c) => {
    const secret = deps.config.notifications.webhook.secret;
    if (secret) {
      const provided = c.req.header("x-webhook-secret") ?? "";
      if (provided !== secret) {
        return c.json({ ok: false, error: "unauthorized" }, 401);
      }
    }

    const body = await parseJsonBody(c, NotifyBodySchema);
    if (body.sessionId && deps.notificationBus) {
      await deps.notificationBus.emitAlert({
        sessionId: body.sessionId,
        kind: "external",
        title: body.title,
        message: body.message,
      });
      return c.json({ ok: true });
    }

    if (typeof body.chatId === "number" && deps.botApi) {
      await sendRichMessageSafe(deps.botApi, {
        chatId: body.chatId,
        threadId: body.threadId,
        richMessage: {
          markdown: body.title ? `### 📣 ${body.title}\n\n${body.message}` : body.message,
        },
        fallbackHtml: body.title
          ? `<b>📣 ${escapeBasicHtml(body.title)}</b>\n\n${escapeBasicHtml(body.message)}`
          : escapeBasicHtml(body.message),
        fallbackPlain: body.title ? `${body.title}\n${body.message}` : body.message,
        preferRich: deps.config.telegram.preferRichMessages,
      });
      return c.json({ ok: true });
    }

    return c.json({ ok: false, error: "Notification target unavailable" }, 503);
  });

  return route;
}
