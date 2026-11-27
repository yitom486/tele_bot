import { Hono } from "hono";
import type { BotRepository } from "../../storage/repository";
import { getWorkspaceGitDiff, listWorkspaceDir, readWorkspaceFile } from "../../webapp/workspace-fs";
import type { AppHonoEnv } from "../middleware/auth";
import { requireActiveSessionRecord } from "../validation";

export function createWorkspaceRoutes(repo: BotRepository): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/sessions/:id/files", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const rel = c.req.query("path") ?? "";
    const listing = await listWorkspaceDir(session.workspaceRoot, rel);
    return c.json(listing);
  });

  route.get("/sessions/:id/file", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const rel = c.req.query("path") ?? "";
    const file = await readWorkspaceFile(session.workspaceRoot, rel);
    return c.json(file);
  });

  route.get("/sessions/:id/git-diff", async (c) => {
    const session = requireActiveSessionRecord(repo, c.req.param("id"));
    const diff = await getWorkspaceGitDiff(session.workspaceRoot);
    return c.json(diff);
  });

  return route;
}
