import type { AppConfig } from "../config/schema";
import type { WebAuthProviderPort, WebAuthResult } from "../ports/outbound";
import { authorizeTelegramRequest } from "../webapp/auth";

/**
 * Verifies Telegram Mini App `initData` HMAC-SHA256 signatures and checks `telegram.allowedUserIds`.
 */
export class TelegramWebAuthProvider implements WebAuthProviderPort {
  readonly name = "telegram";

  constructor(private readonly config: AppConfig) {}

  authenticate(req: Request): WebAuthResult | null {
    return authorizeTelegramRequest(req, this.config);
  }
}
