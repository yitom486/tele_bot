import { Hono } from "hono";
import type { WorkspaceUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";

export function createWorkspaceRoutes(workspaceUseCases: WorkspaceUseCases): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions/:id/files", async (c) => {
    const listing = await workspaceUseCases.listSessionFiles(
      c.req.param("id"),
      c.req.query("path") ?? "",
    );
    return c.json(listing);
  });

  route.get("/sessions/:id/file", async (c) => {
    const file = await workspaceUseCases.readSessionFile(
      c.req.param("id"),
      c.req.query("path") ?? "",
    );
    return c.json(file);
  });

  route.get("/sessions/:id/git-diff", async (c) => {
    const diff = await workspaceUseCases.getSessionGitDiff(c.req.param("id"));
    return c.json(diff);
  });

  return route;
}
