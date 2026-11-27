import { Hono } from "hono";
import type { TurnService } from "../../application/turn-service";
import type { BotRepository } from "../../storage/repository";
import type { AppHonoEnv } from "../middleware/auth";
import { requireActiveSessionRecord } from "../validation";

export function createTurnRoutes(repo: BotRepository, turnService: TurnService): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions/:id/turns", (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const limit = Number(c.req.query("limit") ?? 30);
    const offset = Number(c.req.query("offset") ?? 0);
    const turns = turnService.listTurns(session.id, limit, offset);
    return c.json({ turns });
  });

  route.get("/turns/:turnId", (c) => {
    const turnId = c.req.param("turnId");
    const detail = turnService.getTurnDetail(turnId);
    if (!detail) {
      return c.json({ ok: false, error: "Turn not found" }, 404);
    }
    return c.json(detail);
  });

  return route;
}
