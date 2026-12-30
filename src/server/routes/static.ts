import { existsSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { Hono } from "hono";
import type { AppHonoEnv } from "../middleware/auth";

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

export function createStaticRoutes(distDir: string): Hono<AppHonoEnv> {
  const route = new Hono<AppHonoEnv>();
  const resolvedDist = resolve(distDir);
  const rootWithSep = resolvedDist.endsWith("/") ? resolvedDist : `${resolvedDist}/`;

  route.get("*", (c) => {
    const indexHtml = join(resolvedDist, "index.html");
    if (!existsSync(indexHtml)) {
      return c.html(
        `<!doctype html><html><body style="font-family:sans-serif;padding:24px;background:#17212b;color:#fff">
        <h2>tele_bot Mini App 前端尚未构建</h2>
        <p>请先运行：<code>bun run web:install &amp;&amp; bun run web:build</code></p>
        </body></html>`,
        503,
      );
    }

    const reqPath = c.req.path;
    const cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const candidate = resolve(resolvedDist, cleanRel);
    const isInside = candidate === resolvedDist || candidate.startsWith(rootWithSep);

    if (isInside && isExistingFile(candidate)) {
      const ext = extname(candidate).toLowerCase();
      if (ext) {
        return new Response(Bun.file(candidate), {
          headers: {
            "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
            "cache-control": cleanRel.startsWith("assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          },
        });
      }
    }

    // Never fall back to index.html for missing hashed assets or explicit file extensions
    const hasFileExt = Boolean(extname(cleanRel)) && cleanRel !== "index.html";
    if (cleanRel.startsWith("assets/") || hasFileExt) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    return new Response(Bun.file(indexHtml), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  });

  return route;
}
