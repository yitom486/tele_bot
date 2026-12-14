import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { DownloadArtifactCache } from "../src/application/download-artifact-cache";
import { MediaExportService } from "../src/application/media-export-service";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema } from "../src/config/schema";
import type { MermaidExportResponseDto } from "../src/shared/contracts";
import { MermaidRenderer } from "../src/telegram/mermaid-renderer";

function signInitData(botToken: string, userId: number): string {
  const params = new URLSearchParams();
  params.set("auth_date", String(Math.floor(Date.now() / 1000)));
  params.set("user", JSON.stringify({ id: userId, first_name: "Owner" }));
  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
  const key = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", key).update(pairs.join("\n")).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

describe("Download artifact lifetime", () => {
  const artifact = { fileName: "test.txt", mimeType: "text/plain", data: Buffer.from("test") };

  test("releases expired files without a subsequent read or write", async () => {
    const cache = new DownloadArtifactCache(15);
    try {
      expect(cache.put(artifact)).toBeTruthy();
      expect(cache.size).toBe(1);
      await Bun.sleep(60);
      expect(cache.size).toBe(0);
    } finally {
      cache.dispose();
    }
  });

  test("evicts at 64 items and rejects late writes after shutdown", () => {
    const cache = new DownloadArtifactCache();
    const tokens = Array.from({ length: 65 }, () => cache.put(artifact)!);
    expect(cache.size).toBe(64);
    expect(cache.get(tokens[0])).toBeNull();
    expect(cache.get(tokens[1])).toEqual(artifact);
    cache.dispose();
    expect(cache.size).toBe(0);
    expect(cache.put(artifact)).toBeNull();
  });

  test("evicts the oldest download when exports exceed 64 MiB", async () => {
    const { db, repo } = createSqliteRepository(":memory:");
    const png = Buffer.alloc(10 * 1024 * 1024);
    const media = new MediaExportService({
      repo, mermaid: { renderToPng: async () => ({ ok: true, png }) },
    });
    try {
      const tokens: string[] = [];
      for (let i = 0; i < 7; i++) {
        const result = await media.exportMermaid({ userId: 42, format: "png", source: "graph LR" });
        if (!result.ok) throw new Error(result.error);
        tokens.push(result.token);
      }
      expect(media.getDownloadArtifact(tokens[0]) === null).toBe(true);
      for (const token of tokens.slice(1)) {
        expect(media.getDownloadArtifact(token)?.data.byteLength).toBe(png.byteLength);
      }
    } finally {
      media.dispose();
      db.close();
    }
  });
});

describe("Mermaid signed HTTPS export & Telegram document delivery", () => {
  test("exports PNG/SVG/MMD via POST /api/export/mermaid, serves GET /dl/:token/:fileName, and enforces cross-user ownership", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-media-export-"));
    const ws = join(dir, "repo");
    const dist = join(dir, "dist");
    mkdirSync(ws);
    mkdirSync(dist);
    writeFileSync(join(dist, "index.html"), "<html><body>MiniApp</body></html>");

    const ownerId = 111;
    const otherUserId = 222;
    const botToken = "777777:test-export-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [ownerId, otherUserId], renderMermaidDiagrams: true },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const sentDocs: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const bot = new Bot(botToken);
    bot.api.config.use(async (_prev, method, payload) => {
      sentDocs.push({ method, payload: (payload as Record<string, unknown>) ?? {} });
      return { ok: true, result: { message_id: 1 } } as any;
    });

    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: new MermaidRenderer({ theme: "dark" }),
      distDir: dist,
    });

    const session = container.repo.createSessionRecord({
      chatId: ownerId,
      ownerUserId: ownerId,
      threadId: 55,
      runtimeId: "antigravity-cli",
      workspaceRoot: ws,
      title: "[Antigravity · repo]",
    });

    const port = container.startHttpOnly();
    const base = `http://127.0.0.1:${port}`;
    const ownerHeaders = {
      "x-telegram-init-data": signInitData(botToken, ownerId),
      "content-type": "application/json",
    };
    const otherHeaders = {
      "x-telegram-init-data": signInitData(botToken, otherUserId),
      "content-type": "application/json",
    };

    try {
      const mmdSource = 'flowchart LR\n  A["Client"] --> B["Hex Core"]';

      // 1. Export MMD
      const mmdRes = await fetch(`${base}/api/export/mermaid`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ format: "mmd", source: mmdSource, fileName: "arch-1" }),
      });
      expect(mmdRes.status).toBe(200);
      const mmdJson = (await mmdRes.json()) as MermaidExportResponseDto;
      expect(mmdJson.fileName).toBe("arch-1.mmd");
      expect(mmdJson.downloadUrl).toMatch(/^\/dl\/[a-f0-9]+\/arch-1\.mmd$/);

      const mmdDl = await fetch(`${base}${mmdJson.downloadUrl}`);
      expect(mmdDl.status).toBe(200);
      expect(mmdDl.headers.get("content-disposition")).toContain('filename="arch-1.mmd"');
      expect(await mmdDl.text()).toBe(mmdSource);

      // 2. Export SVG
      const svgRes = await fetch(`${base}/api/export/mermaid`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          format: "svg",
          source: mmdSource,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
          fileName: "arch-svg",
        }),
      });
      expect(svgRes.status).toBe(200);
      const svgJson = (await svgRes.json()) as MermaidExportResponseDto;
      expect(svgJson.fileName).toBe("arch-svg.svg");
      const svgDl = await fetch(`${base}${svgJson.downloadUrl}`);
      expect(svgDl.status).toBe(200);
      expect(svgDl.headers.get("content-type")).toContain("image/svg+xml");

      // 3. Export PNG via Pele + Resvg + deliver to Telegram topic
      const pngRes = await fetch(`${base}/api/export/mermaid`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          format: "png",
          source: mmdSource,
          fileName: "arch-png",
          sessionId: session.id,
          deliverToChat: true,
        }),
      });
      expect(pngRes.status).toBe(200);
      const pngJson = (await pngRes.json()) as MermaidExportResponseDto;
      expect(pngJson.fileName).toBe("arch-png.png");
      expect(pngJson.sentToChat).toBe(true);
      expect(sentDocs.some((c) => c.method === "sendDocument" && Number(c.payload.message_thread_id) === 55)).toBe(true);

      const pngDl = await fetch(`${base}${pngJson.downloadUrl}`);
      expect(pngDl.status).toBe(200);
      const bytes = new Uint8Array(await pngDl.arrayBuffer());
      // PNG magic header
      expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]);

      // 3b. WYSIWYG PNG export using rendered Mini App <svg> + theme/backgroundColor (safely strips <script>)
      const wysiwygSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 240 120"><script>alert(1)</script><rect x="8" y="8" width="224" height="104" rx="8" fill="#dbeafe" stroke="#2563eb"/><text x="120" y="66" text-anchor="middle" fill="#1e3a8a" font-size="16">MiniApp View</text></svg>';
      const wysiwygRes = await fetch(`${base}/api/export/mermaid`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          format: "png",
          source: mmdSource,
          svg: wysiwygSvg,
          theme: "light",
          backgroundColor: "#ffffff",
          fileName: "arch-wysiwyg",
        }),
      });
      expect(wysiwygRes.status).toBe(200);
      const wysiwygJson = (await wysiwygRes.json()) as MermaidExportResponseDto;
      expect(wysiwygJson.fileName).toBe("arch-wysiwyg.png");
      const wysiwygDl = await fetch(`${base}${wysiwygJson.downloadUrl}`);
      expect(wysiwygDl.status).toBe(200);
      const wysiwygBytes = new Uint8Array(await wysiwygDl.arrayBuffer());
      expect([wysiwygBytes[0], wysiwygBytes[1], wysiwygBytes[2], wysiwygBytes[3]]).toEqual([
        0x89, 0x50, 0x4e, 0x47,
      ]);
      expect(Buffer.compare(Buffer.from(bytes), Buffer.from(wysiwygBytes))).not.toBe(0);

      // 4. Cross-user deliverToChat is rejected with 403
      const forbiddenDeliver = await fetch(`${base}/api/export/mermaid`, {
        method: "POST",
        headers: otherHeaders,
        body: JSON.stringify({
          format: "mmd",
          source: mmdSource,
          sessionId: session.id,
          deliverToChat: true,
        }),
      });
      expect(forbiddenDeliver.status).toBe(403);

      // 5. Unknown token returns 404
      const missingDl = await fetch(`${base}/dl/${"a".repeat(48)}/missing.png`);
      expect(missingDl.status).toBe(404);
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
