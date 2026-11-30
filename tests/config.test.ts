import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertWebhookSecretPolicy, interpolateEnvPlaceholders, loadConfig, validateWorkspacePath } from "../src/config/loader";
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

  test("validateWorkspacePath uses realpath and rejects symlink escapes of allowedRoots", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-ws-val-"));
    try {
      const root = join(dir, "root");
      const inside = join(root, "proj");
      const outside = join(dir, "outside");
      mkdirSync(inside, { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, join(root, "escape-link"));

      const cfg = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        workspaces: { defaultWorkspace: inside, allowedRoots: [root], allowCustomPaths: true },
      });

      const ok = validateWorkspacePath(inside, cfg);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.path).toBe(join(root, "proj"));
      }

      const escaped = validateWorkspacePath(join(root, "escape-link"), cfg);
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) {
        expect(escaped.reason).toMatch(/allowedRoots|白名单/);
      }

      const missingRoots = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        workspaces: {
          defaultWorkspace: inside,
          allowedRoots: [join(dir, "missing-root")],
          allowCustomPaths: true,
        },
      });
      const invalid = validateWorkspacePath(inside, missingRoots);
      expect(invalid.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadConfig requires a webhook secret when publicUrl is https or standalone webhook is enabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-wh-"));
    try {
      const wsDir = join(dir, "repo");
      mkdirSync(wsDir);
      const cfgFile = join(dir, "config.yaml");
      writeFileSync(
        cfgFile,
        `
telegram:
  botToken: "token"
  allowedUserIds: [42]
workspaces:
  defaultWorkspace: "${wsDir}"
webapp:
  publicUrl: "https://agent.example.com"
notifications:
  webhook:
    secret: "\${TELE_BOT_WEBHOOK_SECRET}"
`,
      );

      expect(() =>
        loadConfig({
          configPath: cfgFile,
          cwd: dir,
          env: {},
        }),
      ).toThrow(/TELE_BOT_WEBHOOK_SECRET|webhook.secret/);

      const loaded = loadConfig({
        configPath: cfgFile,
        cwd: dir,
        env: { TELE_BOT_WEBHOOK_SECRET: "from-env" },
      });
      expect(loaded.notifications.webhook.secret).toBe("from-env");

      const local = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        webapp: { publicUrl: "" },
      });
      expect(() => assertWebhookSecretPolicy(local)).not.toThrow();

      const standalone = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        notifications: { webhook: { enabled: true } },
      });
      expect(() => assertWebhookSecretPolicy(standalone)).toThrow(/webhook.enabled/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
