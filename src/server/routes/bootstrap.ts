import { Hono } from "hono";
import type { SessionService } from "../../application/session-service";
import type { AppHonoEnv } from "../middleware/auth";

export function createBootstrapRoutes(sessionService: SessionService): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/bootstrap", (c) => {
    const user = c.get("user");
    return c.json(sessionService.getBootstrapData(user));
  });

  return route;
}
