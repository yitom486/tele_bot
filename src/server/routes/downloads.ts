import { Hono } from "hono";
import { z } from "zod";
import type { MediaExportUseCases } from "../../ports/inbound";
import { DOWNLOAD_PART_BYTES } from "../../shared/contracts";
import type { MermaidExportResponseDto, WorkspaceFileExportResponseDto } from "../../shared/contracts";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody } from "../validation";

const ExportMermaidBodySchema = z.object({
  format: z.enum(["svg", "png", "mmd"]),
  source: z.string().trim().min(1, "Mermaid source is required"),
  svg: z.string().optional(),
  theme: z.enum(["dark", "light"]).optional(),
  backgroundColor: z.string().trim().max(64).optional(),
  fileName: z.string().trim().max(120).optional(),
  sessionId: z.string().trim().min(1).optional(),
  deliverToChat: z.boolean().optional(),
});

const ExportWorkspaceFileBodySchema = z.object({
  sessionId: z.string().trim().min(1, "sessionId is required"),
  path: z.string().trim().min(1, "File path is required"),
  deliverToChat: z.boolean().optional(),
  caption: z.string().trim().max(900).optional(),
});

export function createExportRoutes(mediaExportUseCases: MediaExportUseCases): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  // Fetch immutable parts through authenticated API transports, including the RTC relay.
  route.get("/downloads/:token", (c) => {
    const token = c.req.param("token");
    const rawPart = c.req.query("part");
    if (!/^[a-f0-9]{48}$/.test(token) || !rawPart || !/^(0|[1-9]\d?)$/.test(rawPart)) {
      return c.json({ error: "Invalid download part" }, 400);
    }
    const file = mediaExportUseCases.getDownloadArtifact(token, c.get("user").principalId);
    if (!file) return c.json({ error: "File unavailable" }, 404);
    const start = Number(rawPart) * DOWNLOAD_PART_BYTES;
    if (start >= file.data.length) return c.json({ error: "Part outside file" }, 416);
    const bytes = file.data.subarray(start, start + DOWNLOAD_PART_BYTES);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      },
    });
  });

  route.post("/export/mermaid", async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, ExportMermaidBodySchema);

    const res = await mediaExportUseCases.exportMermaid({
      userId: user.principalId,
      format: body.format,
      source: body.source,
      svg: body.svg,
      theme: body.theme,
      backgroundColor: body.backgroundColor,
      fileName: body.fileName,
      sessionId: body.sessionId,
      deliverToChat: body.deliverToChat,
    });

    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }

    const payload: MermaidExportResponseDto = {
      ok: true,
      transferPath: `/api/downloads/${res.token}`,
      downloadUrl: `/dl/${res.token}/${encodeURIComponent(res.fileName)}`,
      fileName: res.fileName,
      mimeType: res.mimeType,
      size: res.size,
      sentToChat: res.sentToChat,
    };
    return c.json(payload);
  });

  route.post("/export/workspace-file", async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, ExportWorkspaceFileBodySchema);

    const res = await mediaExportUseCases.exportWorkspaceFile({
      userId: user.principalId,
      sessionId: body.sessionId,
      relPath: body.path,
      deliverToChat: body.deliverToChat,
      caption: body.caption,
    });

    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }

    const payload: WorkspaceFileExportResponseDto = {
      ok: true,
      transferPath: `/api/downloads/${res.token}`,
      downloadUrl: `/dl/${res.token}/${encodeURIComponent(res.fileName)}`,
      fileName: res.fileName,
      mimeType: res.mimeType,
      size: res.size,
      sentToChat: res.sentToChat,
    };
    return c.json(payload);
  });

  return route;
}

export function createDownloadRoutes(mediaExportUseCases: MediaExportUseCases, entryOrigin?: string): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/:token/:fileName", (c) => {
    const token = c.req.param("token");
    if (!/^[a-f0-9]{32,64}$/i.test(token)) {
      return c.json({ ok: false, error: "Invalid download token" }, 404);
    }

    const artifact = mediaExportUseCases.getDownloadArtifact(token);
    if (!artifact) {
      return c.json({ ok: false, error: "Download link expired or not found" }, 404);
    }

    const safeAsciiName = artifact.fileName
      .replace(/["\\\r\n]/g, "_")
      .replace(/[^\x20-\x7E]/g, "_");
    const encodedName = encodeURIComponent(artifact.fileName);
    const check = c.req.method === "HEAD";
    const allowOrigin = check && entryOrigin && c.req.header("Origin") === entryOrigin
      ? entryOrigin : "https://web.telegram.org";
    return new Response(check ? null : new Uint8Array(artifact.data), {
      status: 200,
      headers: {
        "content-type": artifact.mimeType,
        "vary": "Origin",
        "access-control-allow-origin": allowOrigin,
        "access-control-expose-headers": "X-Download-Size",
        "x-download-size": String(artifact.data.length),
        "content-disposition": `attachment; filename="${safeAsciiName || "download"}"; filename*=UTF-8''${encodedName}`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      },
    });
  });

  return route;
}
