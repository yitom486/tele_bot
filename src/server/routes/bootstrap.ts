import { Hono } from "hono";
import type { SessionUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";

export function createBootstrapRoutes(sessionUseCases: SessionUseCases): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/bootstrap", (c) => {
    const user = c.get("user");
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    return c.json(sessionUseCases.getBootstrapData(user, { sessionId }));
  });

  return route;
}
