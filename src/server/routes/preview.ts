import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { timingSafeEqualText } from "../../config/secret-compare";
import type { PrincipalId } from "../../domain/models";
import type { WorkspaceUseCases } from "../../ports/inbound";
import type { WorkspacePreview } from "../../ports/workspace-preview";
import type { AppHonoEnv } from "../middleware/auth";
import { parseJsonBody } from "../validation";

const lifetime = 30 * 60;
const cookie = "tele_preview";
const requestSchema = z.object({ path: z.string().min(1).max(4096) });
type Grant = { prefix: string; owner: PrincipalId; session: string; path: string; version: string; secret: string; expires: number };

function interval(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

function previewStream(file: WorkspacePreview, start: number, end: number, active: () => boolean) {
  let offset = start;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await file.close();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!active()) throw new Error("Preview closed");
        const bytes = await file.read(offset, Math.min(256 * 1024, end - offset + 1));
        if (closed) return;
        controller.enqueue(bytes);
        offset += bytes.length;
        if (offset > end) {
          controller.close();
          await close();
        }
      } catch (error) {
        controller.error(error);
        await close();
      }
    },
    cancel: close,
  });
}

// Native media requests cannot set Telegram headers. Use a separate HttpOnly
// proof scoped to this one preview URL. Neither the path nor a secret goes in the URL.
export function createPreviewRoutes(workspace: WorkspaceUseCases, secure: boolean) {
  const grants = new Map<string, Grant>();
  const playback = new Hono<AppHonoEnv>();
  const authorized = new Hono<AppHonoEnv>();
  function proof(c: Context<AppHonoEnv>, path: string, secret: string, maxAge = lifetime) {
    setCookie(c, cookie, secret, {
      path, httpOnly: true, maxAge,
      ...(secure ? { secure: true, sameSite: "None", partitioned: true } : { sameSite: "Strict" }),
    });
  }
  authorized.on("POST", ["/sessions/:id/file/preview", "/sessions/:id/file/video"], async c => {
    c.header("Cache-Control", "private, no-store");
    const { path } = await parseJsonBody(c, requestSchema);
    const session = c.req.param("id");
    const owner = c.get("user").principalId;
    const file = await workspace.openSessionPreview(session, path, owner);
    await file.close();
    const legacy = c.req.path.endsWith("/video");
    if (legacy && file.mime !== "video/mp4") return c.body(null, 415);
    const prefix = legacy ? "/api/video/" : "/api/preview/";
    const now = Date.now();
    for (const [id, grant] of grants) if (grant.expires <= now) grants.delete(id);
    if (grants.size >= 64) grants.delete(grants.keys().next().value!);
    const id = randomUUID();
    const secret = randomUUID();
    grants.set(id, { prefix, session, path, owner, secret, version: file.version, expires: now + lifetime * 1000 });
    proof(c, prefix + id, secret);
    return c.json({ id, size: file.size });
  });

  playback.on(["GET", "DELETE"], "/:id", async c => {
    c.header("Cache-Control", "private, no-store, no-transform");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    const id = c.req.param("id");
    const grant = grants.get(id);
    const site = c.req.header("Sec-Fetch-Site");
    if (!grant || c.req.path !== grant.prefix + id || grant.expires <= Date.now() || (site && site !== "same-origin") ||
        !timingSafeEqualText(getCookie(c, cookie) ?? "", grant.secret)) return c.body(null, 403);
    if (c.req.method === "DELETE") {
      grants.delete(id);
      proof(c, c.req.path, "", 0);
      return c.body(null, 204);
    }
    const file = await workspace.openSessionPreview(grant.session, grant.path, grant.owner);
    let streaming = false;
    try {
      if (grants.get(id) !== grant || file.version !== grant.version) return c.body(null, 409);
      const range = c.req.method === "HEAD" ? undefined : c.req.header("Range");
      const slice = interval(range, file.size);
      c.header("Accept-Ranges", "bytes");
      if (!slice) {
        c.header("Content-Range", "bytes */" + file.size);
        return c.body(null, 416);
      }
      const { start, end } = slice;
      grant.expires = Date.now() + lifetime * 1000;
      proof(c, c.req.path, grant.secret);
      c.header("Content-Type", file.mime);
      c.header("Content-Disposition", "inline");
      c.header("Content-Security-Policy", "sandbox");
      c.header("Content-Length", String(end - start + 1));
      if (range) c.header("Content-Range", `bytes ${start}-${end}/${file.size}`);
      if (c.req.method === "HEAD") return c.body(null);
      const signal = c.req.raw.signal;
      const active = () => !signal.aborted && grants.get(id) === grant;
      const response = c.body(previewStream(file, start, end, active), range ? 206 : 200);
      streaming = true;
      return response;
    } finally {
      if (!streaming) await file.close();
    }
  });
  return { authorized, playback };
}
