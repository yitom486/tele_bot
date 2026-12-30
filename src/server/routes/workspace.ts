import { LARGE_UPLOAD_LIMIT, UPLOAD_PART_BYTES, type UploadAction } from "../../shared/large-upload";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { WorkspaceUseCases } from "../../ports/inbound";
import type { AppHonoEnv } from "../middleware/auth";

const INLINE_SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const TogglePinSchema = z.object({
  path: z.string().trim().min(1),
  pinned: z.boolean(),
});

export function createWorkspaceRoutes(workspaceUseCases: WorkspaceUseCases): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();

  route.get("/workspaces/browse", async (c) => {
    const pathParam = c.req.query("path") ?? undefined;
    const showHidden = c.req.query("hidden") === "1" || c.req.query("hidden") === "true";
    const result = await workspaceUseCases.browseWorkspaces(pathParam, { showHidden });
    return c.json(result);
  });

  route.post("/workspaces/pins", async (c) => {
    const user = c.get("user");
    const raw = await c.req.json().catch(() => null);
    const parsed = TogglePinSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Invalid pin payload" }, 400);
    }
    const result = workspaceUseCases.togglePinnedWorkspace(
      user.principalId,
      parsed.data.path,
      parsed.data.pinned,
    );
    return c.json({ ok: true, ...result });
  });

  route.get("/sessions/:id/images", (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(workspaceUseCases.listSessionImages(c.req.param("id"), c.get("user").principalId));
  });

  route.get("/sessions/:id/files", async (c) => {
    const user = c.get("user");
    const listing = await workspaceUseCases.listSessionFiles(
      c.req.param("id"),
      c.req.query("path") ?? "",
      user.principalId,
    );
    return c.json(listing);
  });

  route.get("/sessions/:id/file", async (c) => {
    const user = c.get("user");
    const file = await workspaceUseCases.readSessionFile(
      c.req.param("id"),
      c.req.query("path") ?? "",
      user.principalId,
    );
    return c.json(file);
  });

  route.get("/sessions/:id/file/raw", async (c) => {
    const user = c.get("user");
    const found = await workspaceUseCases.readSessionFileRaw(
      c.req.param("id"),
      c.req.query("path") ?? "",
      user.principalId,
      10 * 1024 * 1024,
    );
    const baseMime = found.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
    const inlineAllowed = INLINE_SAFE_IMAGE_MIMES.has(baseMime);
    if (c.req.query("thumbnail") === "1") {
      if (!inlineAllowed) return c.json({ error: "Unsupported image type" }, 415);
      try {
        const source = new Bun.Image(found.data, { maxPixels: 24_000_000 });
        const meta = await source.metadata();
        if (meta.width > 720 || meta.height > 1080) {
          const bytes = await source.resize(720, 1080, { fit: "inside", withoutEnlargement: true })
            .webp({ quality: 86 }).toBuffer();
          return new Response(new Uint8Array(bytes), {
            headers: {
              "content-type": "image/webp",
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
              "content-security-policy": "sandbox",
            },
          });
        }
      } catch {
        return c.json({ error: "Thumbnail unavailable" }, 422);
      }
    }
    const safeAsciiName = found.fileName
      .replace(/["\\\r\n]/g, "_")
      .replace(/[^\x20-\x7E]/g, "_");
    const encodedName = encodeURIComponent(found.fileName);
    const disposition = inlineAllowed
      ? `inline; filename="${safeAsciiName || "file"}"; filename*=UTF-8''${encodedName}`
      : `attachment; filename="${safeAsciiName || "file"}"; filename*=UTF-8''${encodedName}`;

    return new Response(new Uint8Array(found.data), {
      status: 200,
      headers: {
        "content-type": found.mimeType,
        "content-disposition": disposition,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      },
    });
  });

  route.get("/sessions/:id/git-diff", async (c) => {
    const user = c.get("user");
    const diff = await workspaceUseCases.getSessionGitDiff(c.req.param("id"), user.principalId);
    return c.json(diff);
  });

  route.post(
    "/sessions/:id/uploads/:digest/:size/:op",
    bodyLimit({ maxSize: UPLOAD_PART_BYTES, onError: c => c.json({ error: "分片过大" }, 413) }),
    async c => {
      const { id, digest, op } = c.req.param();
      const size = Number(c.req.param("size"));
      if (!/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(size) || size < 1 || size > LARGE_UPLOAD_LIMIT) {
        return c.json({ error: "文件指纹或大小无效，单文件上限 2 GiB" }, 400);
      }
      let input: UploadAction;
      if (op === "part") {
        const hash = c.req.query("hash") ?? "";
        const offset = Number(c.req.query("offset"));
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        if (bytes.length > UPLOAD_PART_BYTES) return c.json({ error: "分片过大" }, 413);
        input = { op, digest, size, hash, offset, bytes };
      } else if (op === "begin" || op === "finish") {
        const meta = z.object({ name: z.string().trim().min(1).max(255) }).safeParse(await c.req.json().catch(() => null));
        if (!meta.success) return c.json({ error: "文件名不正确" }, 400);
        input = { op, digest, size, name: meta.data.name };
      } else if (op === "cancel") {
        input = { op, digest, size };
      } else return c.json({ error: "无效上传操作" }, 400);
      const receipt = await workspaceUseCases.transferUpload(id, input, c.get("user").principalId);
      return c.json(receipt);
    },
  );

  route.post(
    "/sessions/:id/attachments",
    bodyLimit({
      maxSize: 27 * 1024 * 1024,
      onError: (c) => c.json({ ok: false, error: "上传请求体超过 25 MB 上限" }, 413),
    }),
    async (c) => {
    const user = c.get("user");
    const sessionId = c.req.param("id");
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ ok: false, error: "Invalid multipart/form-data request" }, 400);
    }

    const entry = form.get("file");
    if (!entry || typeof entry === "string") {
      return c.json({ ok: false, error: "Missing 'file' field in form data" }, 400);
    }

    const fileName = "name" in entry && typeof entry.name === "string" && entry.name ? entry.name : "upload.bin";
    const mimeType = entry.type || "application/octet-stream";
    const data = Buffer.from(await entry.arrayBuffer());

    const attachment = await workspaceUseCases.uploadSessionAttachment(
      sessionId,
      { fileName, mimeType, data },
      user.principalId,
    );
    return c.json({ ok: true, attachment }, 201);
  });

  route.get("/sessions/:id/attachments/:attachmentId", async (c) => {
    const user = c.get("user");
    const sessionId = c.req.param("id");
    const attachmentId = c.req.param("attachmentId");
    const found = await workspaceUseCases.readSessionAttachment(
      sessionId,
      attachmentId,
      user.principalId,
    );
    if (!found) {
      return c.json({ ok: false, error: "Attachment not found" }, 404);
    }

    const forceDownload = c.req.query("download") === "1";
    const inlineAllowed = !forceDownload && INLINE_SAFE_IMAGE_MIMES.has(found.mimeType);
    const safeAsciiName = found.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const disposition = inlineAllowed
      ? `inline; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(found.fileName)}`
      : `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(found.fileName)}`;

    return new Response(found.data instanceof Blob ? found.data : new Uint8Array(found.data), {
      status: 200,
      headers: {
        "content-type": inlineAllowed ? found.mimeType : "application/octet-stream",
        "content-disposition": disposition,
        "cache-control": "private, max-age=300",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      },
    });
  });

  return route;
}
