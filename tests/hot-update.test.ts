import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Bot } from "grammy";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema } from "../src/config/schema";
import { resolveDefaultBrowsePath } from "../src/domain/rules";
import { getWebappArtifactHash, promoteWebappRelease } from "../src/scripts/build-webapp";
import {
  findMatchingEdgeSites,
  parseEdgeConfig,
  runPostWebPromoteEdgeSync,
} from "../src/scripts/web-edge-sync";
import {
  createPeleMermaidPlugin,
  createStreamdownMermaidConfig,
} from "../webapp/src/lib/mermaid-config";
import {
  buildWorkspaceBreadcrumbs,
  isInsideAnyRoot,
} from "../webapp/src/lib/workspace-browser";
import { createIntegrationHarness } from "./integration/harness";

describe("Zero-downtime hot update & Mermaid strict security", () => {
  test("Streamdown & backend Mermaid configurations enforce securityLevel=strict", () => {
    const darkCfg = createStreamdownMermaidConfig("dark");
    const lightCfg = createStreamdownMermaidConfig("default");
    expect(darkCfg.securityLevel).toBe("strict");
    expect(darkCfg.theme).toBe("dark");
    expect(lightCfg.securityLevel).toBe("strict");
    expect(lightCfg.theme).toBe("default");

    const rendererSrc = readFileSync(
      resolve(process.cwd(), "webapp/src/components/StreamdownRenderer.tsx"),
      "utf8",
    );
    const backendSrc = readFileSync(
      resolve(process.cwd(), "src/media/mermaid-renderer.ts"),
      "utf8",
    );
    expect(rendererSrc).not.toMatch(/securityLevel\s*:\s*["']loose["']/);
    expect(backendSrc).not.toMatch(/securityLevel\s*:\s*["']loose["']/);
  });

  test("createPeleMermaidPlugin renders SVG via pele/lazy with links and images disabled", async () => {
    const { renderAsync } = await import("pele/lazy");
    const calls: Array<Record<string, unknown>> = [];
    const plugin = createPeleMermaidPlugin(async (src, opts) => {
      calls.push({ src, opts });
      return renderAsync(src, opts);
    });

    expect(plugin.name).toBe("mermaid");
    expect(plugin.type).toBe("diagram");
    expect(plugin.language).toBe("mermaid");

    const instance = plugin.getMermaid({ fontFamily: "Noto Sans CJK SC" });
    const res = await instance.render("test-id", 'flowchart LR\n  A["开始"] --> B["结束"]');
    expect(res.svg).toContain("<svg");
    expect(res.svg).toContain("开始");
    expect(calls[0]?.opts).toMatchObject({
      links: false,
      images: false,
      responsive: true,
      fontFamily: "Noto Sans CJK SC",
    });
  });

  test("atomic webapp release retains old hashed assets, migrates legacy dist, prunes stale releases, and returns 404 for missing assets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-atomic-web-"));
    const webappDir = join(dir, "webapp");
    const distDir = join(webappDir, "dist");
    const releasesDir = join(webappDir, ".releases");
    const ws = join(dir, "ws");
    mkdirSync(join(distDir, "assets"), { recursive: true });
    mkdirSync(ws, { recursive: true });

    // 1. Seed a legacy real webapp/dist directory with v1 assets
    writeFileSync(join(distDir, "index.html"), "<html>v1</html>");
    writeFileSync(join(distDir, "assets", "ControlsPanel-V1.js"), "console.log('v1');");
    utimesSync(distDir, new Date(0), new Date(0));

    // 2. Promote v2 (migrates legacy dist, keeps V1 asset, swaps dist -> symlink)
    const relV2 = join(releasesDir, "rel-2");
    mkdirSync(join(relV2, "assets"), { recursive: true });
    writeFileSync(join(relV2, "index.html"), "<html>v2</html>");
    writeFileSync(join(relV2, "assets", "ControlsPanel-V2.js"), "console.log('v2');");
    const res2 = promoteWebappRelease({ webappDir, stagingDir: relV2, retainReleases: 2 });
    expect(res2.retainedAssetCount).toBe(1);
    expect(lstatSync(distDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(distDir)).toBe(join(".releases", "rel-2"));
    expect(existsSync(join(distDir, "assets", "ControlsPanel-V1.js"))).toBe(true);

    // 3. Promote v3 & v4 to verify release pruning while keeping recent assets
    for (const [name, chunk] of [
      ["rel-3", "ControlsPanel-V3.js"],
      ["rel-4", "ControlsPanel-V4.js"],
    ] as const) {
      const rel = join(releasesDir, name);
      mkdirSync(join(rel, "assets"), { recursive: true });
      writeFileSync(join(rel, "index.html"), `<html>${name}</html>`);
      writeFileSync(join(rel, "assets", chunk), `console.log('${name}');`);
      promoteWebappRelease({ webappDir, stagingDir: rel, retainReleases: 2 });
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(readlinkSync(distDir)).toBe(join(".releases", "rel-4"));
    // Legacy + rel-2 + rel-3 + rel-4 existed; retainReleases=2 keeps rel-4 + 2 priors
    expect(readdirSync(releasesDir).sort()).toEqual(["rel-2", "rel-3", "rel-4"]);
    expect(existsSync(join(distDir, "assets", "ControlsPanel-V1.js"))).toBe(false);
    expect(existsSync(join(distDir, "assets", "ControlsPanel-V2.js"))).toBe(true);
    expect(existsSync(join(distDir, "assets", "ControlsPanel-V4.js"))).toBe(true);

    // 4. Serve via real AppHttpServer and verify old chunk 200, missing asset 404, SPA route 200
    const botToken = "333333:test-static-token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [42] },
      workspaces: { defaultWorkspace: ws, allowedRoots: [ws] },
      webapp: { enabled: true, host: "127.0.0.1", port: 8788, publicUrl: "" },
    });
    config.webapp.port = 0;

    const bot = new Bot(botToken);
    const container = createAppContainer({
      config,
      dbPath: ":memory:",
      bot,
      mermaidRenderer: null,
      distDir,
    });
    const port = container.startHttpOnly();
    const base = `http://127.0.0.1:${port}`;

    try {
      const idxRes = await fetch(`${base}/`);
      expect(idxRes.status).toBe(200);
      expect(await idxRes.text()).toContain("rel-4");

      const oldAssetRes = await fetch(`${base}/assets/ControlsPanel-V2.js`);
      expect(oldAssetRes.status).toBe(200);
      expect(oldAssetRes.headers.get("content-type")).toContain("javascript");
      expect(await oldAssetRes.text()).toContain("v2");

      const expiredAssetRes = await fetch(`${base}/assets/ControlsPanel-V1.js`);
      expect(expiredAssetRes.status).toBe(404);

      const missingAssetRes = await fetch(`${base}/assets/ControlsPanel-MISSING.js`);
      expect(missingAssetRes.status).toBe(404);
      expect(missingAssetRes.headers.get("content-type")).toContain("text/plain");

      const spaRes = await fetch(`${base}/reader/session-123`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain("rel-4");
    } finally {
      await container.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!Bun.which("rsync") || !Bun.which("flock"))(
    "incremental publishing reuses files, skips identical artifacts and rejects corrupted staging",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "tele-bot-incremental-web-"));
      const appDir = join(dir, "app");
      const webappDir = join(appDir, "webapp");
      const dist = join(webappDir, "dist");
      const publisher = resolve("src/scripts/publish-webapp.ts");
      const publish = (build: string) => {
        const result = Bun.spawnSync([process.execPath, publisher, build, "--local", appDir]);
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        return result.stdout.toString();
      };
      try {
        const first = join(dir, "first");
        const second = join(dir, "second");
        for (const build of [first, second]) {
          mkdirSync(join(build, "assets"), { recursive: true });
          writeFileSync(join(build, "index.html"), "<html>same entry point</html>");
          writeFileSync(join(build, "assets", "shared.js"), "same shared chunk");
        }
        writeFileSync(join(first, "assets", "old.js"), "needed by open tabs");
        writeFileSync(join(first, "favicon.svg"), "old icon");
        writeFileSync(join(second, "favicon.svg"), "new icon");
        publish(first);
        const firstShared = lstatSync(join(dist, "assets", "shared.js"));
        publish(second);
        const active = readlinkSync(dist);
        expect(readFileSync(join(dist, "favicon.svg"), "utf8")).toBe("new icon");
        expect(lstatSync(join(dist, "assets", "shared.js")).ino).toBe(firstShared.ino);
        expect(existsSync(join(dist, "assets", "old.js"))).toBe(true);
        expect(publish(second)).toContain("no transfer or release rotation");
        expect(readlinkSync(dist)).toBe(active);
        expect(readdirSync(join(webappDir, ".releases")).filter((name) => name.startsWith("rel-"))).toHaveLength(2);

        const corrupt = join(webappDir, ".releases", ".incoming-corrupt");
        mkdirSync(corrupt);
        writeFileSync(join(corrupt, "index.html"), "<html>broken transfer</html>");
        const failed = Bun.spawnSync([
          process.execPath, publisher, "--activate", appDir, corrupt, getWebappArtifactHash(second),
          resolve(webappDir, active),
        ]);
        expect(failed.exitCode).toBe(1);
        expect(failed.stderr.toString()).toContain("failed SHA-256 verification");
        expect(readlinkSync(dist)).toBe(active);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("gracefulStop drains active Telegram turn until final reply is sent and rejects new turns while draining", async () => {
    const h = await createIntegrationHarness();
    let disposed = false;
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId })[0];

      h.acp.resetGate();
      h.acp.nextScript = {
        answerChunks: ["Deploy finished cleanly!"],
        waitForGate: true,
      };

      await h.sendTelegramMessage(h.ownerId, "Run self-deploy", session.threadId);
      await h.acp.waitUntilGateEntered();
      expect(h.container.turnService.getActiveTurnCount()).toBe(1);

      let drainResolved = false;
      const drainPromise = h.container
        .gracefulStop({ drainTimeoutMs: 5000, flushGraceMs: 20 })
        .then((res) => {
          drainResolved = true;
          return res;
        });

      // Health check reports draining=true & activeTurns=1; new prompts return 503
      const healthRes = await fetch(`${h.baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({ draining: true, activeTurns: 1 });

      const rejectedPrompt = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Should reject while draining" }),
      });
      expect(rejectedPrompt.status).toBe(503);
      expect(drainResolved).toBe(false);

      // Release ACP gate -> final answer is sent to Telegram & saved to SQLite BEFORE gracefulStop finishes
      h.acp.releaseGate();
      const drainResult = await drainPromise;
      disposed = true;
      expect(drainResult).toEqual({ drained: true, remainingTurns: 0 });
      expect(
        h.apiCalls.some((c) => JSON.stringify(c.payload).includes("Deploy finished cleanly!")),
      ).toBe(true);
    } finally {
      if (!disposed) {
        await h.dispose();
      } else {
        rmSync(h.rootDir, { recursive: true, force: true });
      }
    }
  });

  test("workspace browser breadcrumbs stay inside allowedRoots and guard sibling prefixes", () => {
    const allowedRoots = ["/home/alice/projects"];
    expect(isInsideAnyRoot("/home/alice/projects", allowedRoots)).toBe(true);
    expect(isInsideAnyRoot("/home/alice/projects/javascript/tele_bot/", allowedRoots)).toBe(true);
    expect(isInsideAnyRoot("/home/alice", allowedRoots)).toBe(false);
    expect(isInsideAnyRoot("/home/alice/projects-other", allowedRoots)).toBe(false);

    expect(
      buildWorkspaceBreadcrumbs(
        "/home/alice/projects/javascript/tele_bot",
        "/home/alice",
        allowedRoots,
      ),
    ).toEqual([
      { label: "~/projects", path: "/home/alice/projects" },
      { label: "javascript", path: "/home/alice/projects/javascript" },
      { label: "tele_bot", path: "/home/alice/projects/javascript/tele_bot" },
    ]);

    expect(
      buildWorkspaceBreadcrumbs(
        "/home/alice/projects/javascript/tele_bot",
        "/home/alice",
        ["/home/alice"],
      ),
    ).toEqual([
      { label: "~", path: "/home/alice" },
      { label: "projects", path: "/home/alice/projects" },
      { label: "javascript", path: "/home/alice/projects/javascript" },
      { label: "tele_bot", path: "/home/alice/projects/javascript/tele_bot" },
    ]);
  });

  test("resolveDefaultBrowsePath picks ~/projects when $HOME is open and respects sandbox roots", () => {
    const mkResolver =
      (realMap: Record<string, string>) =>
      (absPath: string): string | null =>
        realMap[absPath] ?? null;

    // 1. Multiple presets under ~/projects/{javascript,go} -> ~/projects
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/home/u"],
        defaultWorkspace: "/home/u/projects/javascript/tele_bot",
        presets: {
          tele_bot: "/home/u/projects/javascript/tele_bot",
          simhub: "/home/u/projects/go/simhub",
        },
        resolveRealDirectory: mkResolver({
          "/home/u/projects": "/home/u/projects",
          "/home/u/projects/javascript/tele_bot": "/home/u/projects/javascript/tele_bot",
          "/home/u/projects/go/simhub": "/home/u/projects/go/simhub",
        }),
      }),
    ).toBe("/home/u/projects");

    // 2. No presets + defaultWorkspace under ~/projects/javascript/tele_bot -> ~/projects
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/home/u"],
        defaultWorkspace: "/home/u/projects/javascript/tele_bot",
        resolveRealDirectory: mkResolver({
          "/home/u/projects": "/home/u/projects",
          "/home/u/projects/javascript/tele_bot": "/home/u/projects/javascript/tele_bot",
        }),
      }),
    ).toBe("/home/u/projects");

    // 3. No presets + defaultWorkspace under ~/myrepos/app (no ~/projects) -> ~/myrepos
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/home/u"],
        defaultWorkspace: "/home/u/myrepos/app",
        resolveRealDirectory: mkResolver({
          "/home/u/myrepos": "/home/u/myrepos",
          "/home/u/myrepos/app": "/home/u/myrepos/app",
        }),
      }),
    ).toBe("/home/u/myrepos");

    // 4. defaultWorkspace is ~/app + existing ~/projects -> ~/projects
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/home/u"],
        defaultWorkspace: "/home/u/app",
        resolveRealDirectory: mkResolver({
          "/home/u/app": "/home/u/app",
          "/home/u/projects": "/home/u/projects",
        }),
      }),
    ).toBe("/home/u/projects");

    // 5. Symlinked ~/projects pointing outside $HOME -> skipped, falls back to $HOME
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/home/u"],
        defaultWorkspace: "/home/u/projects/app",
        resolveRealDirectory: mkResolver({
          "/home/u/projects": "/mnt/external/projects",
          "/home/u/projects/app": "/mnt/external/projects/app",
        }),
      }),
    ).toBe("/home/u");

    // 6. Explicit non-HOME allowedRoots -> returns rootPaths[0]
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: ["/srv/work"],
        defaultWorkspace: "/home/u/projects/app",
        resolveRealDirectory: mkResolver({
          "/srv/work": "/srv/work",
          "/home/u/projects": "/home/u/projects",
        }),
      }),
    ).toBe("/srv/work");

    // 7. Empty rootPaths (all allowedRoots invalid) -> undefined
    expect(
      resolveDefaultBrowsePath({
        homePath: "/home/u",
        rootPaths: [],
        defaultWorkspace: "/home/u/projects/app",
        resolveRealDirectory: mkResolver({
          "/home/u/projects": "/home/u/projects",
        }),
      }),
    ).toBeUndefined();
  });

  test("post-promote edge sync parser, site matching, overrides, skip flags, and error handling", () => {
    const rawConf = [
      "# Edge sync sample",
      'EDGE_HOST="edge-vps"',
      'SITE_MAIN_SRC="local:/srv/apps/bot-a/webapp/dist/"',
      'SITE_NODE_1_SRC="host-a:/home/deploy/bot-b/webapp/dist"',
      'SITE_NODE_2_SRC="host-b:/var/lib/tele_bot/instances/node-2/app/webapp/dist"',
    ].join("\n");

    const parsed = parseEdgeConfig(rawConf);
    expect(parsed.sites).toEqual([
      { site: "main", host: "local", distDir: "/srv/apps/bot-a/webapp/dist" },
      { site: "node-1", host: "host-a", distDir: "/home/deploy/bot-b/webapp/dist" },
      { site: "node-2", host: "host-b", distDir: "/var/lib/tele_bot/instances/node-2/app/webapp/dist" },
    ]);

    expect(findMatchingEdgeSites(parsed, { appDir: "/srv/apps/bot-a" })).toEqual(["main"]);
    expect(findMatchingEdgeSites(parsed, { appDir: "/home/deploy/bot-b", host: "host-a" })).toEqual(["node-1"]);
    expect(
      findMatchingEdgeSites(parsed, {
        appDir: "/var/lib/tele_bot/instances/node-2/app",
        host: "host-b",
      }),
    ).toEqual(["node-2"]);
    expect(findMatchingEdgeSites(parsed, { appDir: "/tmp/unrelated-test-app" })).toEqual([]);

    const tempHome = mkdtempSync(join(tmpdir(), "tele-bot-edge-sync-"));
    try {
      const confDir = join(tempHome, ".config", "tele_bot");
      mkdirSync(confDir, { recursive: true });
      const confPath = join(confDir, "edge.conf");
      writeFileSync(
        confPath,
        [
          'EDGE_SYNC_CMD="custom-sync-bin"',
          'SITE_AGENT_SRC="local:/srv/apps/bot-a/webapp/dist"',
        ].join("\n"),
      );

      const calls: Array<{ cmd: string[]; env: NodeJS.ProcessEnv }> = [];
      const okRunner = (cmd: string[], env: NodeJS.ProcessEnv) => {
        calls.push({ cmd, env });
        return 0;
      };

      // Matches local appDir -> invokes configured EDGE_SYNC_CMD with site name & augmented env
      const res1 = runPostWebPromoteEdgeSync({
        appDir: "/srv/apps/bot-a",
        homeDir: tempHome,
        env: { PATH: "/usr/bin" },
        runner: okRunner,
      });
      expect(res1).toEqual({ ran: true, sites: ["agent"], command: "custom-sync-bin" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.cmd).toEqual(["custom-sync-bin", "agent"]);
      expect(calls[0]?.env.PATH).toBe(`${join(tempHome, ".local", "bin")}:/usr/bin`);
      expect(calls[0]?.env.TELE_BOT_PROMOTED_HOST).toBe("local");
      expect(calls[0]?.env.TELE_BOT_PROMOTED_DIST_DIR).toBe("/srv/apps/bot-a/webapp/dist");

      // Unrelated /tmp directory does not trigger sync
      const resUnmatched = runPostWebPromoteEdgeSync({
        appDir: "/tmp/some-test-app",
        homeDir: tempHome,
        env: { PATH: "/usr/bin" },
        runner: okRunner,
      });
      expect(resUnmatched).toEqual({ ran: false, sites: [] });
      expect(calls).toHaveLength(1);

      // Skip via CLI flag or env
      expect(
        runPostWebPromoteEdgeSync({
          appDir: "/srv/apps/bot-a",
          homeDir: tempHome,
          skip: true,
          env: { PATH: "/usr/bin" },
          runner: okRunner,
        }),
      ).toEqual({ ran: false, sites: [] });
      expect(
        runPostWebPromoteEdgeSync({
          appDir: "/srv/apps/bot-a",
          homeDir: tempHome,
          env: { PATH: "/usr/bin", TELE_BOT_SKIP_EDGE_SYNC: "1" },
          runner: okRunner,
        }),
      ).toEqual({ ran: false, sites: [] });
      expect(calls).toHaveLength(1);

      // Custom command override via TELE_BOT_WEB_SYNC_CMD
      const resCustom = runPostWebPromoteEdgeSync({
        appDir: "/srv/apps/bot-a",
        homeDir: tempHome,
        env: { PATH: "/usr/bin", TELE_BOT_WEB_SYNC_CMD: "my-edge-hook --fast" },
        runner: okRunner,
      });
      expect(resCustom).toEqual({ ran: true, sites: [], command: "my-edge-hook --fast" });
      expect(calls[1]?.cmd).toEqual(["bash", "-lc", "my-edge-hook --fast"]);

      // Non-zero exit throws loudly
      expect(() =>
        runPostWebPromoteEdgeSync({
          appDir: "/srv/apps/bot-a",
          homeDir: tempHome,
          env: { PATH: "/usr/bin" },
          runner: () => 2,
        }),
      ).toThrow(/failed \(exit 2\)/);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
