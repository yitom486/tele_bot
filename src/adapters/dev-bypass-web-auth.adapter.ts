import type { AppConfig } from "../config/schema";
import type { AuthenticatedUser } from "../domain/models";
import {
  formatPrincipalId,
  normalizePrincipalId,
  parsePrincipalId,
  toLegacyNumericId,
} from "../domain/rules";
import type { WebAuthProviderPort, WebAuthResult } from "../ports/outbound";

/**
 * Localhost-only development bypass authenticator.
 * Strictly blocked behind Cloudflare Tunnel / reverse proxy headers.
 */
export class DevBypassWebAuthProvider implements WebAuthProviderPort {
  readonly name = "dev-bypass";

  constructor(private readonly config: AppConfig) {}

  authenticate(req: Request): WebAuthResult | null {
    const url = new URL(req.url);
    const devBypassRequested =
      req.headers.get("x-dev-bypass") === "1" || url.searchParams.get("devBypass") === "1";
    if (!devBypassRequested) {
      return null;
    }

    const hasTunnelOrProxyHeader =
      req.headers.has("cf-connecting-ip") ||
      req.headers.has("cf-ray") ||
      req.headers.has("x-forwarded-for");
    if (hasTunnelOrProxyHeader || this.config.webapp.host !== "127.0.0.1") {
      return null;
    }

    const rawPrincipal =
      this.config.webapp.devBypassPrincipalId?.trim() ||
      (this.config.webapp.devBypassUserId
        ? formatPrincipalId("telegram", this.config.webapp.devBypassUserId)
        : "");
    if (!rawPrincipal) {
      return null;
    }

    const principalId = normalizePrincipalId(rawPrincipal, "telegram");
    const parsed = parsePrincipalId(principalId);
    const numericId = toLegacyNumericId(principalId);

    const allowedByPrincipals = this.config.webapp.allowedPrincipals.includes(principalId);
    const allowedByTelegram =
      parsed.channel === "telegram" &&
      numericId > 0 &&
      this.config.telegram.allowedUserIds.includes(numericId);

    if (!allowedByPrincipals && !allowedByTelegram) {
      return null;
    }

    const user: AuthenticatedUser = {
      principalId,
      channel: parsed.channel,
      externalUserId: parsed.externalUserId,
      id: numericId,
      displayName: "LocalDev",
      first_name: "LocalDev",
    };
    return { ok: true, user, isDevBypass: true };
  }
}
