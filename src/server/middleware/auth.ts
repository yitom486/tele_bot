import type { MiddlewareHandler } from "hono";
import type { AppConfig } from "../../config/schema";
import { authorizeWebAppRequest, type TelegramWebAppUser } from "../../webapp/auth";

export type AppHonoEnv = {
  Variables: {
    user: TelegramWebAppUser;
  };
};

/** Hono middleware enforcing Telegram WebApp initData HMAC-SHA256 + allowedUserIds allowlist. */
export function createTelegramAuthMiddleware(config: AppConfig): MiddlewareHandler<AppHonoEnv> {
  return async (c, next) => {
    const auth = authorizeWebAppRequest(c.req.raw, config);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error }, auth.status);
    }
    c.set("user", auth.user);
    await next();
  };
}
