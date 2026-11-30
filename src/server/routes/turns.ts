import { Hono } from "hono";
import type { SessionUseCases, TurnUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";
import { requireActiveSession } from "../validation";

export function createTurnRoutes(
  sessionUseCases: SessionUseCases,
  turnUseCases: TurnUseCases,
): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions/:id/turns", (c) => {
    const user = c.get("user");
    const session = requireActiveSession(sessionUseCases, c.req.param("id"), user.principalId);
    const limit = Number(c.req.query("limit") ?? 30);
    const offset = Number(c.req.query("offset") ?? 0);
    const turns = turnUseCases.listTurns(session.id, limit, offset);
    return c.json({ turns });
  });

  route.get("/turns/:turnId", (c) => {
    const user = c.get("user");
    const turnId = c.req.param("turnId");
    const detail = turnUseCases.getTurnDetail(turnId, user.principalId);
    if (!detail) {
      return c.json({ ok: false, error: "Turn not found" }, 404);
    }
    return c.json(detail);
  });

  return route;
}
