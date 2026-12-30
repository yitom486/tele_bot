import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FileDeliveryMcpProvider } from "../src/adapters/file-delivery-mcp.adapter";
import { LocalWorkspaceFsAdapter } from "../src/adapters/local-workspace.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { ChannelRegistry } from "../src/application/channel-registry";
import { MediaExportService } from "../src/application/media-export-service";
import { AppConfigSchema } from "../src/config/schema";
import {
  TELE_BOT_FILES_SERVER_NAME,
  TELE_SEND_FILE_TOOL_NAME,
  startFileDeliveryMcpServer,
} from "../src/mcp/file-delivery-server";
import type { ChannelPresenterPort } from "../src/ports/outbound";
import { createDownloadRoutes, createExportRoutes } from "../src/server/routes/downloads";
import { createWorkspaceRoutes } from "../src/server/routes/workspace";
import { WorkspaceService } from "../src/application/workspace-service";
import { SessionAccessDeniedError, SessionNotFoundError } from "../src/domain/models";
import { extractWorkspaceFileLinks } from "../src/shared/markdown-links";
import { Hono } from "hono";
import type { AppHonoEnv } from "../src/server/middleware/auth";

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "tele-bot-file-delivery-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
  }
});

describe("extractWorkspaceFileLinks", () => {
  test("includes workspace and external screenshots but skips traversal and code examples", () => {
    const images = Array.from({ length: 7 }, (_, n) => `shots/${n}.png`);
    const md = [
      ...images.map((path) => `![页面](/home/me/repo/${path})`),
      "![重复](./shots/0.png) [下载](./all.zip)",
      "![](file:///home/me/repo/one%20two.jpg) ![反馈](assets/result.webp)",
      "![外部](/home/me/Downloads/shot.png) ![同名前缀](/home/me/repo2/b.png)",
      "![越界](./%2e%2e/a.png) ![远程](https://example.org/a.png)",
      "`![代码](./example.png)`", "~~~", "![代码](./example2.png)", "~~~",
    ].join("\n");
    expect(extractWorkspaceFileLinks(md, "/home/me/repo").map((f) => f.relPath))
      .toEqual([...images, "all.zip", "one two.jpg", "assets/result.webp",
        "/home/me/Downloads/shot.png", "/home/me/repo2/b.png"]);
  });

  test("extracts workspace-scoped file:// and relative links while skipping external paths and code blocks", () => {
    const root = "/home/user/repo";
    const md = [
      "已生成 [优化版文档.html](file:///home/user/repo/.tele_bot_uploads/%E4%BC%98%E5%8C%96%E7%89%88%E6%96%87%E6%A1%A3.html) 和 [报告](file:///home/user/repo/docs/report.md#L10-L20)。",
      "也可参考 [脚本](./scripts/run.ts) 与 [外部文件](file:///etc/passwd) 和 `[代码内](file:///home/user/repo/ignored.ts)`。",
      "```md",
      "[围栏内](file:///home/user/repo/fenced.html)",
      "```",
      "重复链接 [再引用](file:///home/user/repo/docs/report.md#L30)。",
    ].join("\n");

    const refs = extractWorkspaceFileLinks(md, root);
    expect(refs).toEqual([
      {
        relPath: ".tele_bot_uploads/优化版文档.html",
        fileName: "优化版文档.html",
        lineRange: null,
      },
      {
        relPath: "docs/report.md",
        fileName: "report.md",
        lineRange: "10-20",
      },
      {
        relPath: "scripts/run.ts",
        fileName: "run.ts",
        lineRange: null,
      },
    ]);
  });
});

describe("reader session gallery", () => {
  test("lists only completed images of the owned session in reading order, without filesystem discovery", async () => {
    const ws = makeTempWorkspace();
    const config = AppConfigSchema.parse({ telegram: { botToken: "t", allowedUserIds: [42, 99] } });
    const { repo, db } = createSqliteRepository(":memory:");
    const create = (threadId: number) => repo.createSessionRecord({
      channel: "telegram", chatId: 1001, ownerUserId: 42, ownerPrincipalId: "telegram:42",
      threadId, runtimeId: "codex-native", workspaceRoot: ws, title: "Gallery",
    }).id;
    const first = create(1);
    const second = create(2);
    const save = (sessionId: string, answerMarkdown: string, phase = "done") => repo.saveTurnRecord({
      sessionId, userPrompt: "![prompt](./prompt.png)", answerMarkdown, thoughtText: "", tools: [],
      plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase, elapsedSec: 1,
    });
    const app = new Hono<AppHonoEnv>();
    let principal = "telegram:42";
    app.use("*", async (c, next) => {
      c.set("user", { principalId: principal, channel: "telegram", externalUserId: principal.slice(9), id: Number(principal.slice(9)) });
      await next();
    });
    app.onError((error, c) => c.json({ error: error.message }, error instanceof SessionAccessDeniedError ? 403 : 404));
    app.route("/api", createWorkspaceRoutes(new WorkspaceService({ repo, workspace: new LocalWorkspaceFsAdapter(config) })));
    const url = "/api/sessions/" + first + "/images";
    try {
      writeFileSync(join(ws, "unrelated.png"), "not referenced");
      save(first, '![首页](./a.png) :codex-file-citation{path="./chart.jpg" purpose="output"} [图](./b.webp)');
      save(second, "![其他会话](./other.png)");
      save(first, "[主题](file:///tmp/gallery/a.png) ![重复](" + ws + "/a.png) [报告](./report.pdf) " +
        "![网络](https://example.org/a.png) `![示例](./sample.png)`");
      save(first, "![生成中](./pending.png)", "answering");
      const response = await app.request(url);
      expect(response.status).toBe(200);
      const result = await response.json() as { files: Array<{ relPath: string }> };
      expect(result.files.map(file => file.relPath)).toEqual(["a.png", "chart.jpg", "b.webp", "/tmp/gallery/a.png"]);
      principal = "telegram:99";
      expect((await app.request(url)).status).toBe(403);
    } finally {
      db.close();
    }
  });
});

describe("session outputs outside the workspace", () => {
  test("only the owner's recorded answer can supply external previews and downloads", async () => {
    const ws = makeTempWorkspace();
    const out = makeTempWorkspace();
    const png = join(out, "实拍 1.png");
    const html = join(out, "report.html");
    const hidden = join(out, "not-shared.png");
    const link = join(out, "linked.png");
    const blocked = join(makeTempWorkspace(), "blocked.png");
    for (const path of [png, html, hidden, blocked]) writeFileSync(path, "delivered");
    symlinkSync(hidden, link);
    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [42, 99] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws, out] },
    });
    const { repo, db } = createSqliteRepository(":memory:");
    const session = repo.createSessionRecord({
      channel: "telegram", chatId: 1001, ownerUserId: 42, ownerPrincipalId: "telegram:42",
      threadId: 7, runtimeId: "codex-native", workspaceRoot: ws, title: "External outputs",
    });
    const workspace = new LocalWorkspaceFsAdapter(config);
    const reader = new WorkspaceService({ repo, workspace });
    const exports = new MediaExportService({ repo, workspace });
    const read = (path: string) => reader.readSessionFileRaw(session.id, path, "telegram:42");
    const download = (relPath: string) => exports.exportWorkspaceFile({
      sessionId: session.id, userId: "telegram:42", relPath, deliverToChat: false,
    });
    try {
      const other = repo.createSessionRecord({
        channel: "telegram", chatId: 1001, ownerUserId: 42, ownerPrincipalId: "telegram:42",
        threadId: 8, runtimeId: "codex-native", workspaceRoot: ws, title: "Other thread",
      });
      const unfinished = {
        sessionId: session.id, userPrompt: "preview", answerMarkdown: "![图](" + encodeURI(png) + ")",
        thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase: "answering", elapsedSec: 1,
      };
      repo.saveTurnRecord(unfinished);
      await expect(read(png)).rejects.toThrow();
      repo.saveTurnRecord({
        sessionId: session.id, userPrompt: "![input](" + hidden + ")",
        answerMarkdown: [
          "![图](file://" + encodeURI(png) + ")", ':codex-file-citation{path="' + html + '" purpose="output"}',
          "![link](" + link + ")", "![blocked](" + blocked + ")", "`[example](" + hidden + ")`",
        ].join("\n"),
        thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase: "done", elapsedSec: 1,
      });
      expect((await read(png)).data.toString()).toBe("delivered");
      await expect(reader.readSessionFileRaw(other.id, png, "telegram:42")).rejects.toThrow();
      await expect(reader.readSessionFileRaw(session.id, png, "telegram:42", 2)).rejects.toThrow(/exceeds/);
      expect((await reader.readSessionFile(session.id, html, "telegram:42")).content).toBe("delivered");
      expect(await download(html)).toMatchObject({ ok: true, fileName: "report.html" });
      await expect(reader.readSessionFileRaw(session.id, png, "telegram:99")).rejects.toThrow(SessionAccessDeniedError);
      config.workspaces.allowCustomPaths = false;
      await expect(read(png)).rejects.toThrow();
      config.workspaces.allowCustomPaths = true;
      for (const path of [hidden, link, blocked, "../report.html"]) {
        await expect(read(path)).rejects.toThrow();
        expect((await download(path)).ok).toBe(false);
      }
    } finally {
      exports.dispose();
      db.close();
    }
  });
});

describe("Workspace file export & download routes", () => {
  test("exports UTF-8 HTML file for download, delivers to chat, and enforces ownership & path sandbox", async () => {
    const ws = makeTempWorkspace();
    mkdirSync(join(ws, ".tele_bot_uploads"), { recursive: true });
    const htmlContent = "<!doctype html><html><body><h1>测试文档</h1></body></html>";
    writeFileSync(join(ws, ".tele_bot_uploads", "数学科普-优化版.html"), htmlContent, "utf8");

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [42, 99] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
    });
    const { repo } = createSqliteRepository(":memory:");
    const session = repo.createSessionRecord({
      channel: "telegram",
      chatId: 1001,
      ownerUserId: 42,
      ownerPrincipalId: "telegram:42",
      threadId: 7,
      runtimeId: "codex-native",
      workspaceRoot: ws,
      title: "File Export Session",
    });

    const sentDocs: Array<{ fileName: string; mimeType: string; size: number; caption?: string }> = [];
    const fakeChannel: ChannelPresenterPort = {
      channelId: "telegram",
      capabilities: {
        supportsTopics: true,
        supportsControlPanel: true,
        supportsStreamingDrafts: true,
        supportsDocuments: true,
        supportsInteractivePermissions: true,
      },
      sendNotice: async () => undefined,
      createTurnDelivery: () => ({}),
      sendSessionAlert: async () => undefined,
      sendDirectMessage: async () => undefined,
      sendDocument: async (params) => {
        sentDocs.push({
          fileName: params.fileName,
          mimeType: params.mimeType,
          size: params.data.byteLength,
          caption: params.caption,
        });
        return { ok: true };
      },
    };
    const channels = new ChannelRegistry([fakeChannel]);
    const workspaceAdapter = new LocalWorkspaceFsAdapter(config);
    const mediaExport = new MediaExportService({
      repo,
      channels,
      workspace: workspaceAdapter,
    });

    let activePrincipal = "telegram:42";
    const app = new Hono<AppHonoEnv>();
    app.use("/api/*", async (c, next) => {
      c.set("user", {
        principalId: activePrincipal,
        channel: "telegram",
        externalUserId: activePrincipal.split(":")[1] ?? "42",
        id: Number(activePrincipal.split(":")[1] ?? 42),
      });
      await next();
    });
    app.route("/api", createExportRoutes(mediaExport));
    app.route("/dl", createDownloadRoutes(mediaExport, "https://ui.example.com"));

    // 1. Export + deliver to Telegram chat
    const expRes = await app.request("/api/export/workspace-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        path: ".tele_bot_uploads/数学科普-优化版.html",
        deliverToChat: true,
        caption: "优化后的 HTML 文件",
      }),
    });
    expect(expRes.status).toBe(200);
    const expJson = (await expRes.json()) as {
      ok: boolean;
      downloadUrl: string;
      transferPath: string;
      fileName: string;
      mimeType: string;
      size: number;
      sentToChat: boolean;
    };
    expect(expJson.ok).toBe(true);
    expect(expJson.fileName).toBe("数学科普-优化版.html");
    expect(expJson.mimeType).toContain("text/html");
    expect(expJson.sentToChat).toBe(true);
    expect(sentDocs).toHaveLength(1);
    expect(sentDocs[0]?.fileName).toBe("数学科普-优化版.html");
    expect(sentDocs[0]?.caption).toBe("优化后的 HTML 文件");

    expect(expJson.transferPath).toMatch(/^\/api\/downloads\/[a-f0-9]{48}$/);
    expect(await (await app.request(expJson.transferPath + "?part=0")).text()).toBe(htmlContent);
    expect((await app.request(expJson.transferPath + "?part=1")).status).toBe(416);
    expect((await app.request(expJson.transferPath + "?part=-1")).status).toBe(400);
    activePrincipal = "telegram:99";
    expect((await app.request(expJson.transferPath + "?part=0")).status).toBe(404);
    activePrincipal = "telegram:42";

    // 2. Download via short-lived token with RFC 5987 UTF-8 filename & sandbox CSP
    const dlRes = await app.request(expJson.downloadUrl);
    expect(dlRes.status).toBe(200);
    const head = await app.request(expJson.downloadUrl, {
      method: "HEAD", headers: { Origin: "https://ui.example.com" },
    });
    expect(head.headers.get("x-download-size")).toBe(String(expJson.size));
    expect(head.headers.get("access-control-allow-origin")).toBe("https://ui.example.com");
    expect(await head.text()).toBe("");
    expect(dlRes.headers.get("content-disposition")).toContain(
      `filename*=UTF-8''${encodeURIComponent("数学科普-优化版.html")}`,
    );
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(await dlRes.text()).toBe(htmlContent);

    // The public POST must not impersonate the pre-answer session MCP, even with deliverToChat.
    const out = makeTempWorkspace();
    config.workspaces.allowedRoots.push(out);
    const report = join(out, "external.html");
    writeFileSync(report, htmlContent);
    const refused = await app.request("/api/export/workspace-file", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, path: report, deliverToChat: true, fromSessionMcp: true }),
    });
    expect(refused.ok).toBe(false);
    expect(sentDocs).toHaveLength(1);
    expect(await mediaExport.deliverWorkspaceFileToChat({
      userId: "telegram:42", sessionId: session.id, relPath: report,
    })).toEqual({ ok: true });
    expect(sentDocs.at(-1)?.fileName).toBe("external.html");

    // 3. Path traversal rejected
    const escapeRes = await app.request("/api/export/workspace-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        path: "../../etc/passwd",
      }),
    });
    expect(escapeRes.status).toBe(400);

    // 4. Cross-user access denied
    activePrincipal = "telegram:99";
    const forbiddenRes = await app.request("/api/export/workspace-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        path: ".tele_bot_uploads/数学科普-优化版.html",
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Fill the remaining download slots. Direct chat delivery must leave the first link intact.
    for (let i = 1; i < 64; i++) {
      const result = await mediaExport.exportMermaid({ userId: 42, format: "mmd", source: "graph LR" });
      expect(result.ok).toBe(true);
    }
    const direct = await mediaExport.deliverWorkspaceFileToChat({
      userId: "telegram:42", sessionId: session.id, relPath: ".tele_bot_uploads/数学科普-优化版.html",
    });
    expect(direct).toEqual({ ok: true });
    expect(sentDocs).toHaveLength(3);
    expect(await (await app.request(expJson.downloadUrl)).text()).toBe(htmlContent);
    mediaExport.dispose();
    expect((await app.request(expJson.downloadUrl)).status).toBe(404);
  });

  test("GET /api/sessions/:id/file/raw returns full >256KB HTML with sandbox CSP and inline PNG", async () => {
    const ws = makeTempWorkspace();
    const largeHtml = `<!doctype html><html><body><p>${"x".repeat(300 * 1024)}</p><script>window.ok=1</script></body></html>`;
    writeFileSync(join(ws, "科普长文.html"), largeHtml, "utf8");
    writeFileSync(join(ws, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const config = AppConfigSchema.parse({
      telegram: { botToken: "t", allowedUserIds: [42, 99] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
    });
    const { repo } = createSqliteRepository(":memory:");
    const session = repo.createSessionRecord({
      channel: "telegram",
      chatId: 1001,
      ownerUserId: 42,
      ownerPrincipalId: "telegram:42",
      threadId: 7,
      runtimeId: "codex-native",
      workspaceRoot: ws,
      title: "Raw Preview Session",
    });

    const workspaceService = new WorkspaceService({
      repo,
      workspace: new LocalWorkspaceFsAdapter(config),
    });

    let activePrincipal = "telegram:42";
    const app = new Hono<AppHonoEnv>();
    app.onError((err, c) => {
      if (err instanceof SessionNotFoundError) return c.json({ ok: false, error: err.message }, 404);
      if (err instanceof SessionAccessDeniedError) return c.json({ ok: false, error: err.message }, 403);
      return c.json({ ok: false, error: err.message }, /escapes workspace root/i.test(err.message) ? 403 : 400);
    });
    app.use("/api/*", async (c, next) => {
      c.set("user", {
        principalId: activePrincipal,
        channel: "telegram",
        externalUserId: activePrincipal.split(":")[1] ?? "42",
        id: Number(activePrincipal.split(":")[1] ?? 42),
      });
      await next();
    });
    app.route("/api", createWorkspaceRoutes(workspaceService));

    const htmlRes = await app.request(
      `/api/sessions/${session.id}/file/raw?path=${encodeURIComponent("科普长文.html")}`,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("content-disposition")).toContain("attachment;");
    expect(await htmlRes.text()).toBe(largeHtml);

    const pngRes = await app.request(`/api/sessions/${session.id}/file/raw?path=chart.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("content-disposition")).toContain("inline;");

    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const full = await new Bun.Image(pixel).resize(1440, 900).png().toBuffer();
    writeFileSync(join(ws, "large.png"), full);
    const url = `/api/sessions/${session.id}/file/raw?path=large.png`;
    const small = await app.request(url + "&thumbnail=1");
    expect(small.headers.get("content-type")).toBe("image/webp");
    expect((await new Bun.Image(await small.arrayBuffer()).metadata()).width).toBe(720);
    expect(Buffer.from(await (await app.request(url)).arrayBuffer()).equals(full)).toBe(true);
    const escRes = await app.request(`/api/sessions/${session.id}/file/raw?path=../../etc/passwd`);
    expect(escRes.status).toBe(403);

    activePrincipal = "telegram:99";
    const deniedRes = await app.request(
      `/api/sessions/${session.id}/file/raw?path=${encodeURIComponent("科普长文.html")}`,
    );
    expect(deniedRes.status).toBe(403);
  });
});

describe("Built-in tele_send_file MCP server & provider", () => {
  test("lists and executes tele_send_file over authenticated loopback HTTP MCP and blocks escapes", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "result.html"), "<html>ok</html>", "utf8");

    const delivered: Array<{ sessionId: string; relPath: string; fileName: string; caption?: string }> = [];
    const out = makeTempWorkspace();
    const artifact = join(out, "report #1.html");
    writeFileSync(artifact, "external");
    const handle = await startFileDeliveryMcpServer({
      allowsOutput: path => path === artifact,
      sessionId: "sess-mcp-1",
      workspaceRoot: ws,
      onDeliverFile: async (input) => {
        delivered.push({
          sessionId: input.sessionId,
          relPath: input.relPath,
          fileName: input.fileName,
          caption: input.caption,
        });
        return { ok: true };
      },
    });

    try {
      // Unauthenticated request must fail with 401
      const unauth = await fetch(handle.url, { method: "POST" });
      expect(unauth.status).toBe(401);

      const client = new Client({ name: "test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: {
          headers: { Authorization: `Bearer ${handle.authToken}` },
        },
      });
      await client.connect(transport);

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([TELE_SEND_FILE_TOOL_NAME]);

      const okRes = await client.callTool({
        name: TELE_SEND_FILE_TOOL_NAME,
        arguments: {
          path: `file://${join(ws, "result.html")}`,
          caption: "这是最终版",
        },
      });
      expect(okRes.isError).toBeFalsy();
      expect(delivered).toEqual([
        {
          sessionId: "sess-mcp-1",
          relPath: "result.html",
          fileName: "result.html",
          caption: "这是最终版",
        },
      ]);

      const external = await client.callTool({
        name: TELE_SEND_FILE_TOOL_NAME,
        arguments: { path: "file://" + encodeURI(artifact).replace("#", "%23") },
      });
      expect(external.isError).toBeFalsy();
      expect(delivered[1]).toMatchObject({ relPath: artifact, fileName: "report #1.html" });

      const escapeRes = await client.callTool({
        name: TELE_SEND_FILE_TOOL_NAME,
        arguments: { path: "/etc/passwd" },
      });
      expect(escapeRes.isError).toBe(true);

      await client.close();
    } finally {
      await handle.close();
    }
  });

  test("FileDeliveryMcpProvider skips channels without document delivery and attaches tele_bot_files for telegram", async () => {
    const ws = makeTempWorkspace();
    const provider = new FileDeliveryMcpProvider({
      supportsSession: (session) => session.channel === "telegram",
      deliverFile: async () => ({ ok: true }),
    });

    const baseSession = {
      id: "s1",
      channel: "web",
      externalChatId: "1",
      externalThreadId: "0",
      ownerPrincipalId: "web:1",
      channelMetaJson: null,
      chatId: 1,
      ownerUserId: 1,
      threadId: 0,
      runtimeId: "codex-native",
      workspaceRoot: ws,
      acpSessionId: null,
      title: "Test",
      approvalMode: "auto_all" as const,
      codeMode: "on" as const,
      showThinking: true,
      showTools: true,
      configSnapshotJson: null,
      capabilitiesJson: null,
      statusMessageId: null,
      widgetMessageId: null,
      archived: false,
      customTitle: null,
      agentTitle: null,
      titleLocked: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const webAtt = await provider.resolveForSession({
      session: baseSession,
      runtimeId: "codex-native",
      workspaceRoot: ws,
      codeMode: "on",
      orchestrationMode: "off",
    });
    expect(webAtt.mcpServers).toEqual([]);

    const tgAtt = await provider.resolveForSession({
      session: { ...baseSession, channel: "telegram" },
      runtimeId: "codex-native",
      workspaceRoot: ws,
      codeMode: "on",
      orchestrationMode: "off",
    });
    expect(tgAtt.mcpServers).toHaveLength(1);
    expect(tgAtt.mcpServers[0]?.name).toBe(TELE_BOT_FILES_SERVER_NAME);
    expect(tgAtt.mcpServers[0]?.type).toBe("http");

    await tgAtt.dispose?.();
    await provider.disposeAll();
  });
});
