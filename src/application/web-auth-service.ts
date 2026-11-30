import type { WebAuthProviderPort, WebAuthResult, WebAuthServicePort } from "../ports/outbound";

/**
 * Composite web authenticator that checks registered channel/local auth providers in order.
 */
export class CompositeWebAuthService implements WebAuthServicePort {
  constructor(
    private readonly providers: WebAuthProviderPort[],
    private readonly missingCredentialsError = "Missing authentication credentials",
  ) {}

  authenticateRequest(req: Request): WebAuthResult {
    for (const provider of this.providers) {
      const result = provider.authenticate(req);
      if (result !== null) {
        return result;
      }
    }
    return { ok: false, status: 401, error: this.missingCredentialsError };
  }
}
