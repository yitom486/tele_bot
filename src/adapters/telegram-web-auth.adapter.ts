import type { AppConfig } from "../config/schema";
import type { AuthenticatedUser } from "../domain/models";
import { formatPrincipalId } from "../domain/rules";
import type { WebAuthProviderPort, WebAuthResult } from "../ports/outbound";
import { verifyTelegramInitData } from "../webapp/auth";

/**
 * Verifies Telegram Mini App `initData` HMAC-SHA256 signatures and checks `telegram.allowedUserIds`.
 */
export class TelegramWebAuthProvider implements WebAuthProviderPort {
  readonly name = "telegram";

  constructor(private readonly config: AppConfig) {}

  authenticate(req: Request): WebAuthResult | null {
    const url = new URL(req.url);
    const initData =
      req.headers.get("x-telegram-init-data")?.trim() ||
      url.searchParams.get("initData")?.trim() ||
      "";
    if (!initData) {
      return null;
    }

    if (!this.config.telegram.enabled || !this.config.telegram.botToken.trim()) {
      return { ok: false, status: 401, error: "Telegram authentication is disabled" };
    }

    const verified = verifyTelegramInitData(initData, this.config.telegram.botToken);
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.error };
    }

    const principalId = formatPrincipalId("telegram", verified.data.user.id);
    const allowed =
      this.config.telegram.allowedUserIds.includes(verified.data.user.id) ||
      this.config.webapp.allowedPrincipals.includes(principalId);
    if (!allowed) {
      return { ok: false, status: 403, error: "User is not in allowedUserIds" };
    }

    const user: AuthenticatedUser = {
      ...verified.data.user,
      principalId,
      channel: "telegram",
      externalUserId: String(verified.data.user.id),
      displayName: verified.data.user.first_name ?? verified.data.user.username,
    };
    return { ok: true, user, isDevBypass: false };
  }
}
