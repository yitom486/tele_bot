import { Hono } from "hono";
import type { PermissionUseCases, SessionUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";
import type { WebRoutingDto } from "../../shared/contracts";

export function createBootstrapRoutes(
  sessionUseCases: SessionUseCases,
  permissionUseCases?: PermissionUseCases,
  routing?: WebRoutingDto | (() => WebRoutingDto | undefined),
  canViewOperations?: (principal: string, bypass: boolean) => boolean,
): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/bootstrap", (c) => {
    const user = c.get("user");
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const data = sessionUseCases.getBootstrapData(user, { sessionId });
    const currentRouting = typeof routing === "function" ? routing() : routing;
    c.header("Cache-Control", "private, no-store");
    return c.json({
      ...data,
      ...(canViewOperations?.(user.principalId, c.get("isDevBypass")) ? { canViewOperations: true } : {}),
      ...(currentRouting ? { routing: currentRouting } : {}),
      ...(data.initialSessionId
        ? {
            initialPendingPermissions:
              permissionUseCases?.listPendingForSession(data.initialSessionId, user.principalId) ??
              [],
          }
        : {}),
    });
  });

  return route;
}
