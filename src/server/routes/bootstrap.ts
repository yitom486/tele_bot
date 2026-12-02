import { Hono } from "hono";
import type { PermissionUseCases, SessionUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";

export function createBootstrapRoutes(
  sessionUseCases: SessionUseCases,
  permissionUseCases?: PermissionUseCases,
): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/bootstrap", (c) => {
    const user = c.get("user");
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const data = sessionUseCases.getBootstrapData(user, { sessionId });
    return c.json({
      ...data,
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
