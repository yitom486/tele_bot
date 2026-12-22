import type { MiddlewareHandler } from "hono";
import type { AppConfig } from "../../config/schema";
import type { AuthenticatedUser } from "../../domain/models";
import type { WebAuthServicePort } from "../../ports/outbound";
import type { WebAuthRenewal } from "../../shared/web-auth";
import { authorizeWebAppRequest } from "../../webapp/auth";

export type AppHonoEnv = {
  Variables: {
    user: AuthenticatedUser;
    isDevBypass: boolean;
    renewal?: WebAuthRenewal;
  };
};

/** Hono middleware delegating request auth to a channel-agnostic WebAuthServicePort. */
export function createWebAuthMiddleware(webAuth: WebAuthServicePort): MiddlewareHandler<AppHonoEnv> {
  return async (c, next) => {
    const auth = webAuth.authenticateRequest(c.req.raw);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error }, auth.status);
    }
    c.set("user", auth.user);
    c.set("isDevBypass", auth.isDevBypass === true);
    if (auth.renewal) c.set("renewal", auth.renewal);
    await next();
  };
}

/** Backward-compatible wrapper enforcing Telegram WebApp initData + devBypass. */
export function createTelegramAuthMiddleware(config: AppConfig): MiddlewareHandler<AppHonoEnv> {
  return createWebAuthMiddleware({
    authenticateRequest: (req) => authorizeWebAppRequest(req, config),
  });
}
