import { Hono } from "hono";
import { z } from "zod";
import { timingSafeEqualText } from "../../config/secret-compare";
import type { AppConfig } from "../../config/schema";
import type { NotificationUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody } from "../validation";

const NotifyBodySchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
    externalChatId: z.string().min(1).optional(),
    externalThreadId: z.string().min(1).optional(),
    chatId: z.number().int().optional(),
    threadId: z.number().int().optional(),
    title: z.string().optional(),
    message: z.string().min(1, "message is required"),
  })
  .refine(
    (v) => Boolean(v.sessionId) || Boolean(v.externalChatId) || typeof v.chatId === "number",
    {
      message: "sessionId, externalChatId, or chatId is required",
    },
  );

export interface WebhookRoutesDeps {
  config: AppConfig;
  notificationUseCases?: NotificationUseCases;
}

export function createWebhookRoutes(deps: WebhookRoutesDeps): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.post("/notify", async (c) => {
    const secret = deps.config.notifications.webhook.secret?.trim() ?? "";
    const provided = c.req.header("x-webhook-secret") ?? "";
    if (!secret || !timingSafeEqualText(provided, secret)) {
      return c.json({ ok: false, error: "unauthorized" }, 401);
    }

    const body = await parseJsonBody(c, NotifyBodySchema);
    if (!deps.notificationUseCases) {
      return c.json({ ok: false, error: "Notification service unavailable" }, 503);
    }

    const res = await deps.notificationUseCases.sendExternalNotification(body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }
    return c.json({ ok: true });
  });

  return route;
}
