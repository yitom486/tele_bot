import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interpolateEnvPlaceholders, loadConfig, validateWorkspacePath } from "../src/config/loader";
import { AppConfigSchema } from "../src/config/schema";

describe("config schema & loader", () => {
  test("applies expected defaults including auto_all approval and 5 primary runtimes", () => {
    const cfg = AppConfigSchema.parse({
      telegram: {
        botToken: "test-token",
        allowedUserIds: [1001],
      },
    });
    expect(cfg.session.defaultApprovalMode).toBe("auto_all");
    expect(cfg.session.requestTimeoutMs).toBe(120_000);
    expect(cfg.session.promptIdleTimeoutMs).toBe(300_000);
    expect(cfg.session.promptMaxDurationMs).toBe(0);
    expect(cfg.session.showThinkingDefault).toBe(false);
    expect(cfg.session.showToolsDefault).toBe(false);
    expect(cfg.runtimes.defaultRuntime).toBe("antigravity-cli");
    expect(cfg.runtimes.enabled).toEqual([
      "antigravity-cli",
      "opencode",
      "codex-acp",
      "claude",
      "cursor-cli",
    ]);
    expect(cfg.telegram.enableTopicSidebar).toBe(true);
    expect(cfg.telegram.preferRichMessages).toBe(true);
    expect(cfg.telegram.preferWidgetPanel).toBe(true);
    expect(cfg.telegram.draftHeartbeatMs).toBe(15_000);
  });

  test("interpolates env vars and loads YAML config", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-"));
    try {
      const wsDir = join(dir, "repo");
      mkdirSync(wsDir);
      const cfgFile = join(dir, "config.yaml");
      writeFileSync(
        cfgFile,
        `
telegram:
  botToken: "\${TEST_BOT_TOKEN}"
  allowedUserIds: [42]
workspaces:
  defaultWorkspace: "${wsDir}"
  presets:
    main: "${wsDir}"
  allowCustomPaths: false
  allowedRoots: ["${dir}"]
`,
      );

      const loaded = loadConfig({
        configPath: cfgFile,
        cwd: dir,
        env: { TEST_BOT_TOKEN: "secret-123" },
      });

      expect(loaded.telegram.botToken).toBe("secret-123");
      expect(loaded.telegram.allowedUserIds).toEqual([42]);
      expect(validateWorkspacePath("main", loaded)).toEqual({ ok: true, path: wsDir });
      expect(validateWorkspacePath("/tmp", loaded).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("interpolateEnvPlaceholders handles fallback values", () => {
    const res = interpolateEnvPlaceholders(
      { a: "${MISSING_KEY:-fallback}", b: "${PRESENT}" },
      { PRESENT: "ok" },
    );
    expect(res).toEqual({ a: "fallback", b: "ok" });
  });
});
